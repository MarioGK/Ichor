using Noe.Primitives;

namespace Noe.Secrets.Service;

/// <summary>
/// Optional host hook that re-checks a user principal's workspace membership against the identity store, so a
/// stale or forged workspace claim cannot reach another workspace's secrets.
/// </summary>
public interface IWorkspaceMembershipChecker
{
    /// <summary>True when <paramref name="user"/> is an active member of <paramref name="workspace"/> holding <paramref name="role"/>.</summary>
    ValueTask<bool> IsActiveMemberAsync(UserId user, WorkspaceId workspace, WorkspaceRole role, CancellationToken ct);
}

/// <summary>
/// Optional host hook that names the workspace owning a non-global vault scope (for example a project's workspace).
/// When registered, a workspace principal may only create secrets, or secret requests, in scopes its workspace owns.
/// </summary>
public interface IVaultScopeOwnership
{
    /// <summary>The owning workspace, or null when the scope is unknown or instance-level.</summary>
    ValueTask<WorkspaceId?> GetOwningWorkspaceAsync(SecretScope scope, string? scopeId, CancellationToken ct);
}

/// <summary>Vault tuning. Defaults suit production.</summary>
public sealed class VaultServiceOptions
{
    /// <summary>How long an overwritten or deleted value stays registered for output masking. Default 24 hours.</summary>
    public TimeSpan RetiredMaskGrace { get; set; } = TimeSpan.FromHours(24);

    internal VaultServiceOptions Validate()
    {
        if (RetiredMaskGrace < TimeSpan.Zero || RetiredMaskGrace > TimeSpan.FromDays(30))
            throw new ArgumentOutOfRangeException(nameof(RetiredMaskGrace), RetiredMaskGrace, "RetiredMaskGrace must be between 0 and 30 days.");
        return this;
    }
}
