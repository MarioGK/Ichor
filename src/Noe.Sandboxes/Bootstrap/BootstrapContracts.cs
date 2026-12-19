using System.Security.Cryptography;
using System.Text;
using Noe.Contracts.Sandboxes;
using Noe.Data.Entities;
using Noe.Primitives;
using Noe.Sandboxes.Agent37;
using Noe.Vpn;

namespace Noe.Sandboxes.Bootstrap;

/// <summary>
/// Store for single-use bootstrap token hashes bound to <c>(SandboxId, PeerId, Generation)</c>.
/// Implementations MUST store only SHA-256 digests and MUST redeem/invalidate atomically with constant-time comparison.
/// </summary>
public interface IBootstrapTokenStore
{
    ValueTask StoreAsync(BootstrapTokenRecord record, CancellationToken ct = default);

    ValueTask<BootstrapRedemptionResult> TryRedeemAsync(
        SandboxId sandboxId,
        ReadOnlyMemory<byte> presentedTokenSha256,
        DateTimeOffset nowUtc,
        PeerId? expectedPeerId = null,
        JournalGeneration? expectedGeneration = null,
        CancellationToken ct = default,
        SandboxExternalId? expectedExternalId = null);

    ValueTask<BootstrapTokenRecord?> GetRecordAsync(SandboxId sandboxId, CancellationToken ct = default);
    ValueTask<IReadOnlyList<BootstrapCleanup>> PendingAsync(Sha256Digest? tokenHash, CancellationToken ct);
    ValueTask ConfirmAsync(Sha256Digest tokenHash, BootstrapCleanupAction action, CancellationToken ct);
}

public enum BootstrapCleanupAction { SetupKeyRevocation, EnvCleanup }

public sealed record BootstrapCleanup(Sha256Digest TokenHash, SandboxId SandboxId, string? SetupKeyId,
    SandboxExternalId? ExternalId)
{
    internal static BootstrapCleanup For(BootstrapTokenRecord record) =>
        new(record.TokenHash, record.SandboxId, string.IsNullOrWhiteSpace(record.MeshSetupKeyId) ? null : record.MeshSetupKeyId,
            record.ExternalId);

    internal BootstrapCleanup Confirm(BootstrapCleanupAction action) => action switch
    {
        BootstrapCleanupAction.SetupKeyRevocation => this with { SetupKeyId = null },
        BootstrapCleanupAction.EnvCleanup => this with { ExternalId = null },
        _ => throw new ArgumentOutOfRangeException(nameof(action))
    };
}

internal static class BootstrapRedemption
{
    public static void Validate(BootstrapTokenRecord record)
    {
        ArgumentNullException.ThrowIfNull(record);
        if (record.SandboxId == default || record.PeerId == default || record.Generation == default ||
            record.ExternalId is { } external && external == default || record.TokenHash == default || record.IsRedeemed)
            throw new ArgumentException("An unused token and complete sandbox binding are required.", nameof(record));
    }

    public static BootstrapRedemptionResult Check(BootstrapTokenRecord? record, SandboxId id, ReadOnlyMemory<byte> hash,
        DateTimeOffset now, PeerId? peer, JournalGeneration? generation, SandboxExternalId? external)
    {
        if (record is null)
            return new(BootstrapRedemptionStatus.NotFound, FailureReason: "No bootstrap token record.");
        if (!CryptographicOperations.FixedTimeEquals(hash.Span, Convert.FromHexString(record.TokenHash.Value)))
            return new(BootstrapRedemptionStatus.InvalidToken, FailureReason: "Token digest mismatch.");
        if (id == default || id != record.SandboxId || peer is null || peer.Value == default || peer != record.PeerId ||
            generation is null || generation.Value == default || generation != record.Generation ||
            external.HasValue && external != record.ExternalId)
            return new(BootstrapRedemptionStatus.BindingMismatch, FailureReason: "Bootstrap token binding mismatch.");
        if (record.IsRedeemed)
            return new(BootstrapRedemptionStatus.AlreadyRedeemed, record, "Token already redeemed.");
        if (now >= record.ExpiresAtUtc)
            return new(BootstrapRedemptionStatus.Expired, record, "Token expired.");
        return new(BootstrapRedemptionStatus.Succeeded, record with { IsRedeemed = true, RedeemedAtUtc = now });
    }
}

public sealed class InMemoryBootstrapTokenStore : IBootstrapTokenStore
{
    private readonly Lock _gate = new();
    private readonly Dictionary<SandboxId, BootstrapTokenRecord> _entries = [];
    private readonly Dictionary<Sha256Digest, BootstrapCleanup> _pending = [];

    public ValueTask StoreAsync(BootstrapTokenRecord record, CancellationToken ct = default)
    {
        BootstrapRedemption.Validate(record);
        ct.ThrowIfCancellationRequested();
        lock (_gate)
            _entries[record.SandboxId] = record;
        return ValueTask.CompletedTask;
    }

    public ValueTask<BootstrapRedemptionResult> TryRedeemAsync(SandboxId sandboxId,
        ReadOnlyMemory<byte> presentedTokenSha256, DateTimeOffset nowUtc, PeerId? expectedPeerId = null,
        JournalGeneration? expectedGeneration = null, CancellationToken ct = default, SandboxExternalId? expectedExternalId = null)
    {
        ct.ThrowIfCancellationRequested();
        lock (_gate)
        {
            var result = BootstrapRedemption.Check(_entries.GetValueOrDefault(sandboxId), sandboxId,
                presentedTokenSha256, nowUtc, expectedPeerId, expectedGeneration, expectedExternalId);
            if (result.Succeeded && result.Record is { } record)
            {
                _entries[sandboxId] = record;
                _pending[record.TokenHash] = BootstrapCleanup.For(record);
            }
            return ValueTask.FromResult(result);
        }
    }

    public ValueTask<BootstrapTokenRecord?> GetRecordAsync(SandboxId sandboxId, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        lock (_gate)
            return ValueTask.FromResult(_entries.GetValueOrDefault(sandboxId));
    }

    public ValueTask<IReadOnlyList<BootstrapCleanup>> PendingAsync(Sha256Digest? tokenHash, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        lock (_gate)
            return ValueTask.FromResult<IReadOnlyList<BootstrapCleanup>>(_pending.Values
                .Where(x => (tokenHash == null || x.TokenHash == tokenHash) && (x.ExternalId != null || x.SetupKeyId != null))
                .ToArray());
    }

    public ValueTask ConfirmAsync(Sha256Digest tokenHash, BootstrapCleanupAction action, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        lock (_gate)
        {
            if (_pending.TryGetValue(tokenHash, out var pending))
            {
                var remaining = pending.Confirm(action);
                if (remaining.ExternalId is null && remaining.SetupKeyId is null)
                    _pending.Remove(tokenHash);
                else
                    _pending[tokenHash] = remaining;
            }
        }
        return ValueTask.CompletedTask;
    }
}

/// <summary>
/// Unsets <c>NOE_BOOTSTRAP_TOKEN</c> on the sandbox provider (<c>PATCH /v1/instances/{id} {"env":{"NOE_BOOTSTRAP_TOKEN":null}}</c>)
/// so rebuilds or <c>memory_not_restored</c> wakes never replay the bootstrap token (F03 §2 Finding #5).
/// </summary>
public interface IBootstrapEnvCleaner
{
    Task UnsetBootstrapTokenAsync(SandboxExternalId externalId, CancellationToken ct);
}

/// <summary>
/// Default <see cref="IBootstrapEnvCleaner"/> delegating to <see cref="Agent37ManagementClient.UnsetBootstrapEnvAsync"/>.
/// </summary>
public sealed class Agent37BootstrapEnvCleaner : IBootstrapEnvCleaner
{
    private readonly Agent37ManagementClient _managementClient;

    public Agent37BootstrapEnvCleaner(Agent37ManagementClient managementClient)
    {
        _managementClient = managementClient ?? throw new ArgumentNullException(nameof(managementClient));
    }

    public async Task UnsetBootstrapTokenAsync(SandboxExternalId externalId, CancellationToken ct) =>
        await _managementClient.UnsetBootstrapEnvAsync(externalId, ct).ConfigureAwait(false);
}

/// <summary>
/// Optional revoker for one-off NetBird setup keys once a sandbox completes bootstrap authentication (F03 §2 Finding #2).
/// </summary>
public interface IMeshSetupKeyRevoker
{
    Task RevokeSetupKeyAsync(string setupKeyId, CancellationToken ct);
}

/// <summary>
/// Adapter delegating setup-key revocation to <see cref="NetBirdMeshProvider.RevokeEnrollmentAsync(string, IReadOnlyList{string}?, CancellationToken)"/>.
/// </summary>
public sealed class NetBirdMeshSetupKeyRevoker : IMeshSetupKeyRevoker
{
    private readonly NetBirdMeshProvider _meshProvider;

    public NetBirdMeshSetupKeyRevoker(NetBirdMeshProvider meshProvider)
    {
        _meshProvider = meshProvider ?? throw new ArgumentNullException(nameof(meshProvider));
    }

    public async Task RevokeSetupKeyAsync(string setupKeyId, CancellationToken ct) =>
        await _meshProvider.RevokeEnrollmentAsync(setupKeyId, autoGroups: null, ct: ct).ConfigureAwait(false);
}

/// <summary>
/// Optional callback invoked when a cold wake (<c>memory_not_restored</c>) drops in-memory PTYs and ephemeral processes,
/// allowing the host to re-push execution grants and re-sync guest state before execution resumes (§10.3, F03 §4.4).
/// </summary>
public interface IColdWakeResyncHandler
{
    Task HandleColdWakeResyncAsync(SandboxExternalId externalId, WakeOutcome? wakeOutcome, CancellationToken ct);
}

/// <summary>
/// Tracks live sandbox lifecycle state across wakes, readiness probes, and webhooks.
/// </summary>
public interface ISandboxStateTracker
{
    ValueTask<TrackedSandboxState?> GetAsync(SandboxExternalId externalId, CancellationToken ct = default);
    ValueTask UpsertAsync(TrackedSandboxState state, CancellationToken ct = default);

    /// <summary>
    /// Applies a webhook status update only if <paramref name="eventTimestampUtc"/> is strictly newer than
    /// the previously applied status timestamp for <paramref name="externalId"/> (out-of-order defense, F03 §4.7).
    /// </summary>
    ValueTask<bool> TryApplyWebhookStatusAsync(
        SandboxExternalId externalId,
        SandboxState newState,
        DateTimeOffset eventTimestampUtc,
        bool memoryNotRestored,
        string? statusReasonCode,
        string? statusReasonMessage,
        DateTimeOffset observedAtUtc,
        CancellationToken ct = default);

    ValueTask MarkColdWakeAsync(
        SandboxExternalId externalId,
        string? statusReasonCode,
        string? statusReasonMessage,
        DateTimeOffset observedAtUtc,
        CancellationToken ct = default);

    ValueTask ClearColdWakeResyncPendingAsync(
        SandboxExternalId externalId,
        DateTimeOffset observedAtUtc,
        CancellationToken ct = default);

    ValueTask MarkReadinessStageAsync(
        SandboxExternalId externalId,
        GuestReadinessStage stage,
        DateTimeOffset observedAtUtc,
        CancellationToken ct = default);

    ValueTask<IReadOnlyList<TrackedSandboxState>> ListAllAsync(CancellationToken ct = default);
}

/// <summary>Each update runs under the store lock or in one SQLite write transaction.</summary>
public abstract class SandboxStateTracker : ISandboxStateTracker
{
    public abstract ValueTask<TrackedSandboxState?> GetAsync(SandboxExternalId externalId, CancellationToken ct = default);
    public abstract ValueTask<IReadOnlyList<TrackedSandboxState>> ListAllAsync(CancellationToken ct = default);
    protected abstract ValueTask<bool> UpdateAsync(SandboxExternalId id,
        Func<TrackedSandboxState?, TrackedSandboxState?> update, CancellationToken ct);

    public async ValueTask UpsertAsync(TrackedSandboxState state, CancellationToken ct = default) =>
        await UpdateAsync(state.ExternalId, old => old?.LastStatusTimestampUtc is { } last &&
            (state.LastStatusTimestampUtc is null || state.LastStatusTimestampUtc < last) ? null : state, ct);

    public ValueTask<bool> TryApplyWebhookStatusAsync(SandboxExternalId externalId, SandboxState newState,
        DateTimeOffset eventTimestampUtc, bool memoryNotRestored, string? statusReasonCode, string? statusReasonMessage,
        DateTimeOffset observedAtUtc, CancellationToken ct = default) =>
        UpdateAsync(externalId, old =>
        {
            if (old?.LastStatusTimestampUtc >= eventTimestampUtc)
                return null;
            var previous = old ?? new TrackedSandboxState(externalId, newState, observedAtUtc);
            return previous with
            {
                State = newState,
                LastStatusTimestampUtc = eventTimestampUtc,
                UpdatedAtUtc = observedAtUtc,
                MemoryNotRestored = memoryNotRestored,
                InMemoryProcessesLost = memoryNotRestored || (previous.InMemoryProcessesLost && newState != SandboxState.Sleeping),
                RequiresColdWakeResync = memoryNotRestored || (previous.RequiresColdWakeResync && newState == SandboxState.Running),
                LastStatusReasonCode = statusReasonCode,
                LastStatusReasonMessage = statusReasonMessage,
                LastReadinessStage = newState is SandboxState.Sleeping or SandboxState.Stopped or SandboxState.Deleted || memoryNotRestored
                    ? GuestReadinessStage.Unknown : previous.LastReadinessStage
            };
        }, ct);

    public async ValueTask MarkColdWakeAsync(SandboxExternalId externalId, string? statusReasonCode,
        string? statusReasonMessage, DateTimeOffset observedAtUtc, CancellationToken ct = default) =>
        await UpdateAsync(externalId, old => (old ?? new TrackedSandboxState(externalId, SandboxState.Running, observedAtUtc)) with
        {
            State = SandboxState.Running, UpdatedAtUtc = observedAtUtc, MemoryNotRestored = true,
            InMemoryProcessesLost = true, RequiresColdWakeResync = true, LastReadinessStage = GuestReadinessStage.Unknown,
            LastStatusReasonCode = statusReasonCode ?? "memory_not_restored", LastStatusReasonMessage = statusReasonMessage
        }, ct);

    public async ValueTask ClearColdWakeResyncPendingAsync(SandboxExternalId externalId, DateTimeOffset observedAtUtc,
        CancellationToken ct = default) => await UpdateAsync(externalId, old => old is null ? null :
            old with { RequiresColdWakeResync = false, UpdatedAtUtc = observedAtUtc }, ct);

    public async ValueTask MarkReadinessStageAsync(SandboxExternalId externalId, GuestReadinessStage stage,
        DateTimeOffset observedAtUtc, CancellationToken ct = default) =>
        await UpdateAsync(externalId, old => (old ?? new TrackedSandboxState(externalId, SandboxState.Running, observedAtUtc)) with
            { LastReadinessStage = stage, UpdatedAtUtc = observedAtUtc }, ct);

    internal async ValueTask UpdateStatePreservingFieldsAsync(SandboxExternalId externalId, SandboxState newState,
        DateTimeOffset observedAtUtc, CancellationToken ct = default) =>
        await UpdateAsync(externalId, old => old is not null
            ? old with { State = newState, UpdatedAtUtc = observedAtUtc }
            : new TrackedSandboxState(externalId, newState, observedAtUtc), ct).ConfigureAwait(false);
}

public sealed class InMemorySandboxStateTracker : SandboxStateTracker
{
    private readonly Lock _gate = new();
    private readonly Dictionary<SandboxExternalId, TrackedSandboxState> _states = [];

    public override ValueTask<TrackedSandboxState?> GetAsync(SandboxExternalId externalId, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        lock (_gate)
            return ValueTask.FromResult(_states.GetValueOrDefault(externalId));
    }

    protected override ValueTask<bool> UpdateAsync(SandboxExternalId id,
        Func<TrackedSandboxState?, TrackedSandboxState?> update, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        lock (_gate)
        {
            if (update(_states.GetValueOrDefault(id)) is not { } state)
                return ValueTask.FromResult(false);
            _states[id] = state;
            return ValueTask.FromResult(true);
        }
    }

    public override ValueTask<IReadOnlyList<TrackedSandboxState>> ListAllAsync(CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        lock (_gate)
            return ValueTask.FromResult<IReadOnlyList<TrackedSandboxState>>([.. _states.Values]);
    }
}

/// <summary>
/// Durable idempotent store for verified Agent 37 <c>inbox_receipts</c> keyed by <c>webhook-id</c>.
/// </summary>
public interface IAgent37InboxReceiptStore
{
    /// <summary>
    /// Atomically records <paramref name="receipt"/> if <see cref="InboxReceiptEntity.WebhookId"/> has not been seen before.
    /// Returns <c>true</c> if inserted, or <c>false</c> if deduplicated.
    /// </summary>
    ValueTask<bool> TryRecordAsync(InboxReceiptEntity receipt, CancellationToken ct = default);

    ValueTask<InboxReceiptEntity?> GetByWebhookIdAsync(string webhookId, CancellationToken ct = default);
    ValueTask<bool> IsProjectedAsync(string webhookId, CancellationToken ct);
    ValueTask MarkProjectedAsync(string webhookId, CancellationToken ct);
}

/// <summary>
/// Thread-safe in-memory <see cref="IAgent37InboxReceiptStore"/> deduplicating strictly by <c>webhook-id</c>.
/// </summary>
public sealed class InMemoryAgent37InboxReceiptStore : IAgent37InboxReceiptStore
{
    private readonly Lock _gate = new();
    private readonly Dictionary<string, InboxReceiptEntity> _receipts = new(StringComparer.Ordinal);

    private readonly HashSet<string> _projected = new(StringComparer.Ordinal);

    public ValueTask<bool> IsProjectedAsync(string webhookId, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        lock (_gate)
            return ValueTask.FromResult(_projected.Contains(webhookId));
    }

    public ValueTask MarkProjectedAsync(string webhookId, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        lock (_gate)
            _projected.Add(webhookId);
        return ValueTask.CompletedTask;
    }

    public ValueTask<bool> TryRecordAsync(InboxReceiptEntity receipt, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(receipt);
        ct.ThrowIfCancellationRequested();

        if (string.IsNullOrWhiteSpace(receipt.WebhookId))
            throw new ArgumentException("InboxReceiptEntity.WebhookId is required.", nameof(receipt));

        lock (_gate)
        {
            return ValueTask.FromResult(_receipts.TryAdd(receipt.WebhookId, receipt));
        }
    }

    public ValueTask<InboxReceiptEntity?> GetByWebhookIdAsync(string webhookId, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        if (string.IsNullOrWhiteSpace(webhookId))
            return ValueTask.FromResult<InboxReceiptEntity?>(null);

        lock (_gate)
        {
            return ValueTask.FromResult(_receipts.TryGetValue(webhookId, out InboxReceiptEntity? receipt) ? receipt : null);
        }
    }
}

/// <summary>
/// Read-only view of locally committed sandbox registry rows used by <see cref="SandboxReconciler"/>.
/// </summary>
public interface ISandboxRegistryReader
{
    Task<IReadOnlyList<KnownSandboxRecord>> ListKnownSandboxesAsync(CancellationToken ct = default);
}

internal static class BootstrapCrypto
{
    public const int TokenEntropyBytes = 32;
    public const string TokenPrefix = "noe_boot_";

    private static readonly UTF8Encoding Utf8NoBom = new(encoderShouldEmitUTF8Identifier: false, throwOnInvalidBytes: true);

    public static string GenerateBootstrapToken()
    {
        Span<byte> randomBytes = stackalloc byte[TokenEntropyBytes];
        RandomNumberGenerator.Fill(randomBytes);
        string encoded = Convert.ToBase64String(randomBytes)
            .Replace('+', '-')
            .Replace('/', '_')
            .TrimEnd('=');
        return TokenPrefix + encoded;
    }

    public static byte[] ComputeSha256Bytes(string rawToken)
    {
        ArgumentNullException.ThrowIfNull(rawToken);
        return SHA256.HashData(Utf8NoBom.GetBytes(rawToken));
    }

    public static Sha256Digest ComputeSha256Digest(string rawToken) =>
        new(Convert.ToHexStringLower(ComputeSha256Bytes(rawToken)));
}
