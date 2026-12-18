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
        CancellationToken ct = default);

    ValueTask<BootstrapTokenRecord?> GetRecordAsync(SandboxId sandboxId, CancellationToken ct = default);
}

/// <summary>
/// Thread-safe in-memory <see cref="IBootstrapTokenStore"/> holding only SHA-256 hashes (never raw tokens).
/// </summary>
public sealed class InMemoryBootstrapTokenStore : IBootstrapTokenStore
{
    private readonly Lock _gate = new();
    private readonly Dictionary<string, StoredEntry> _entries = new(StringComparer.Ordinal);

    public ValueTask StoreAsync(BootstrapTokenRecord record, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(record);
        ct.ThrowIfCancellationRequested();

        if (string.IsNullOrEmpty(record.SandboxId.Value))
            throw new ArgumentException("SandboxId is required.", nameof(record));

        if (string.IsNullOrEmpty(record.TokenHash.Value))
            throw new ArgumentException("TokenHash is required.", nameof(record));

        byte[] hashBytes = Convert.FromHexString(record.TokenHash.Value);
        if (hashBytes.Length != SHA256.HashSizeInBytes)
            throw new ArgumentException("TokenHash must be a 32-byte SHA-256 hex digest.", nameof(record));

        lock (_gate)
        {
            _entries[record.SandboxId.Value] = new StoredEntry(record, hashBytes);
        }

        return ValueTask.CompletedTask;
    }

    public ValueTask<BootstrapRedemptionResult> TryRedeemAsync(
        SandboxId sandboxId,
        ReadOnlyMemory<byte> presentedTokenSha256,
        DateTimeOffset nowUtc,
        PeerId? expectedPeerId = null,
        JournalGeneration? expectedGeneration = null,
        CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();

        if (string.IsNullOrEmpty(sandboxId.Value) || presentedTokenSha256.Length != SHA256.HashSizeInBytes)
        {
            return ValueTask.FromResult(new BootstrapRedemptionResult(
                BootstrapRedemptionStatus.InvalidToken,
                FailureReason: "Bootstrap token presentation is invalid."));
        }

        lock (_gate)
        {
            if (!_entries.TryGetValue(sandboxId.Value, out StoredEntry? entry))
            {
                return ValueTask.FromResult(new BootstrapRedemptionResult(
                    BootstrapRedemptionStatus.NotFound,
                    FailureReason: $"No bootstrap token record exists for sandbox '{sandboxId.Value}'."));
            }

            BootstrapTokenRecord record = entry.Record;

            if (record.IsRedeemed)
            {
                return ValueTask.FromResult(new BootstrapRedemptionResult(
                    BootstrapRedemptionStatus.AlreadyRedeemed,
                    Record: record,
                    FailureReason: $"Bootstrap token for sandbox '{sandboxId.Value}' has already been redeemed."));
            }

            if (nowUtc >= record.ExpiresAtUtc)
            {
                return ValueTask.FromResult(new BootstrapRedemptionResult(
                    BootstrapRedemptionStatus.Expired,
                    Record: record,
                    FailureReason: $"Bootstrap token for sandbox '{sandboxId.Value}' expired at {record.ExpiresAtUtc:O}."));
            }

            if (expectedPeerId is { } peer && peer != record.PeerId)
            {
                return ValueTask.FromResult(new BootstrapRedemptionResult(
                    BootstrapRedemptionStatus.BindingMismatch,
                    Record: record,
                    FailureReason: $"Bootstrap token peer binding mismatch for sandbox '{sandboxId.Value}'."));
            }

            if (expectedGeneration is { } gen && gen != record.Generation)
            {
                return ValueTask.FromResult(new BootstrapRedemptionResult(
                    BootstrapRedemptionStatus.BindingMismatch,
                    Record: record,
                    FailureReason: $"Bootstrap token generation binding mismatch for sandbox '{sandboxId.Value}'."));
            }

            bool matched = CryptographicOperations.FixedTimeEquals(presentedTokenSha256.Span, entry.HashBytes);
            if (!matched)
            {
                return ValueTask.FromResult(new BootstrapRedemptionResult(
                    BootstrapRedemptionStatus.InvalidToken,
                    FailureReason: $"Bootstrap token digest mismatch for sandbox '{sandboxId.Value}'."));
            }

            // Atomically invalidate before releasing the lock so concurrent or repeat redemptions always fail.
            BootstrapTokenRecord redeemed = record with
            {
                IsRedeemed = true,
                RedeemedAtUtc = nowUtc
            };
            _entries[sandboxId.Value] = entry with { Record = redeemed };

            return ValueTask.FromResult(new BootstrapRedemptionResult(
                BootstrapRedemptionStatus.Succeeded,
                Record: redeemed));
        }
    }

    public ValueTask<BootstrapTokenRecord?> GetRecordAsync(SandboxId sandboxId, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        if (string.IsNullOrEmpty(sandboxId.Value))
            return ValueTask.FromResult<BootstrapTokenRecord?>(null);

        lock (_gate)
        {
            return ValueTask.FromResult(_entries.TryGetValue(sandboxId.Value, out StoredEntry? entry) ? entry.Record : null);
        }
    }

    private sealed record StoredEntry(BootstrapTokenRecord Record, byte[] HashBytes);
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

/// <summary>
/// Thread-safe in-memory <see cref="ISandboxStateTracker"/>.
/// </summary>
public sealed class InMemorySandboxStateTracker : ISandboxStateTracker
{
    private readonly Lock _gate = new();
    private readonly Dictionary<string, TrackedSandboxState> _states = new(StringComparer.Ordinal);

    public ValueTask<TrackedSandboxState?> GetAsync(SandboxExternalId externalId, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        if (string.IsNullOrEmpty(externalId.Value))
            return ValueTask.FromResult<TrackedSandboxState?>(null);

        lock (_gate)
        {
            return ValueTask.FromResult(_states.TryGetValue(externalId.Value, out TrackedSandboxState? state) ? state : null);
        }
    }

    public ValueTask UpsertAsync(TrackedSandboxState state, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(state);
        ct.ThrowIfCancellationRequested();

        lock (_gate)
        {
            _states[state.ExternalId.Value] = state;
        }

        return ValueTask.CompletedTask;
    }

    public ValueTask<bool> TryApplyWebhookStatusAsync(
        SandboxExternalId externalId,
        SandboxState newState,
        DateTimeOffset eventTimestampUtc,
        bool memoryNotRestored,
        string? statusReasonCode,
        string? statusReasonMessage,
        DateTimeOffset observedAtUtc,
        CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();

        lock (_gate)
        {
            if (_states.TryGetValue(externalId.Value, out TrackedSandboxState? existing))
            {
                if (existing.LastStatusTimestampUtc is { } lastTs && eventTimestampUtc <= lastTs)
                    return ValueTask.FromResult(false);

                bool lostMemory = memoryNotRestored || (existing.InMemoryProcessesLost && newState != SandboxState.Sleeping);
                bool requiresResync = memoryNotRestored || (existing.RequiresColdWakeResync && newState == SandboxState.Running);

                _states[externalId.Value] = existing with
                {
                    State = newState,
                    LastStatusTimestampUtc = eventTimestampUtc,
                    UpdatedAtUtc = observedAtUtc,
                    MemoryNotRestored = memoryNotRestored,
                    InMemoryProcessesLost = lostMemory,
                    RequiresColdWakeResync = requiresResync,
                    LastStatusReasonCode = statusReasonCode,
                    LastStatusReasonMessage = statusReasonMessage,
                    LastReadinessStage = newState is SandboxState.Sleeping or SandboxState.Stopped or SandboxState.Deleted || memoryNotRestored
                        ? GuestReadinessStage.Unknown
                        : existing.LastReadinessStage
                };
                return ValueTask.FromResult(true);
            }

            _states[externalId.Value] = new TrackedSandboxState(
                ExternalId: externalId,
                State: newState,
                UpdatedAtUtc: observedAtUtc,
                LastStatusTimestampUtc: eventTimestampUtc,
                MemoryNotRestored: memoryNotRestored,
                InMemoryProcessesLost: memoryNotRestored,
                RequiresColdWakeResync: memoryNotRestored,
                LastReadinessStage: GuestReadinessStage.Unknown,
                LastStatusReasonCode: statusReasonCode,
                LastStatusReasonMessage: statusReasonMessage);

            return ValueTask.FromResult(true);
        }
    }

    public ValueTask MarkColdWakeAsync(
        SandboxExternalId externalId,
        string? statusReasonCode,
        string? statusReasonMessage,
        DateTimeOffset observedAtUtc,
        CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();

        lock (_gate)
        {
            if (_states.TryGetValue(externalId.Value, out TrackedSandboxState? existing))
            {
                _states[externalId.Value] = existing with
                {
                    State = SandboxState.Running,
                    UpdatedAtUtc = observedAtUtc,
                    MemoryNotRestored = true,
                    InMemoryProcessesLost = true,
                    RequiresColdWakeResync = true,
                    LastReadinessStage = GuestReadinessStage.Unknown,
                    LastStatusReasonCode = statusReasonCode ?? "memory_not_restored",
                    LastStatusReasonMessage = statusReasonMessage
                };
            }
            else
            {
                _states[externalId.Value] = new TrackedSandboxState(
                    ExternalId: externalId,
                    State: SandboxState.Running,
                    UpdatedAtUtc: observedAtUtc,
                    MemoryNotRestored: true,
                    InMemoryProcessesLost: true,
                    RequiresColdWakeResync: true,
                    LastReadinessStage: GuestReadinessStage.Unknown,
                    LastStatusReasonCode: statusReasonCode ?? "memory_not_restored",
                    LastStatusReasonMessage: statusReasonMessage);
            }
        }

        return ValueTask.CompletedTask;
    }

    public ValueTask ClearColdWakeResyncPendingAsync(
        SandboxExternalId externalId,
        DateTimeOffset observedAtUtc,
        CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();

        lock (_gate)
        {
            if (_states.TryGetValue(externalId.Value, out TrackedSandboxState? existing))
            {
                _states[externalId.Value] = existing with
                {
                    RequiresColdWakeResync = false,
                    UpdatedAtUtc = observedAtUtc
                };
            }
        }

        return ValueTask.CompletedTask;
    }

    public ValueTask MarkReadinessStageAsync(
        SandboxExternalId externalId,
        GuestReadinessStage stage,
        DateTimeOffset observedAtUtc,
        CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();

        lock (_gate)
        {
            if (_states.TryGetValue(externalId.Value, out TrackedSandboxState? existing))
            {
                _states[externalId.Value] = existing with
                {
                    LastReadinessStage = stage,
                    UpdatedAtUtc = observedAtUtc
                };
            }
            else
            {
                _states[externalId.Value] = new TrackedSandboxState(
                    ExternalId: externalId,
                    State: SandboxState.Running,
                    UpdatedAtUtc: observedAtUtc,
                    LastReadinessStage: stage);
            }
        }

        return ValueTask.CompletedTask;
    }

    public ValueTask<IReadOnlyList<TrackedSandboxState>> ListAllAsync(CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        lock (_gate)
        {
            return ValueTask.FromResult<IReadOnlyList<TrackedSandboxState>>([.. _states.Values]);
        }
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
}

/// <summary>
/// Thread-safe in-memory <see cref="IAgent37InboxReceiptStore"/> deduplicating strictly by <c>webhook-id</c>.
/// </summary>
public sealed class InMemoryAgent37InboxReceiptStore : IAgent37InboxReceiptStore
{
    private readonly Lock _gate = new();
    private readonly Dictionary<string, InboxReceiptEntity> _receipts = new(StringComparer.Ordinal);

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
