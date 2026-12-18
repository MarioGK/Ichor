using Noe.Contracts.Sandboxes;
using Noe.Primitives;

namespace Noe.Abstractions.Sandboxes;

/// <summary>
/// Provider abstraction for sandbox lifecycle management (e.g., Agent 37) (§22).
/// </summary>
public interface ISandboxProvider
{
    string Name { get; }
    SandboxProviderCapabilities Capabilities { get; }
    Task<SandboxCreateOutcome> CreateAsync(SandboxCreateRequest request, string idempotencyKey, CancellationToken ct);
    Task<SandboxInfo?> GetAsync(SandboxExternalId id, CancellationToken ct);
    Task<IReadOnlyList<SandboxInfo>> ListByMetadataAsync(IReadOnlyDictionary<string, string> metadata, CancellationToken ct);
    Task<WakeOutcome> StartAsync(SandboxExternalId id, CancellationToken ct);
    Task SleepAsync(SandboxExternalId id, CancellationToken ct);
    Task DeleteAsync(SandboxExternalId id, DeletionReceiptId receipt, CancellationToken ct);
    Task<SnapshotOutcome> SnapshotAsync(SandboxExternalId id, SnapshotMode mode, CancellationToken ct);
    Task<ExecOutcome> RunFixedRecoveryAsync(SandboxExternalId id, FixedRecoveryAction action, CancellationToken ct);
    Task<GuestReadiness> GetReadinessAsync(SandboxExternalId id, CancellationToken ct);
}
