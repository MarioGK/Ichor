using System.Collections.Frozen;
using Noe.Contracts.Policy;
using Noe.Policy.Engine;
using Noe.Primitives;

namespace Noe.Policy.Service;

/// <summary>
/// Stateless principal authorization matrix for users, peers, specialists, and system principals.
/// </summary>
internal static class PrincipalAuthorizationEvaluator
{
    /// <summary>
    /// Matched case-insensitively against both the full capability key and its base name (the part before any
    /// <c>:qualifier</c>), so <c>Secret.Reveal</c> or <c>secret.reveal:db_password</c> still require step-up. Use
    /// <see cref="IsStepUpCapability"/> rather than reading this set directly (R-REAUDITLAST H1).
    /// </summary>
    private static readonly FrozenSet<string> StepUpCapabilities = new[]
    {
        "authority.recover",
        "authority.transfer",
        "secret.rotate",
        "secret.reveal",
        "peer.revoke",
        "peer.retire",
        "policy.unfreeze",
        "policy.edit",
        "ledger.resolve",
        "member.role.set",
    }.ToFrozenSet(StringComparer.OrdinalIgnoreCase);

    /// <summary>Instance-wide capability prefixes: the authority term and the peer fleet (R-RET15A M3).</summary>
    private static readonly string[] InstanceLevelPrefixes = ["authority.", "peer."];

    /// <summary>Instance-wide capabilities, matched like <see cref="StepUpCapabilities"/> (R-RET15A M3).</summary>
    private static readonly FrozenSet<string> InstanceLevelExact = new[]
    {
        "secret.rotate",
    }.ToFrozenSet(StringComparer.OrdinalIgnoreCase);

    private static readonly string[] CollaboratorDeniedPrefixes =
    [
        "authority.",
        "peer.",
        "member.",
        "credential.",
        "vault.",
        "policy.",
        "invite.",
    ];

    private static readonly FrozenSet<string> CollaboratorAllowedExact = new[]
    {
        "secret.write",
        "needs_you.claim",
        "needs_you.answer",
        "needs_you.release",
        "drive.propose",
        "merge.request",
        "gates.run",
    }.ToFrozenSet(StringComparer.Ordinal);

    private static readonly string[] CollaboratorAllowedPrefixes =
    [
        "project.",
        "workspace.",
        "thread.",
        "run.",
        "chat.",
        "aside.",
        "notes.",
        "drive.read",
        "dispatch:",
        "bot.",
        "github.comment",
        "github.label",
        "github.check",
    ];

    private static readonly string[] ViewerDeniedPrefixes =
    [
        "secret.",
        "vault.",
        "credential.",
        "authority.",
        "peer.",
        "policy.",
        "member.",
        "invite.",
        "merge.",
    ];

    private static readonly FrozenSet<string> WorkerAllowedCapabilities = new[]
    {
        "run.execute",
        "thread.execute",
        "journal.append",
        "evidence.submit",
        "gates.run",
        "credential.assigned_provider",
        "credential.execution_grant",
        "provider.grant",
    }.ToFrozenSet(StringComparer.Ordinal);

    private static readonly FrozenSet<string> SandboxAllowedCapabilities = new[]
    {
        "run.execute",
        "journal.append",
        "evidence.submit",
        "gates.run",
        "credential.execution_grant",
    }.ToFrozenSet(StringComparer.Ordinal);

    private static readonly FrozenSet<string> SpecialistAllowedCapabilities = new[]
    {
        "run.execute",
        "gates.run",
        "journal.append",
        "evidence.submit",
        "notes.read",
        "drive.read",
        "drive.propose",
        "bot.askUser",
        "bot.postSummary",
        "merge.request",
    }.ToFrozenSet(StringComparer.Ordinal);

    private static readonly FrozenDictionary<string, CredentialKind> AdminCredentialKinds =
        new Dictionary<string, CredentialKind>(StringComparer.OrdinalIgnoreCase)
        {
            ["credential.vault"] = CredentialKind.VaultMasterKey,
            ["credential.vault_key"] = CredentialKind.VaultMasterKey,
            ["vault.key"] = CredentialKind.VaultMasterKey,
            ["secret.vault_key"] = CredentialKind.VaultMasterKey,
            ["credential.github_app"] = CredentialKind.GitHubAppPrivateKey,
            ["credential.github_app_key"] = CredentialKind.GitHubAppPrivateKey,
            ["github.app_key"] = CredentialKind.GitHubAppPrivateKey,
            ["credential.agent37"] = CredentialKind.Agent37WorkspaceKey,
            ["credential.agent37_key"] = CredentialKind.Agent37WorkspaceKey,
            ["agent37.workspace_key"] = CredentialKind.Agent37WorkspaceKey,
            ["credential.netbird_admin"] = CredentialKind.NetBirdAdminKey,
            ["credential.netbird_admin_key"] = CredentialKind.NetBirdAdminKey,
            ["netbird.admin_key"] = CredentialKind.NetBirdAdminKey,
            ["credential.assigned_provider"] = CredentialKind.AssignedProjectProviderGrant,
            ["provider.grant"] = CredentialKind.AssignedProjectProviderGrant,
        }.ToFrozenDictionary(StringComparer.OrdinalIgnoreCase);

    public static Decision AuthorizeUser(
        Principal principal,
        string capKey,
        ResourceRef resource,
        TimeProvider timeProvider,
        TimeSpan stepUpWindow)
    {
        if (principal.WorkspaceRole is not { } role)
        {
            return new Decision(false, "User principal is missing WorkspaceRole.");
        }

        // A workspace role means nothing without its workspace: a role carried by a principal resolved for no
        // workspace grants nothing, even on resources that name none (R-RET15A M3).
        if (!principal.IsInstanceAdmin && (principal.WorkspaceId is not { } principalWorkspace || principalWorkspace == default))
        {
            return new Decision(false, $"User principal has WorkspaceRole '{role}' but no workspace, so it cannot exercise '{capKey}'.");
        }

        // A workspace role means nothing outside its workspace. Only an instance administrator crosses workspaces.
        if (resource.WorkspaceId is { } resourceWorkspace && !principal.IsInWorkspace(resourceWorkspace))
        {
            return new Decision(false, $"User principal is not scoped to workspace '{resourceWorkspace.Value}' for '{capKey}'.");
        }

        // Instance-level operations on a resource that belongs to no workspace (the authority term, the peer fleet,
        // vault key rotation, instance credentials) are not any workspace owner's to perform (R-RET15A M3).
        if (resource.WorkspaceId is null && !principal.IsInstanceAdmin && IsInstanceLevelCapability(capKey))
        {
            return new Decision(false, $"Only an instance administrator may exercise instance-level '{capKey}'.");
        }

        if (IsStepUpCapability(capKey))
        {
            if (role != WorkspaceRole.Owner)
            {
                return new Decision(false, $"Only workspace owners may perform '{capKey}'.");
            }

            if (!IsStepUpValid(principal.StepUpVerifiedAt, timeProvider, stepUpWindow))
            {
                return new Decision(
                    Allowed: false,
                    Reason: $"Step-up authentication within {stepUpWindow.TotalMinutes:0} minutes is required for '{capKey}'.",
                    RequiresStepUp: true);
            }

            return new Decision(true, $"Owner step-up verified for '{capKey}'.");
        }

        return role switch
        {
            WorkspaceRole.Owner => new Decision(true, $"Owner permitted for '{capKey}'."),
            WorkspaceRole.Collaborator => AuthorizeCollaborator(capKey),
            WorkspaceRole.Viewer => AuthorizeViewer(capKey),
            _ => new Decision(false, $"Unknown workspace role '{role}'."),
        };
    }

    public static Decision AuthorizePeer(
        Principal principal,
        string capKey,
        TimeProvider timeProvider,
        TimeSpan stepUpWindow)
    {
        if (principal.PeerTrustLevel is not { } trustLevel)
        {
            return new Decision(false, "Peer principal is missing PeerTrustLevel.");
        }

        var tier = MapPeerTier(trustLevel);

        if (TryMapAdminCredentialKind(capKey, out var credentialKind))
        {
            var guard = PeerCredentialTierGuard.Evaluate(tier, credentialKind);
            return new Decision(guard.IsAllowed, guard.Reason);
        }

        if (IsStepUpCapability(capKey))
        {
            if (trustLevel != PeerTrustLevel.TrustedAdmin)
            {
                return new Decision(false, $"Peer tier '{trustLevel}' cannot exercise privileged capability '{capKey}'.");
            }

            if (!IsStepUpValid(principal.StepUpVerifiedAt, timeProvider, stepUpWindow))
            {
                return new Decision(
                    Allowed: false,
                    Reason: $"Step-up authentication required for '{capKey}'.",
                    RequiresStepUp: true);
            }

            return new Decision(true, $"TrustedAdmin peer permitted for '{capKey}'.");
        }

        return trustLevel switch
        {
            PeerTrustLevel.TrustedAdmin => new Decision(true, $"TrustedAdmin peer permitted for '{capKey}'."),
            PeerTrustLevel.Worker => WorkerAllowedCapabilities.Contains(capKey)
                ? new Decision(true, $"Worker peer permitted for '{capKey}'.")
                : new Decision(false, $"Worker peer is not permitted to exercise '{capKey}'."),
            PeerTrustLevel.Sandbox => principal.RunId is not null && SandboxAllowedCapabilities.Contains(capKey)
                ? new Decision(true, $"Sandbox peer permitted for scoped capability '{capKey}'.")
                : new Decision(false, $"Sandbox peer is not permitted to exercise '{capKey}'."),
            _ => new Decision(false, $"Unknown peer trust level '{trustLevel}'."),
        };
    }

    public static Decision AuthorizeSystem(string capKey)
    {
        if (IsStepUpCapability(capKey))
        {
            return new Decision(
                Allowed: false,
                Reason: $"Privileged capability '{capKey}' requires an owner with step-up authentication.",
                RequiresStepUp: true);
        }

        return new Decision(true, $"System principal permitted for '{capKey}'.");
    }

    public static Decision AuthorizeSpecialist(Principal principal, string capKey)
    {
        if (principal.RunId is null)
        {
            return new Decision(false, "Specialist principal requires a RunId.");
        }

        if (IsStepUpCapability(capKey) || TryMapAdminCredentialKind(capKey, out _))
        {
            return new Decision(false, $"Specialist cannot exercise privileged capability '{capKey}'.");
        }

        return SpecialistAllowedCapabilities.Contains(capKey)
            ? new Decision(true, $"Specialist permitted for '{capKey}'.")
            : new Decision(false, $"Specialist is not permitted to exercise '{capKey}'.");
    }

    public static PeerCapabilityTier MapPeerTier(PeerTrustLevel level) => level switch
    {
        PeerTrustLevel.TrustedAdmin => PeerCapabilityTier.TrustedAdmin,
        PeerTrustLevel.Worker => PeerCapabilityTier.Worker,
        PeerTrustLevel.Sandbox => PeerCapabilityTier.Sandbox,
        _ => throw new UnauthorizedAccessException($"Unknown peer trust level '{level}'."),
    };

    public static bool TryMapAdminCredentialKind(string capKey, out CredentialKind kind) =>
        // Qualified or re-cased spellings map like the bare name (R-REAUDITLAST H1).
        AdminCredentialKinds.GetAlternateLookup<ReadOnlySpan<char>>()
            .TryGetValue(CapabilityBaseName(capKey.AsSpan()), out kind);

    public static CredentialKind MapToGrantCredentialKind(string capKey) =>
        TryMapAdminCredentialKind(capKey, out var mapped)
            ? mapped
            : CredentialKind.ShortLivedExecutionGrant;

    /// <summary>
    /// Capabilities that act on the whole instance rather than one workspace: everything under
    /// <see cref="InstanceLevelPrefixes"/>, the exact keys in <see cref="InstanceLevelExact"/>, and the instance
    /// admin credentials (vault master key, GitHub App key, Agent37 and NetBird admin keys).
    /// </summary>
    private static bool IsInstanceLevelCapability(string capKey)
    {
        var lookup = InstanceLevelExact.GetAlternateLookup<ReadOnlySpan<char>>();
        var trimmed = capKey.AsSpan().Trim();
        if (lookup.Contains(trimmed) || lookup.Contains(CapabilityBaseName(trimmed)))
        {
            return true;
        }

        if (StartsWithAny(InstanceLevelPrefixes, trimmed, StringComparison.OrdinalIgnoreCase))
        {
            return true;
        }

        return TryMapAdminCredentialKind(capKey, out var kind) && kind != CredentialKind.AssignedProjectProviderGrant;
    }

    /// <summary>
    /// The capability name without its <c>:qualifier</c> and surrounding whitespace. Deny-side checks (step-up,
    /// instance-level, admin credentials, role deny prefixes) match it case-insensitively so qualifying or re-casing a
    /// privileged capability cannot slip past them; allow-side lists keep exact matching and so fail closed.
    /// </summary>
    private static ReadOnlySpan<char> CapabilityBaseName(ReadOnlySpan<char> capKey)
    {
        var separator = capKey.IndexOf(':');
        return (separator < 0 ? capKey : capKey[..separator]).Trim();
    }

    private static bool IsStepUpCapability(string capKey)
    {
        var lookup = StepUpCapabilities.GetAlternateLookup<ReadOnlySpan<char>>();
        var trimmed = capKey.AsSpan().Trim();
        return lookup.Contains(trimmed) || lookup.Contains(CapabilityBaseName(trimmed));
    }

    private static bool StartsWithAny(
        ReadOnlySpan<string> prefixes,
        ReadOnlySpan<char> value,
        StringComparison comparison)
    {
        foreach (var prefix in prefixes)
        {
            if (value.StartsWith(prefix.AsSpan(), comparison))
            {
                return true;
            }
        }

        return false;
    }

    private static Decision AuthorizeCollaborator(string capKey)
    {
        if (StartsWithAny(CollaboratorDeniedPrefixes, capKey.AsSpan().TrimStart(), StringComparison.OrdinalIgnoreCase))
        {
            return new Decision(false, $"Collaborators cannot exercise '{capKey}'.");
        }

        if (CollaboratorAllowedExact.Contains(capKey) ||
            StartsWithAny(CollaboratorAllowedPrefixes, capKey.AsSpan(), StringComparison.Ordinal))
        {
            return new Decision(true, $"Collaborator permitted for '{capKey}'.");
        }

        return new Decision(false, $"Capability '{capKey}' is not granted to collaborators.");
    }

    private static Decision AuthorizeViewer(string capKey)
    {
        if (StartsWithAny(ViewerDeniedPrefixes, capKey.AsSpan().TrimStart(), StringComparison.OrdinalIgnoreCase))
        {
            return new Decision(false, $"Viewers cannot exercise '{capKey}'.");
        }

        var isReadOnly = capKey.EndsWith(".read", StringComparison.Ordinal)
            || capKey.EndsWith(".list", StringComparison.Ordinal)
            || capKey.EndsWith(".view", StringComparison.Ordinal)
            || capKey.EndsWith(".get", StringComparison.Ordinal);

        return isReadOnly
            ? new Decision(true, $"Viewer read-only access permitted for '{capKey}'.")
            : new Decision(false, $"Viewers have read-only access and cannot exercise '{capKey}'.");
    }

    private static bool IsStepUpValid(
        DateTimeOffset? stepUpVerifiedAt,
        TimeProvider timeProvider,
        TimeSpan stepUpWindow)
    {
        if (stepUpVerifiedAt is not { } verifiedAt)
        {
            return false;
        }

        var now = timeProvider.GetUtcNow();
        var age = now - verifiedAt;
        return age >= TimeSpan.FromMinutes(-1) && age <= stepUpWindow;
    }
}
