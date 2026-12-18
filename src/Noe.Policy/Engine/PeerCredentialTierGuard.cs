using System.Collections.Immutable;

namespace Noe.Policy.Engine;

/// <summary>
/// Peer credential capability tiers (Astra B06).
/// </summary>
public enum PeerCapabilityTier
{
    TrustedAdmin,
    Worker,
    Sandbox,
}

/// <summary>
/// Credential classes governed by <see cref="PeerCredentialTierGuard"/> (Astra B06).
/// </summary>
public enum CredentialKind
{
    VaultMasterKey,
    GitHubAppPrivateKey,
    Agent37WorkspaceKey,
    NetBirdAdminKey,
    AssignedProjectProviderGrant,
    ShortLivedExecutionGrant,
}

/// <summary>
/// Mandatory execution grant scope for <see cref="PeerCapabilityTier.Sandbox"/> peers.
/// </summary>
public sealed record ExecutionGrantScope(
    string ProjectId,
    string ProviderInstanceId,
    string RunId)
{
    public bool IsComplete =>
        !string.IsNullOrWhiteSpace(ProjectId) &&
        !string.IsNullOrWhiteSpace(ProviderInstanceId) &&
        !string.IsNullOrWhiteSpace(RunId);
}

public sealed record CredentialAccessRequest(
    PeerCapabilityTier Tier,
    CredentialKind Credential,
    ExecutionGrantScope? Scope = null,
    TimeSpan? RequestedTtl = null);

public sealed record CredentialAccessDecision(
    bool IsAllowed,
    string Reason);

/// <summary>
/// Enforces the 3-tier peer credential boundary (Astra B06).
/// Admin-only credentials are explicitly denied to <see cref="PeerCapabilityTier.Worker"/> and
/// <see cref="PeerCapabilityTier.Sandbox"/>.
/// </summary>
public static class PeerCredentialTierGuard
{
    public static readonly TimeSpan MaxSandboxGrantTtl = TimeSpan.FromHours(12);

    public static readonly ImmutableHashSet<CredentialKind> AdminOnlyCredentials =
    [
        CredentialKind.VaultMasterKey,
        CredentialKind.GitHubAppPrivateKey,
        CredentialKind.Agent37WorkspaceKey,
        CredentialKind.NetBirdAdminKey,
    ];

    public static CredentialAccessDecision Evaluate(CredentialAccessRequest request)
    {
        ArgumentNullException.ThrowIfNull(request);

        return request.Tier switch
        {
            PeerCapabilityTier.TrustedAdmin =>
                new CredentialAccessDecision(
                    true,
                    $"TrustedAdmin peer is permitted to hold '{request.Credential}'."),

            PeerCapabilityTier.Worker => EvaluateWorker(request.Credential),

            PeerCapabilityTier.Sandbox => EvaluateSandbox(request),

            _ => new CredentialAccessDecision(
                false,
                $"Unknown peer capability tier '{request.Tier}'."),
        };
    }

    public static CredentialAccessDecision Evaluate(
        PeerCapabilityTier tier,
        CredentialKind credential,
        string? projectId = null,
        string? providerInstanceId = null,
        string? runId = null,
        TimeSpan? requestedTtl = null)
    {
        ExecutionGrantScope? scope =
            projectId is not null || providerInstanceId is not null || runId is not null
                ? new ExecutionGrantScope(projectId ?? string.Empty, providerInstanceId ?? string.Empty, runId ?? string.Empty)
                : null;

        return Evaluate(new CredentialAccessRequest(tier, credential, scope, requestedTtl));
    }

    private static CredentialAccessDecision EvaluateWorker(CredentialKind credential)
    {
        if (AdminOnlyCredentials.Contains(credential))
        {
            return new CredentialAccessDecision(
                false,
                $"Worker peers are explicitly denied admin credential '{credential}'.");
        }

        if (credential is CredentialKind.AssignedProjectProviderGrant or CredentialKind.ShortLivedExecutionGrant)
        {
            return new CredentialAccessDecision(
                true,
                $"Worker peer is permitted to hold '{credential}'.");
        }

        return new CredentialAccessDecision(
            false,
            $"Worker peers are not permitted to hold '{credential}'.");
    }

    private static CredentialAccessDecision EvaluateSandbox(CredentialAccessRequest request)
    {
        if (AdminOnlyCredentials.Contains(request.Credential))
        {
            return new CredentialAccessDecision(
                false,
                $"Sandbox peers are explicitly denied admin credential '{request.Credential}'.");
        }

        if (request.Credential != CredentialKind.ShortLivedExecutionGrant)
        {
            return new CredentialAccessDecision(
                false,
                $"Sandbox peers may only receive '{CredentialKind.ShortLivedExecutionGrant}', not '{request.Credential}'.");
        }

        if (request.Scope is null || !request.Scope.IsComplete)
        {
            return new CredentialAccessDecision(
                false,
                "Sandbox ShortLivedExecutionGrant requires non-empty (projectId, providerInstanceId, runId) scope.");
        }

        if (request.RequestedTtl is { } ttl && (ttl <= TimeSpan.Zero || ttl > MaxSandboxGrantTtl))
        {
            return new CredentialAccessDecision(
                false,
                $"Sandbox ShortLivedExecutionGrant TTL must be positive and at most {MaxSandboxGrantTtl.TotalHours}h (requested {ttl}).");
        }

        return new CredentialAccessDecision(
            true,
            $"Sandbox ShortLivedExecutionGrant permitted for ({request.Scope.ProjectId}, {request.Scope.ProviderInstanceId}, {request.Scope.RunId}).");
    }
}
