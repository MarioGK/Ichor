using System.Text.Json;
using Microsoft.EntityFrameworkCore;
using Noe.Abstractions.Queues;
using Noe.Contracts.Queues;
using Noe.Contracts.Sandboxes;
using Noe.Data.Configurations;
using Noe.Data.Entities;
using Noe.Mesh.Transport;
using Noe.Primitives;
using Noe.Queues.Engine;
using Noe.Sandboxes.Placement;

namespace Noe.Sandboxes.Lifecycle;

/// <summary>Project committed lifecycle state into the mesh reconnect checker.</summary>
public interface ISandboxPeerStateObserver
{
    void OnPeerStateChanged(PeerId peer, PeerConnectionState state);
}

public sealed record SandboxLifecycleStatus(
    SandboxId SandboxId, SandboxExternalId ExternalId, JournalGeneration Generation, OwnerEpoch OwnerEpoch,
    SandboxState State, long StateVersion, bool ColdWakeRequired, DateTimeOffset? DeadlineUtc);

public sealed record SandboxDeadline(SandboxId SandboxId, JournalGeneration Generation, string Action, long DueAtMs);

/// <summary>All admission checks and changes to the catalog, holds and deadlines share the noe.db writer.</summary>
public sealed class SandboxLifecycleStore(
    ISqliteWriteExecutor writer, INoeQueue queue, TimeProvider clock, Func<AuthorityTerm> currentTerm,
    Agent37ProviderOptions options, SandboxEvacuationOptions? evacuation = null,
    ISandboxPeerStateObserver? observer = null, Func<IWriteUnit, AuthorityTerm, bool>? canDispatch = null)
{
    public static readonly QueueName DeadlineQueue = new(SandboxPlacementOptions.DefaultLifecycleQueueName);
    private readonly SemaphoreSlim _publication = new(1, 1);

    public ValueTask<int> InitializeAsync(CancellationToken ct = default) =>
        writer.ExecuteAsync((unit, _) =>
        {
            using var db = LifecycleDb.Open(unit);
            // Use the existing Noe.Data mappings even when the host has provisioned only part of noe.db.
            var sql = db.Database.GenerateCreateScript()
                .Replace("CREATE TABLE ", "CREATE TABLE IF NOT EXISTS ", StringComparison.Ordinal)
                .Replace("CREATE INDEX ", "CREATE INDEX IF NOT EXISTS ", StringComparison.Ordinal)
                .Replace("CREATE UNIQUE INDEX ", "CREATE UNIQUE INDEX IF NOT EXISTS ", StringComparison.Ordinal);
            db.Database.ExecuteSqlRaw(QueueSchemaSql.SchemaSql);
            // Upgrade migrated and standalone catalogs before creating the filtered index.
            if (db.Database.SqlQueryRaw<int>("""
                    SELECT 1 AS Value FROM pragma_table_info('deletion_receipts') WHERE name = 'receipt_id'
                    """).Any() && !db.Database.SqlQueryRaw<int>("""
                    SELECT 1 AS Value FROM pragma_table_info('deletion_receipts') WHERE name = 'superseded_at_ms'
                    """).Any())
                db.Database.ExecuteSqlRaw("""
                    ALTER TABLE deletion_receipts ADD COLUMN superseded_at_ms INTEGER;
                    DROP INDEX IF EXISTS ux_deletion_receipts_sandbox_gen;
                    """);
            var result = db.Database.ExecuteSqlRaw(sql);
            if (!db.Database.SqlQueryRaw<int>("""
                    SELECT 1 AS Value FROM pragma_table_info('sandbox_lifecycle') WHERE name = 'DeleteIntentKey'
                    """).Any())
                db.Database.ExecuteSqlRaw("ALTER TABLE sandbox_lifecycle ADD COLUMN DeleteIntentKey TEXT");
            if (!db.Database.SqlQueryRaw<int>("""
                    SELECT 1 AS Value FROM pragma_table_info('sandbox_evacuation_inventory')
                    WHERE name = 'inventory_revision'
                    """).Any())
                db.Database.ExecuteSqlRaw("""
                    ALTER TABLE sandbox_evacuation_inventory ADD COLUMN inventory_revision INTEGER NOT NULL DEFAULT 1
                    """);
            return ValueTask.FromResult(result);
        }, ct);

    /// <summary>Register a new catalog entry. The external NetBird ID is distinct from Noe's MeshPeerId.</summary>
    public ValueTask<SandboxLifecycleStatus> RegisterAsync(SandboxInfo info, string? netBirdPeerId = null,
        CancellationToken ct = default) => Write(db =>
    {
        var row = db.Set<SandboxEntity>().Find(info.SandboxId.Value);
        if (row is null)
        {
            row = new SandboxEntity
            {
                SandboxId = info.SandboxId.Value, ExternalId = info.ExternalId.Value, Pool = info.PoolName,
                RuntimeType = info.RuntimeType.ToString(), Shape = info.Shape.DisplayLabel, Region = info.Region,
                DiskGb = info.DiskGb, Generation = info.Generation.Value, OwnerEpoch = info.OwnerEpoch.Value,
                State = info.State.ToString().ToLowerInvariant(), StateVersion = info.StateVersion,
                AutoSleep = info.AutoSleep, AutoWake = info.AutoWake, AutoDeleteSeconds = info.AutoDeleteSeconds,
                GuestPort = info.GuestPort, IdleTimeoutSeconds = info.IdleTimeoutSeconds,
                SourceSnapshotId = info.SourceSnapshotId?.Value, MeshPeerId = info.MeshPeerId?.Value,
                AuthorityTerm = currentTerm().Value, CreatedAtMs = info.CreatedAtUtc.ToUnixTimeMilliseconds(),
                UpdatedAtMs = info.UpdatedAtUtc.ToUnixTimeMilliseconds(),
                LastActivityAtMs = info.LastActivityAtUtc?.ToUnixTimeMilliseconds(),
                MetadataJson = JsonSerializer.Serialize(info.Metadata)
            };
            db.Add(row);
        }
        if (row.Generation != info.Generation.Value || row.OwnerEpoch != info.OwnerEpoch.Value ||
            row.ExternalId != info.ExternalId.Value || row.AutoWake || row.AutoDeleteSeconds.HasValue)
            throw new InvalidOperationException("Mismatched sandbox identity or unsafe native wake/delete settings.");

        var box = Load(db, info.SandboxId);
        if (netBirdPeerId is not null)
        {
            ArgumentException.ThrowIfNullOrWhiteSpace(netBirdPeerId);
            if (box.Control.NetBirdPeerId is not null && box.Control.NetBirdPeerId != netBirdPeerId)
                throw new InvalidOperationException("NetBird identity changed within a sandbox generation.");
            box.Control.NetBirdPeerId = netBirdPeerId;
        }
        if (box.Control.DeadlineMs is null)
            box.Schedule();
        box.PublishPeerState();
        return box.Status;
    }, ct);

    public ValueTask<SandboxLifecycleStatus> GetStatusAsync(SandboxId id, CancellationToken ct = default) =>
        WithSandbox(id, box => box.Status, ct);

    internal ValueTask<T> WithSandbox<T>(SandboxId id, Func<SandboxTransaction, T> action, CancellationToken ct) =>
        Write(db => action(Load(db, id)), ct);

    internal async ValueTask<T> Write<T>(Func<LifecycleDb, T> action, CancellationToken ct)
    {
        // Writer continuations can run out of commit order. Serialize through publication when
        // projecting into a checker, and never notify it from an uncommitted writer callback.
        if (observer is not null)
            await _publication.WaitAsync(ct);
        try
        {
            var committed = await writer.ExecuteAsync((unit, token) =>
            {
                token.ThrowIfCancellationRequested();
                using var db = LifecycleDb.Open(unit);
                var result = action(db);
                db.SaveChanges();
                return ValueTask.FromResult((result, db.PeerChange));
            }, ct);
            if (committed.PeerChange is { } change)
                observer?.OnPeerStateChanged(change.Peer, change.State);
            return committed.result;
        }
        finally
        {
            if (observer is not null)
                _publication.Release();
        }
    }

    public async Task ReconcileDeadlinesAsync(CancellationToken ct = default)
    {
        var term = currentTerm();
        var ids = await Write(db => db.Set<LifecycleControl>().Where(c => c.DeadlineMs != null)
            .Select(c => c.SandboxId).ToArray(), ct);
        foreach (var id in ids)
            await WithSandbox(new(id), box =>
            {
                if (!box.Authoritative(term))
                    throw new InvalidOperationException("Authority changed during deadline reconciliation.");
                return box.ReconcileDeadline();
            }, ct);
    }

    internal ValueTask<bool> HasDeadLetteredDeadlinesAsync(CancellationToken ct) =>
        Write(db => db.Database.SqlQuery<int>($"""
            SELECT 1 AS Value FROM queue_items WHERE queue_name = {DeadlineQueue.Value}
              AND lane = 'housekeeping' AND status = 'dead' AND idempotency_key IS NOT NULL
            """).Any(), ct);

    internal ValueTask<SandboxLifecycleStatus> ProjectAsync(SandboxId id, CancellationToken ct) =>
        Write(db =>
        {
            var snapshot = Load(db, id, readOnly: true);
            snapshot.PublishPeerState();
            return snapshot.Status;
        }, ct);

    internal ValueTask<bool> HasAuthorityAsync(AuthorityTerm term, CancellationToken ct) =>
        Write(db => term != default && term == currentTerm() && (canDispatch?.Invoke(db.Unit, term) ?? true), ct);

    internal SandboxTransaction Load(LifecycleDb db, SandboxId id, bool readOnly = false)
    {
        var row = db.Set<SandboxEntity>().Find(id.Value) ?? throw new KeyNotFoundException($"Unknown sandbox {id}.");
        var control = db.Set<LifecycleControl>().Find(id.Value);
        if (control is null)
        {
            control = new() { SandboxId = id.Value, Generation = row.Generation, OwnerEpoch = row.OwnerEpoch };
            if (!readOnly)
                db.Add(control);
        }
        if (row.Generation != control.Generation || row.OwnerEpoch != control.OwnerEpoch)
            throw new InvalidOperationException("Lifecycle owner epoch or generation is stale.");

        return new(db, row, control, queue, options, clock.GetUtcNow().ToUnixTimeMilliseconds(),
            readOnly ? default : currentTerm(), evacuation?.ExpectedAnchorPeerId, canDispatch, readOnly);
    }
}

internal sealed class LifecycleDb(IWriteUnit unit) : DbContext
{
    public IWriteUnit Unit { get; } = unit;
    public (PeerId Peer, PeerConnectionState State)? PeerChange { get; set; }

    protected override void OnConfiguring(DbContextOptionsBuilder options) => options.UseSqlite(Unit.Connection);

    protected override void OnModelCreating(ModelBuilder model)
    {
        model.ApplyConfiguration(new SandboxEntityConfiguration());
        model.ApplyConfiguration(new RestoreDrillEntityConfiguration());
        model.ApplyConfiguration(new PlacementReservationEntityConfiguration());
        model.ApplyConfiguration(new LifecycleHoldEntityConfiguration());
        model.ApplyConfiguration(new EvacuationManifestEntityConfiguration());
        model.ApplyConfiguration(new EvacuationAckEntityConfiguration());
        model.ApplyConfiguration(new DeletionReceiptEntityConfiguration());
        model.Entity<DeletionReceiptEntity>().Property<long?>("superseded_at_ms");
        model.Entity<DeletionReceiptEntity>().HasIndex(x => new { x.SandboxId, x.SandboxGeneration })
            .IsUnique().HasFilter("superseded_at_ms IS NULL");
        model.Entity<LifecycleControl>().ToTable("sandbox_lifecycle").HasKey(x => x.SandboxId);
        model.Entity<InventorySnapshot>().ToTable("sandbox_evacuation_inventory").HasKey(x => new { x.SandboxId, x.Generation });
        model.Entity<InventorySnapshot>().Property(x => x.InventoryRevision).HasColumnName("inventory_revision");
        model.Entity<InventorySupersession>().ToTable("sandbox_inventory_supersessions").HasKey(x => x.AuditEntryId);
        model.Entity<TransferEvidence>().ToTable("evacuation_transfer_evidence").HasKey(x => x.AckId);
    }

    public static LifecycleDb Open(IWriteUnit unit)
    {
        var db = new LifecycleDb(unit);
        db.Database.UseTransaction(unit.Transaction);
        return db;
    }
}

internal sealed class LifecycleControl
{
    public required string SandboxId { get; init; }
    public long Generation { get; init; }
    public long OwnerEpoch { get; init; }
    public string? NetBirdPeerId { get; set; }
    public long? LastHeartbeatMs { get; set; }
    public long? DeadlineMs { get; set; }
    public string? DeadlineAction { get; set; }
    public bool ColdWakeRequired { get; set; }
    public bool Flushing { get; set; }
    public bool PauseCommitted { get; set; }
    public string? ManifestId { get; set; }
    public string? AckId { get; set; }
    public string? DeleteIntentKey { get; set; }
}

internal sealed class SandboxTransaction
{
    private readonly INoeQueue _queue;
    private readonly Agent37ProviderOptions _options;
    public LifecycleDb Db { get; }
    public SandboxEntity Row { get; }
    public LifecycleControl Control { get; }
    public SandboxId Id => new(Row.SandboxId);
    public SandboxExternalId ExternalId => new(Row.ExternalId);
    public JournalGeneration Generation => new(Row.Generation);
    public AuthorityTerm Term { get; }
    private readonly Func<IWriteUnit, AuthorityTerm, bool>? _canDispatch;
    public bool Authoritative(AuthorityTerm term) =>
        term != default && term == Term && (_canDispatch?.Invoke(Db.Unit, term) ?? true);
    public PeerId? ExpectedAnchorPeerId { get; }
    public long NowMs { get; }
    public DateTimeOffset Now => DateTimeOffset.FromUnixTimeMilliseconds(NowMs);
    public SandboxState State => Enum.Parse<SandboxState>(Row.State, ignoreCase: true);
    public List<LifecycleHoldEntity> Holds { get; }
    private IQueryable<PlacementReservationEntity> ActiveReservations => Db.Set<PlacementReservationEntity>().Where(x =>
        x.SandboxId == Row.SandboxId && x.State == "active" && x.ReleasedAtMs == null && x.ExpiresAtMs > NowMs);
    public int Reservations => ActiveReservations.Count();
    public SandboxLifecycleStatus Status => new(Id, ExternalId, Generation, new(Row.OwnerEpoch), State,
        Row.StateVersion, Control.ColdWakeRequired,
        Control.DeadlineMs is { } ms ? DateTimeOffset.FromUnixTimeMilliseconds(ms) : null);

    internal SandboxTransaction(LifecycleDb db, SandboxEntity row, LifecycleControl control, INoeQueue queue,
        Agent37ProviderOptions options, long nowMs, AuthorityTerm term, PeerId? expectedAnchorPeerId,
        Func<IWriteUnit, AuthorityTerm, bool>? canDispatch, bool readOnly)
    {
        _canDispatch = canDispatch;
        ExpectedAnchorPeerId = expectedAnchorPeerId;
        (Db, Row, Control, _queue, _options, NowMs, Term) = (db, row, control, queue, options, nowMs, term);
        Holds = db.Set<LifecycleHoldEntity>().Where(x => x.SandboxId == row.SandboxId && x.State == "active").ToList();
        if (readOnly)
        {
            Holds.RemoveAll(x => x.ExpiresAtMs <= nowMs);
            return;
        }
        var expired = Holds.Where(x => x.ExpiresAtMs <= nowMs).ToList();
        foreach (var hold in expired)
        {
            hold.State = "expired";
            hold.ReleasedAtMs = hold.ExpiresAtMs;
            Holds.Remove(hold);
        }
        if (expired.Any(h => IsKind(h, HoldKind.Evacuation)))
            PublishPeerState();
        if (expired.Count > 0 && State == SandboxState.Running)
            Schedule(expired.Max(x => x.ExpiresAtMs));
    }

    private static string HoldKindName(HoldKind kind) => kind switch
    {
        HoldKind.ActiveTurn => nameof(HoldKind.ActiveTurn),
        HoldKind.Compaction => nameof(HoldKind.Compaction),
        HoldKind.NativeTask => nameof(HoldKind.NativeTask),
        HoldKind.Migration => nameof(HoldKind.Migration),
        HoldKind.Evacuation => nameof(HoldKind.Evacuation),
        HoldKind.InteractivePty => nameof(HoldKind.InteractivePty),
        HoldKind.Manual => nameof(HoldKind.Manual),
        _ => kind.ToString()
    };

    public static bool IsKind(LifecycleHoldEntity hold, HoldKind kind) =>
        hold.Kind.Equals(HoldKindName(kind), StringComparison.OrdinalIgnoreCase);

    public bool EvacuationHeld => Holds.Any(static h => IsKind(h, HoldKind.Evacuation));
    public bool WorkHeld => Holds.Any(static h => IsKind(h, HoldKind.Compaction) || IsKind(h, HoldKind.ActiveTurn));

    public void PublishPeerState()
    {
        if (Row.MeshPeerId is not { } peer)
            return;
        Db.PeerChange = (new(peer), State switch
        {
            SandboxState.Deleting => PeerConnectionState.Deleting,
            SandboxState.Deleted => PeerConnectionState.Deleted,
            SandboxState.Draining => PeerConnectionState.Draining,
            _ when EvacuationHeld => PeerConnectionState.Evacuating,
            SandboxState.Running when Control.ManifestId is not null => PeerConnectionState.Evacuating,
            SandboxState.Running => PeerConnectionState.Active,
            _ => PeerConnectionState.Sleeping
        });
    }

    public void Transition(SandboxState state)
    {
        Row.State = state.ToString().ToLowerInvariant();
        Row.StateVersion++;
        Row.AuthorityTerm = Term.Value;
        Row.UpdatedAtMs = NowMs;
        Control.PauseCommitted = false;
        Control.Flushing = false;
        if (state == SandboxState.Sleeping)
            RetireQueueKey(SandboxPlacementService.FormatPreWakeIdempotencyKey(Id, Generation));
        Schedule();
        PublishPeerState();
    }

    public bool HeartbeatDue => State == SandboxState.Running && Holds.Count > 0 &&
        (Control.LastHeartbeatMs is not { } last || NowMs >= last + _options.HeartbeatMinutesWhileHeld * 60_000L);

    public bool Matches(SandboxDeadline deadline) => Id == deadline.SandboxId && Generation == deadline.Generation &&
        Control.DeadlineAction == deadline.Action && Control.DeadlineMs == deadline.DueAtMs && NowMs >= deadline.DueAtMs;

    public void DeferUntilReservationsExpire() =>
        SetDeadline(new(Id, Generation, "sleep", ActiveReservations.Max(x => x.ExpiresAtMs)));

    public void Schedule(long? idleSince = null) =>
        SetDeadline(State switch
        {
            SandboxState.Running when Holds.Count > 0 => new SandboxDeadline(Id, Generation, "held",
                Math.Min(Holds.Min(x => x.ExpiresAtMs ?? long.MaxValue),
                    (Control.LastHeartbeatMs ?? Holds.Min(x => x.AcquiredAtMs)) + _options.HeartbeatMinutesWhileHeld * 60_000L)),
            SandboxState.Running => new SandboxDeadline(Id, Generation, "sleep",
                (idleSince ?? NowMs) + _options.IdleSleepMinutes * 60_000L),
            SandboxState.Waking or SandboxState.Starting => new SandboxDeadline(Id, Generation, "wake", NowMs + 5_000),
            SandboxState.Draining => new SandboxDeadline(Id, Generation, "drain", NowMs + 60_000),
            SandboxState.Deleting => new SandboxDeadline(Id, Generation, "recover-delete", NowMs + 60_000),
            SandboxState.Sleeping => new SandboxDeadline(Id, Generation, "delete",
                (idleSince ?? NowMs) + _options.IdleDeleteDays * 86_400_000L),
            _ => null
        });

    private string Key(string action) => $"sbx-{action}-check:{Id}:{Generation}";

    public bool ReconcileDeadline()
    {
        if (Control.DeadlineAction is not { } action || Control.DeadlineMs is not { } due)
            return false;
        var deadline = new SandboxDeadline(Id, Generation, action, due);
        if (Db.Database.SqlQuery<int>($"""
            SELECT 1 AS Value FROM queue_items
            WHERE queue_name = {SandboxLifecycleStore.DeadlineQueue.Value} AND lane = 'housekeeping'
              AND idempotency_key = {Key(action)} AND status IN ('ready', 'leased')
              AND payload_json = {JsonSerializer.Serialize(deadline)}
            """).Any())
            return false;
        SetDeadline(null);
        SetDeadline(deadline);
        return true;
    }

    private void RetireQueueKey(string key)
    {
        var queue = SandboxLifecycleStore.DeadlineQueue.Value;
        Db.Database.ExecuteSql($"""
            UPDATE queue_items SET idempotency_key = NULL, updated_at_ms = {NowMs},
                status = CASE WHEN status = 'ready' THEN 'cancelled' ELSE status END
            WHERE queue_name = {queue} AND idempotency_key = {key}
            """);
        // Queue maintenance moves completed keys here when purging the original delivery.
        Db.Database.ExecuteSql($"""
            DELETE FROM dedupe_receipts WHERE scope = {queue} AND key = {key}
            """);
    }

    public void SetDeadline(SandboxDeadline? next)
    {
        if (Control.DeadlineAction == next?.Action && Control.DeadlineMs == next?.DueAtMs)
            return;

        var queue = SandboxLifecycleStore.DeadlineQueue;
        if (Control.DeadlineAction is { } old)
        {
            // Cancel in the same write unit. The queue retains cancelled keys indefinitely. Retire
            // this timer's key so a later idle cycle in the same generation can arm it again.
            // Already leased deliveries are fenced by the deadline in their payload.
            RetireQueueKey(Key(old));
        }
        Control.DeadlineAction = next?.Action;
        Control.DeadlineMs = next?.DueAtMs;
        if (next is null)
            return;
        _queue.Enqueue(Db.Unit, queue, new EnqueueRequest
        {
            IdempotencyKey = Key(next.Action), PayloadJson = JsonSerializer.Serialize(next),
            NotBefore = DateTimeOffset.FromUnixTimeMilliseconds(next.DueAtMs),
            Lane = QueueLane.Housekeeping, AuthorityTerm = Term
        });
    }
}
