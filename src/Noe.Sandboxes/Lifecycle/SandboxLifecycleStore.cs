using System.Text.Json;
using Microsoft.EntityFrameworkCore;
using Noe.Abstractions.Queues;
using Noe.Contracts.Queues;
using Noe.Contracts.Sandboxes;
using Noe.Data.Configurations;
using Noe.Data.Entities;
using Noe.Primitives;
using Noe.Queues.Engine;

namespace Noe.Sandboxes.Lifecycle;

public sealed record SandboxLifecycleStatus(
    SandboxId SandboxId, SandboxExternalId ExternalId, JournalGeneration Generation, OwnerEpoch OwnerEpoch,
    SandboxState State, long StateVersion, bool ColdWakeRequired, DateTimeOffset? DeadlineUtc);

public sealed record SandboxDeadline(SandboxId SandboxId, JournalGeneration Generation, string Action, long DueAtMs);

/// <summary>All admission checks and changes to the catalog, holds and deadlines share the noe.db writer.</summary>
public sealed class SandboxLifecycleStore(
    ISqliteWriteExecutor writer, INoeQueue queue, TimeProvider clock, Func<AuthorityTerm> currentTerm,
    Agent37ProviderOptions options)
{
    public static readonly QueueName DeadlineQueue = new("sandbox-lifecycle");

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
            return ValueTask.FromResult(db.Database.ExecuteSqlRaw(sql));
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
        return box.Status;
    }, ct);

    public ValueTask<SandboxLifecycleStatus> GetStatusAsync(SandboxId id, CancellationToken ct = default) =>
        WithSandbox(id, box => box.Status, ct);

    internal ValueTask<T> WithSandbox<T>(SandboxId id, Func<SandboxTransaction, T> action, CancellationToken ct) =>
        Write(db => action(Load(db, id)), ct);

    internal ValueTask<T> Write<T>(Func<LifecycleDb, T> action, CancellationToken ct) =>
        writer.ExecuteAsync((unit, token) =>
        {
            token.ThrowIfCancellationRequested();
            using var db = LifecycleDb.Open(unit);
            var result = action(db);
            db.SaveChanges();
            return ValueTask.FromResult(result);
        }, ct);

    internal SandboxTransaction Load(LifecycleDb db, SandboxId id)
    {
        var row = db.Set<SandboxEntity>().Find(id.Value) ?? throw new KeyNotFoundException($"Unknown sandbox {id}.");
        var control = db.Set<LifecycleControl>().Find(id.Value);
        if (control is null)
        {
            control = new() { SandboxId = id.Value, Generation = row.Generation, OwnerEpoch = row.OwnerEpoch };
            db.Add(control);
        }
        if (row.Generation != control.Generation || row.OwnerEpoch != control.OwnerEpoch)
            throw new InvalidOperationException("Lifecycle owner epoch or generation is stale.");

        return new(db, row, control, queue, options, clock.GetUtcNow().ToUnixTimeMilliseconds(), currentTerm());
    }
}

internal sealed class LifecycleDb(IWriteUnit unit) : DbContext
{
    public IWriteUnit Unit { get; } = unit;

    protected override void OnConfiguring(DbContextOptionsBuilder options) => options.UseSqlite(Unit.Connection);

    protected override void OnModelCreating(ModelBuilder model)
    {
        model.ApplyConfiguration(new SandboxEntityConfiguration());
        model.ApplyConfiguration(new PlacementReservationEntityConfiguration());
        model.ApplyConfiguration(new LifecycleHoldEntityConfiguration());
        model.ApplyConfiguration(new EvacuationManifestEntityConfiguration());
        model.ApplyConfiguration(new EvacuationAckEntityConfiguration());
        model.ApplyConfiguration(new DeletionReceiptEntityConfiguration());
        model.Entity<LifecycleControl>().ToTable("sandbox_lifecycle").HasKey(x => x.SandboxId);
        model.Entity<InventorySnapshot>().ToTable("sandbox_evacuation_inventory").HasKey(x => new { x.SandboxId, x.Generation });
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
    public long NowMs { get; }
    public DateTimeOffset Now => DateTimeOffset.FromUnixTimeMilliseconds(NowMs);
    public SandboxState State => Enum.Parse<SandboxState>(Row.State, ignoreCase: true);
    public List<LifecycleHoldEntity> Holds { get; }
    private IQueryable<PlacementReservationEntity> ActiveReservations => Db.Set<PlacementReservationEntity>().Where(x =>
        x.SandboxId == Row.SandboxId && x.State.ToLower() == "active" && x.ReleasedAtMs == null && x.ExpiresAtMs > NowMs);
    public int Reservations => ActiveReservations.Count();
    public SandboxLifecycleStatus Status => new(Id, ExternalId, Generation, new(Row.OwnerEpoch), State,
        Row.StateVersion, Control.ColdWakeRequired,
        Control.DeadlineMs is { } ms ? DateTimeOffset.FromUnixTimeMilliseconds(ms) : null);

    internal SandboxTransaction(LifecycleDb db, SandboxEntity row, LifecycleControl control, INoeQueue queue,
        Agent37ProviderOptions options, long nowMs, AuthorityTerm term)
    {
        (Db, Row, Control, _queue, _options, NowMs, Term) = (db, row, control, queue, options, nowMs, term);
        Holds = db.Set<LifecycleHoldEntity>().Where(x => x.SandboxId == row.SandboxId && x.State.ToLower() == "active").ToList();
        var expired = Holds.Where(x => x.ExpiresAtMs <= nowMs).ToList();
        foreach (var hold in expired)
        {
            hold.State = "expired";
            hold.ReleasedAtMs = hold.ExpiresAtMs;
            Holds.Remove(hold);
        }
        if (expired.Count > 0 && State == SandboxState.Running)
            Schedule(expired.Max(x => x.ExpiresAtMs));
    }

    public void Transition(SandboxState state)
    {
        Row.State = state.ToString().ToLowerInvariant();
        Row.StateVersion++;
        Row.AuthorityTerm = Term.Value;
        Row.UpdatedAtMs = NowMs;
        Control.PauseCommitted = false;
        Control.Flushing = false;
        Schedule();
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
            SandboxState.Sleeping => new SandboxDeadline(Id, Generation, "delete",
                (idleSince ?? NowMs) + _options.IdleDeleteDays * 86_400_000L),
            _ => null
        });

    public void SetDeadline(SandboxDeadline? next)
    {
        if (Control.DeadlineAction == next?.Action && Control.DeadlineMs == next?.DueAtMs)
            return;

        var queue = SandboxLifecycleStore.DeadlineQueue;
        string Key(string action) => $"sbx-{action}-check:{Id}:{Generation}";
        if (Control.DeadlineAction is { } old)
        {
            // Cancel in the same write unit. The queue retains cancelled keys indefinitely. Retire
            // this timer's key so a later idle cycle in the same generation can arm it again.
            // Already leased deliveries are fenced by the deadline in their payload.
            string key = Key(old);
            Db.Database.ExecuteSql($"""
                UPDATE queue_items SET idempotency_key = NULL, updated_at_ms = {NowMs},
                    status = CASE WHEN status = 'ready' THEN 'cancelled' ELSE status END
                WHERE queue_name = {queue.Value} AND idempotency_key = {key}
                """);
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
