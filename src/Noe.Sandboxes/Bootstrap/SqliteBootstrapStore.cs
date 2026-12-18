using System.Text.Json;
using Microsoft.EntityFrameworkCore;
using Noe.Abstractions.Queues;
using Noe.Data.Configurations;
using Noe.Data.Entities;
using Noe.Primitives;

namespace Noe.Sandboxes.Bootstrap;

/// <summary>Uses the main writer, including its transaction, for bootstrap and webhook state.</summary>
internal sealed class SqliteBootstrapStore(ISqliteWriteExecutor writer) : SandboxStateTracker,
    IBootstrapTokenStore, IAgent37InboxReceiptStore
{
    private sealed class TokenRow
    {
        public required string SandboxId { get; init; }
        public string RecordJson { get; set; } = "";
        public BootstrapTokenRecord Read() => JsonSerializer.Deserialize<BootstrapTokenRecord>(RecordJson)!;
    }

    private sealed class CleanupRow
    {
        public required string TokenHash { get; init; }
        public required string SandboxId { get; init; }
        public string? SetupKeyRevocation { get; set; }
        public string? EnvCleanup { get; set; }
    }

    private sealed class StateRow
    {
        public required string ExternalId { get; init; }
        public string StateJson { get; set; } = "";
        public TrackedSandboxState Read() => JsonSerializer.Deserialize<TrackedSandboxState>(StateJson)!;
    }

    private sealed class BootstrapDb(IWriteUnit unit) : DbContext
    {
        protected override void OnConfiguring(DbContextOptionsBuilder options) => options.UseSqlite(unit.Connection);

        protected override void OnModelCreating(ModelBuilder model)
        {
            model.ApplyConfiguration(new InboxReceiptEntityConfiguration());
            model.Entity<InboxReceiptEntity>().Property<string?>("status");
            model.Entity<TokenRow>().ToTable("sandbox_bootstrap_tokens").HasKey(x => x.SandboxId);
            model.Entity<CleanupRow>().ToTable("sandbox_bootstrap_cleanups").HasKey(x => x.TokenHash);
            model.Entity<CleanupRow>().Property(x => x.SetupKeyRevocation).HasColumnName("setup_key_revocation");
            model.Entity<CleanupRow>().Property(x => x.EnvCleanup).HasColumnName("env_cleanup");
            model.Entity<StateRow>().ToTable("sandbox_bootstrap_states").HasKey(x => x.ExternalId);
        }
    }

    private volatile bool _initialized;

    private async ValueTask<T> Write<T>(Func<BootstrapDb, T> action, CancellationToken ct)
    {
        var result = await writer.ExecuteAsync((unit, token) =>
        {
            token.ThrowIfCancellationRequested();
            using var db = new BootstrapDb(unit);
            db.Database.UseTransaction(unit.Transaction);
            if (!_initialized)
            {
                db.Database.ExecuteSqlRaw(db.Database.GenerateCreateScript()
                    .Replace("CREATE TABLE ", "CREATE TABLE IF NOT EXISTS ", StringComparison.Ordinal)
                    .Replace("CREATE INDEX ", "CREATE INDEX IF NOT EXISTS ", StringComparison.Ordinal));
                if (!db.Database.SqlQueryRaw<int>("""
                    SELECT 1 AS Value FROM pragma_table_info('inbox_receipts') WHERE name = 'status'
                    """).Any())
                    db.Database.ExecuteSqlRaw("ALTER TABLE inbox_receipts ADD COLUMN status TEXT");
            }
            var value = action(db);
            db.SaveChanges();
            return ValueTask.FromResult(value);
        }, ct);
        _initialized = true;
        return result;
    }

    public async ValueTask StoreAsync(BootstrapTokenRecord record, CancellationToken ct = default)
    {
        BootstrapRedemption.Validate(record);
        await Write(db =>
        {
            var row = db.Set<TokenRow>().Find(record.SandboxId.Value) ??
                db.Add(new TokenRow { SandboxId = record.SandboxId.Value }).Entity;
            row.RecordJson = JsonSerializer.Serialize(record);
            return true;
        }, ct);
    }

    public ValueTask<BootstrapTokenRecord?> GetRecordAsync(SandboxId sandboxId, CancellationToken ct = default) =>
        Write(db => db.Set<TokenRow>().Find(sandboxId.Value)?.Read(), ct);

    public ValueTask<BootstrapRedemptionResult> TryRedeemAsync(SandboxId sandboxId, ReadOnlyMemory<byte> presentedTokenSha256,
        DateTimeOffset nowUtc, PeerId? expectedPeerId = null, JournalGeneration? expectedGeneration = null,
        CancellationToken ct = default, SandboxExternalId? expectedExternalId = null) => Write(db =>
    {
        var row = db.Set<TokenRow>().Find(sandboxId.Value);
        var result = BootstrapRedemption.Check(row?.Read(), sandboxId, presentedTokenSha256, nowUtc,
            expectedPeerId, expectedGeneration, expectedExternalId);
        if (!result.Succeeded || result.Record is not { } record)
            return result;

        // A catalog entry, when present, can supersede the binding minted at issuance.
        var external = record.ExternalId?.Value;
        if (db.Database.SqlQueryRaw<int>("SELECT 1 AS Value FROM sqlite_master WHERE type='table' AND name='sandboxes'").Any() &&
            db.Database.SqlQuery<int>($"""
                SELECT 1 AS Value FROM sandboxes WHERE sandbox_id = {sandboxId.Value} AND
                (generation IS NOT {record.Generation.Value} OR mesh_peer_id IS NOT {record.PeerId.Value} OR
                 ({external} IS NOT NULL AND external_id <> {external}) OR state IN ('deleted','deleting'))
                """).Any())
            return new BootstrapRedemptionResult(BootstrapRedemptionStatus.BindingMismatch, FailureReason: "Stale catalog binding.");

        row!.RecordJson = JsonSerializer.Serialize(record);
        var cleanup = BootstrapCleanup.For(record);
        db.Add(new CleanupRow
        {
            TokenHash = record.TokenHash.Value, SandboxId = sandboxId.Value,
            SetupKeyRevocation = cleanup.SetupKeyId, EnvCleanup = cleanup.ExternalId?.Value
        });
        return result;
    }, ct);

    public ValueTask<IReadOnlyList<BootstrapCleanup>> PendingAsync(Sha256Digest? tokenHash, CancellationToken ct) =>
        Write<IReadOnlyList<BootstrapCleanup>>(db =>
        {
            var hash = tokenHash?.Value;
            return db.Set<CleanupRow>().Where(x => (hash == null || x.TokenHash == hash) &&
                (x.SetupKeyRevocation != null || x.EnvCleanup != null)).AsEnumerable()
                .Select(x => new BootstrapCleanup(new(x.TokenHash), new(x.SandboxId), x.SetupKeyRevocation,
                    x.EnvCleanup is null ? null : new SandboxExternalId(x.EnvCleanup))).ToArray();
        }, ct);

    public async ValueTask ConfirmAsync(Sha256Digest tokenHash, BootstrapCleanupAction action, CancellationToken ct) =>
        await Write(db =>
        {
            var row = db.Set<CleanupRow>().Find(tokenHash.Value)!;
            if (action == BootstrapCleanupAction.SetupKeyRevocation)
                row.SetupKeyRevocation = null;
            else if (action == BootstrapCleanupAction.EnvCleanup)
                row.EnvCleanup = null;
            return true;
        }, ct);

    public override ValueTask<TrackedSandboxState?> GetAsync(SandboxExternalId externalId, CancellationToken ct = default) =>
        Write(db => db.Set<StateRow>().Find(externalId.Value)?.Read(), ct);

    public override ValueTask<IReadOnlyList<TrackedSandboxState>> ListAllAsync(CancellationToken ct = default) =>
        Write<IReadOnlyList<TrackedSandboxState>>(db => db.Set<StateRow>().AsEnumerable().Select(row => row.Read()).ToArray(), ct);

    protected override ValueTask<bool> UpdateAsync(SandboxExternalId id, Func<TrackedSandboxState?, TrackedSandboxState?> update,
        CancellationToken ct) => Write(db =>
    {
        var row = db.Set<StateRow>().Find(id.Value);
        if (update(row?.Read()) is not { } state)
            return false;
        row ??= db.Add(new StateRow { ExternalId = id.Value }).Entity;
        row.StateJson = JsonSerializer.Serialize(state);
        return true;
    }, ct);

    public ValueTask<bool> TryRecordAsync(InboxReceiptEntity receipt, CancellationToken ct = default) => Write(db =>
    {
        if (db.Set<InboxReceiptEntity>().Find(receipt.Source, receipt.DeliveryId) is not null)
            return false;
        db.Add(receipt).Property<string>("status").CurrentValue = "pending_projection";
        return true;
    }, ct);

    public ValueTask<InboxReceiptEntity?> GetByWebhookIdAsync(string webhookId, CancellationToken ct = default) =>
        Write(db => db.Set<InboxReceiptEntity>().Find(Agent37WebhookHandler.WebhookSource, webhookId), ct);

    public ValueTask<bool> IsProjectedAsync(string webhookId, CancellationToken ct) =>
        Write(db => db.Set<InboxReceiptEntity>().Any(x => x.Source == Agent37WebhookHandler.WebhookSource &&
            x.DeliveryId == webhookId && EF.Property<string>(x, "status") == "projected"), ct);

    public async ValueTask MarkProjectedAsync(string webhookId, CancellationToken ct) => await Write(db =>
    {
        var row = db.Set<InboxReceiptEntity>().Find(Agent37WebhookHandler.WebhookSource, webhookId)!;
        db.Entry(row).Property<string>("status").CurrentValue = "projected";
        return true;
    }, ct);
}
