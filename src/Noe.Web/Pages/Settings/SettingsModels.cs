using System.Globalization;
using System.Text;
using Noe.Contracts.Policy;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Components.Models;
using Noe.Web.Projections;

namespace Noe.Web.Pages.Settings;

public sealed record SettingsTabMeta(string Id, string Label, string Subtitle, string Icon);

public static class SettingsTabs
{
    public const string Vault = "vault";
    public const string Mcp = "mcp";
    public const string Skills = "skills";
    public const string Policy = "policy";
    public const string Members = "members";
    public const string General = "general";

    public static IReadOnlyList<SettingsTabMeta> All { get; } =
    [
        new(Vault, "Vault", "Encrypted metadata, rotation & peer capability tiers", "key"),
        new(Mcp, "MCP", "Shared server registry & 7-harness compatibility matrix", "plug"),
        new(Skills, "Skills", "Hash-locked skill manifests & privileged-shadow gates", "sparkles"),
        new(Policy, "Policy", "Trusted-base rules, protected paths & SSRF allowlist", "shield"),
        new(Members, "Members & Shares", "Teammates, digest-only invites & read-only snapshots", "users"),
        new(General, "General", "Node identity, OLED theme, model profiles & sessions", "settings")
    ];

    public static string Normalize(string? tab)
    {
        if (string.IsNullOrWhiteSpace(tab))
        {
            return Vault;
        }

        return tab.Trim().ToLowerInvariant() switch
        {
            Vault or "secrets" => Vault,
            Mcp => Mcp,
            Skills => Skills,
            Policy => Policy,
            Members or "members-shares" or "members_shares" or "shares" or "invites" or "team" => Members,
            General or "appearance" or "sessions" or "devices" => General,
            _ => Vault
        };
    }

    public static SettingsTabMeta GetMeta(string? tab)
    {
        var key = Normalize(tab);
        foreach (var item in All)
        {
            if (string.Equals(item.Id, key, StringComparison.Ordinal))
            {
                return item;
            }
        }

        return All[0];
    }
}

public static class SettingsDefaults
{
    public static IReadOnlyList<string> AllHarnesses { get; } =
    [
        "Direct API",
        "OpenCode v1",
        "OpenCode v2",
        "Codex",
        "Claude Code",
        "Antigravity",
        "Pi"
    ];

    public static IReadOnlyList<SecretScope> AllSecretScopes { get; } =
    [
        SecretScope.Global,
        SecretScope.Project,
        SecretScope.Provider,
        SecretScope.Mcp,
        SecretScope.Webhook
    ];

    public static IReadOnlyList<string> CanonicalProtectedPaths { get; } =
    [
        ".github/workflows/**",
        ".github/actions/**",
        ".github/dependabot.yml",
        "**/CODEOWNERS",
        ".noe/policy.toml",
        ".noe/events/**",
        ".noe/agents/**",
        ".noe/skills/**"
    ];

    public static IReadOnlyList<AccentSwatch> AccentPalette { get; } =
    [
        new("Violet", "--noe-accent-violet", "#7c5cff", "#000000"),
        new("Blue", "--noe-accent-blue", "#3d9cff", "#000000"),
        new("Cyan", "--noe-accent-cyan", "#22d3ee", "#000000"),
        new("Mint", "--noe-accent-mint", "#2ee59d", "#000000"),
        new("Lime", "--noe-accent-lime", "#a3e635", "#000000"),
        new("Yellow", "--noe-accent-yellow", "#ffe14d", "#000000"),
        new("Orange", "--noe-accent-orange", "#ff8a3d", "#000000"),
        new("Red", "--noe-accent-red", "#ff4f5e", "#000000"),
        new("Pink", "--noe-accent-pink", "#ff3ea5", "#000000"),
        new("Fuchsia", "--noe-accent-fuchsia", "#e879f9", "#000000")
    ];

    public static IReadOnlyList<PeerCapabilityTierCard> PeerTiers { get; } =
    [
        new(
            "TrustedAdmin",
            "Admin",
            "Anchor & owner desktops",
            "Vault key generations, GitHub App private key, Agent 37 workspace key, NetBird admin token.",
            "Vault replicates exclusively between Admin replicas.",
            "shield"),
        new(
            "Worker",
            "Worker",
            "BYO compute servers",
            "Decrypted payloads for assigned project and provider grants in memory or tmpfs.",
            "Never holds vault key, App private key, Agent 37 key, or NetBird admin.",
            "server"),
        new(
            "Sandbox",
            "Sandbox",
            "Agent 37 guests",
            "Short-lived execution grants scoped to (project, providerInstance, run), TTL ≤ 12h, revoked on sleep.",
            "1h repo-scoped GitHub token only; never holds vault rows or cross-project grants.",
            "lock")
    ];

    public static IReadOnlyList<FlashRouterProfileView> DefaultModelProfiles { get; } =
    [
        new("flash-default", "DeepSeek-V4.1-Flash-1214", "Default swarm worker", "High-throughput parallel subagent coding & triage.", true),
        new("flash-code", "DeepSeek-V4.1-Flash-1214", "Coding & tests", "Scoped repository edits, builds, and targeted verification.", false),
        new("flash-fast", "Meta Muse Ember 1.1", "Fast summaries", "Compaction, quick classifications, and lightweight checks.", false),
        new("frontier-opus-astra", "claude-opus-5-5 / gpt-6.3-astra", "Frontier escalation", "PM architecture planning and adversarial review passes.", false)
    ];

    public static IReadOnlyList<ExternalCheckView> DefaultExternalChecks { get; } =
    [
        new("dotnet-build", "GitHub Actions"),
        new("dotnet-test", "GitHub Actions"),
        new("noe-verify", "Noe Verifier")
    ];

    public static IReadOnlyList<OutboundAllowlistRow> DefaultOutboundAllowlist { get; } =
    [
        new("github-api", "https", "api.github.com", 443, "Forge checks, PRs & Merge Queue"),
        new("agent37-api", "https", "api.agent37.com", 443, "Sandbox lifecycle & snapshots"),
        new("deepseek-api", "https", "api.deepseek.com", 443, "Flash worker inference")
    ];

    public static IReadOnlyList<HandlerGrantRow> DefaultHandlerGrants { get; } =
    [
        new("default-pr-flow.ts", ["gates.run", "merge.request", "github.check", "bot.postSummary"]),
        new("check-failure-triage.ts", ["dispatch:coding", "dispatch:qa", "github.comment"]),
        new("merge-queue-restack.ts", ["merge.request", "github.label"])
    ];
}

public sealed record AccentSwatch(string Name, string TokenName, string Hex, string ContrastHex);

public sealed record PeerCapabilityTierCard(
    string Key,
    string Title,
    string Peers,
    string MayHold,
    string NeverHolds,
    string Icon);

/// <summary>
/// Metadata-only secret row. Deliberately contains no plaintext value field.
/// </summary>
public sealed record SecretRowView(
    string SecretId,
    string Name,
    SecretScope Scope,
    string? ScopeId,
    string KeyId,
    int Version,
    int FormatVersion,
    bool AdminOnly,
    string UpdatedLabel,
    string LastUsedBy);

public sealed record McpServerRowView(
    string ServerId,
    string Name,
    string Transport,
    string Scope,
    bool Enabled,
    string AuthStatus,
    string RefreshAuthorityPeer,
    int ToolCount,
    IReadOnlyDictionary<string, bool> HarnessCompatibility);

public sealed record SkillRowView(
    string SkillId,
    string Name,
    string Origin,
    string Sha256Digest,
    string Version,
    IReadOnlyList<string> Permissions,
    bool PendingOwnerApproval,
    bool ShadowsPrivilegedBuiltIn);

public sealed record ExternalCheckView(string Name, string App);

public sealed record OutboundAllowlistRow(
    string AllowlistId,
    string Scheme,
    string Host,
    int Port,
    string Purpose);

public sealed record HandlerGrantRow(string HandlerName, IReadOnlyList<string> Capabilities);

public sealed record PolicyView(
    int PolicyVersion,
    string PolicyDigest,
    string TrustedBaseSha,
    bool AutoMergeEnabled,
    bool AutoMergeFrozen,
    string MergeMethod,
    bool PreferMergeQueue,
    bool RequireStrictUpToDate,
    int MaxUpdateAttempts,
    IReadOnlyList<string> RequiredChecks,
    IReadOnlyList<ExternalCheckView> ExternalChecks,
    IReadOnlyList<string> ProtectedPaths,
    IReadOnlyList<string> Rules,
    IReadOnlyList<OutboundAllowlistRow> OutboundAllowlist,
    IReadOnlyList<HandlerGrantRow> HandlerGrants);

public sealed record WorkspaceMemberRowView(
    string UserId,
    string DisplayName,
    string Handle,
    WorkspaceRole Role,
    NoePresenceState Presence,
    string MeshPeer,
    string LastActiveLabel,
    bool IsTyping = false);

public sealed record WorkspaceInviteRowView(
    string InviteId,
    string TokenDigestPrefix,
    string TargetLabel,
    WorkspaceRole Role,
    string CreatedBy,
    string ExpiresLabel);

public sealed record ShareLinkRowView(
    string SnapshotId,
    string HmacPrefix,
    string Title,
    string TargetThread,
    string CreatedBy,
    string ExpiresLabel,
    long ViewCount,
    bool PublicRoute,
    bool Revoked);

public sealed record NodeIdentityView(
    string PeerId,
    string Name,
    NodeRole Role,
    AuthorityMode AuthorityMode,
    string MeshAddress,
    string Version,
    bool IsOnline,
    bool IsAuthority,
    string IncarnationHint);

public sealed record FlashRouterProfileView(
    string ProfileId,
    string ModelTarget,
    string Lane,
    string Description,
    bool IsDefault);

public sealed record DeviceSessionRowView(
    string SessionId,
    string DeviceLabel,
    string DeviceKind,
    string MeshPeer,
    string CreatedLabel,
    string LastSeenLabel,
    string ExpiresLabel,
    bool StepUpActive,
    string UserAgentDigest,
    bool IsCurrent = false);

public static class SettingsFormatting
{
    public static string ScopeKey(SecretScope scope) => scope switch
    {
        SecretScope.Global => "global",
        SecretScope.Project => "project",
        SecretScope.Provider => "provider",
        SecretScope.Mcp => "mcp",
        SecretScope.Webhook => "webhook",
        _ => "global"
    };

    public static string RoleKey(WorkspaceRole role) => role switch
    {
        WorkspaceRole.Owner => "owner",
        WorkspaceRole.Collaborator => "collaborator",
        WorkspaceRole.Viewer => "viewer",
        _ => "viewer"
    };

    public static string NormalizeTransport(string? transport) =>
        (transport?.Trim().ToLowerInvariant()) switch
        {
            "stdio" => "stdio",
            "sse" => "sse",
            "http" or "streamable-http" or "streamable_http" => "streamable-http",
            { Length: > 0 } other => other,
            _ => "stdio"
        };

    public static string NormalizeSkillOrigin(string? origin)
    {
        if (string.IsNullOrWhiteSpace(origin))
        {
            return "Workspace";
        }

        var lower = origin.Trim().ToLowerInvariant();
        if (lower.Contains("builtin", StringComparison.Ordinal) || lower.Contains("built-in", StringComparison.Ordinal))
        {
            return "BuiltIn";
        }

        if (lower.Contains("repo", StringComparison.Ordinal))
        {
            return "Repository";
        }

        if (lower.Contains("local", StringComparison.Ordinal))
        {
            return "LocalImport";
        }

        return "Workspace";
    }

    public static string ShortHarnessLabel(string harness) => harness switch
    {
        "Direct API" => "API",
        "OpenCode v1" => "OC1",
        "OpenCode v2" => "OC2",
        "Codex" => "CDX",
        "Claude Code" => "CC",
        "Antigravity" => "AGY",
        "Pi" => "Pi",
        _ => harness
    };

    public static string ShortDigest(string? value, int length = 12) =>
        NoeDisplayHelpers.ShortSha(value, length);

    public static string BuildDigestPrefix(string id, string prefix = "sha256:")
    {
        var digest = Sha256Digest.Compute($"invite-digest:{id}").Value;
        return $"{prefix}{digest[..12]}";
    }

    public static string EscapeSegment(string? value) =>
        Uri.EscapeDataString(string.IsNullOrWhiteSpace(value) ? string.Empty : value.Trim());

    public static string SafeDomId(string? value, string fallback = "item")
    {
        if (string.IsNullOrWhiteSpace(value))
        {
            return fallback;
        }

        var sb = new StringBuilder(value.Length);
        foreach (var ch in value)
        {
            if (char.IsAsciiLetterOrDigit(ch) || ch is '-' or '_')
            {
                sb.Append(char.ToLowerInvariant(ch));
            }
            else
            {
                sb.Append('-');
            }
        }

        return sb.Length > 0 ? sb.ToString() : fallback;
    }

    public static string FormatRelative(DateTimeOffset timestamp, DateTimeOffset? now = null)
    {
        if (timestamp == default)
        {
            return "—";
        }

        var reference = now ?? DateTimeOffset.UtcNow;
        var delta = reference - timestamp;
        if (delta.TotalSeconds < 0)
        {
            var ahead = -delta;
            if (ahead.TotalMinutes < 60)
            {
                return $"in {Math.Max(1, (int)Math.Round(ahead.TotalMinutes)).ToString(CultureInfo.InvariantCulture)}m";
            }

            if (ahead.TotalHours < 48)
            {
                return $"in {Math.Max(1, (int)Math.Round(ahead.TotalHours)).ToString(CultureInfo.InvariantCulture)}h";
            }

            return $"in {Math.Max(1, (int)Math.Round(ahead.TotalDays)).ToString(CultureInfo.InvariantCulture)}d";
        }

        if (delta.TotalMinutes < 1)
        {
            return $"{Math.Max(1, (int)delta.TotalSeconds).ToString(CultureInfo.InvariantCulture)}s ago";
        }

        if (delta.TotalHours < 1)
        {
            return $"{((int)delta.TotalMinutes).ToString(CultureInfo.InvariantCulture)}m ago";
        }

        if (delta.TotalDays < 2)
        {
            return $"{((int)delta.TotalHours).ToString(CultureInfo.InvariantCulture)}h ago";
        }

        return $"{((int)delta.TotalDays).ToString(CultureInfo.InvariantCulture)}d ago";
    }

    public static string AuthorityModeLabel(AuthorityMode mode) => mode switch
    {
        AuthorityMode.Quorum => "Mode B · 3-voter quorum",
        _ => "Mode A · anchor-authoritative"
    };

    public static string NodeRoleLabel(NodeRole role) => role switch
    {
        NodeRole.Anchor => "anchor",
        NodeRole.Desktop => "desktop",
        NodeRole.Worker => "worker",
        NodeRole.Sandbox => "sandbox",
        _ => "desktop"
    };

    public static string DeviceIcon(string? kind) => (kind?.Trim().ToLowerInvariant()) switch
    {
        "desktop" => "terminal",
        "pwa" => "bell",
        _ => "external-link"
    };

    public static IReadOnlyList<SecretRowView> FromSeededSecrets(IReadOnlyList<SeededSecretMetadata>? items)
    {
        if (items is null || items.Count == 0)
        {
            return [];
        }

        var result = new SecretRowView[items.Count];
        for (var i = 0; i < items.Count; i++)
        {
            var s = items[i];
            var isAdmin = s.Scope == SecretScope.Global;
            result[i] = new SecretRowView(
                s.SecretId.Value,
                s.Name,
                s.Scope,
                ScopeId: null,
                s.KeyId.Value,
                s.Version,
                FormatVersion: 1,
                AdminOnly: isAdmin,
                UpdatedLabel: $"Rotated {s.RotatedDaysAgo.ToString(CultureInfo.InvariantCulture)}d ago",
                LastUsedBy: s.LastUsedBy);
        }

        return result;
    }

    public static IReadOnlyList<McpServerRowView> FromSeededMcp(
        IReadOnlyList<SeededMcpServerItem>? items,
        string refreshAuthorityPeer = "anchor homelab")
    {
        if (items is null || items.Count == 0)
        {
            return [];
        }

        var result = new McpServerRowView[items.Count];
        for (var i = 0; i < items.Count; i++)
        {
            var m = items[i];
            var transport = NormalizeTransport(m.Transport);
            var authStatus = transport == "stdio" ? "Loopback bearer" : "OAuth active";
            result[i] = new McpServerRowView(
                m.ServerId.Value,
                m.Name,
                transport,
                "workspace",
                m.Enabled,
                authStatus,
                refreshAuthorityPeer,
                m.ToolCount,
                m.HarnessCompatibility);
        }

        return result;
    }

    public static IReadOnlyList<SkillRowView> FromSeededSkills(IReadOnlyList<SeededSkillItem>? items)
    {
        if (items is null || items.Count == 0)
        {
            return [];
        }

        var result = new SkillRowView[items.Count];
        for (var i = 0; i < items.Count; i++)
        {
            var sk = items[i];
            var shadows = sk.BuiltInOverride;
            result[i] = new SkillRowView(
                sk.SkillId.Value,
                sk.Name,
                NormalizeSkillOrigin(sk.Origin),
                sk.ShortDigest,
                sk.Version,
                sk.Permissions,
                PendingOwnerApproval: shadows,
                ShadowsPrivilegedBuiltIn: shadows);
        }

        return result;
    }

    public static IReadOnlyList<string> MergeProtectedPaths(IReadOnlyList<string>? configured)
    {
        var seen = new HashSet<string>(StringComparer.Ordinal);
        var list = new List<string>();

        foreach (var path in SettingsDefaults.CanonicalProtectedPaths)
        {
            if (seen.Add(path))
            {
                list.Add(path);
            }
        }

        if (configured is not null)
        {
            foreach (var path in configured)
            {
                if (!string.IsNullOrWhiteSpace(path) && seen.Add(path))
                {
                    list.Add(path);
                }
            }
        }

        return list;
    }

    public static PolicyView BuildPolicyView(
        SettingsPageProjection? settings,
        SeededWorkspaceDetail? workspaceDetail)
    {
        var protectedPaths = MergeProtectedPaths(settings?.DefaultProtectedPaths);
        var rules = workspaceDetail?.PolicyRules ?? [];
        var digest = Sha256Digest.Compute($"noe-policy-v14:{string.Join('|', protectedPaths)}").Value;

        return new PolicyView(
            PolicyVersion: 14,
            PolicyDigest: digest,
            TrustedBaseSha: "9b7a1f3e2c4d8e5f6a7b8c9d0e1f2a3b4c5d6e7f",
            AutoMergeEnabled: settings?.AutoMergeEnabled ?? true,
            AutoMergeFrozen: settings?.AutoMergeFrozen ?? false,
            MergeMethod: "squash",
            PreferMergeQueue: true,
            RequireStrictUpToDate: true,
            MaxUpdateAttempts: 3,
            RequiredChecks: ["dotnet-build", "dotnet-test", "merge-tree"],
            ExternalChecks: SettingsDefaults.DefaultExternalChecks,
            ProtectedPaths: protectedPaths,
            Rules: rules,
            OutboundAllowlist: SettingsDefaults.DefaultOutboundAllowlist,
            HandlerGrants: SettingsDefaults.DefaultHandlerGrants);
    }

    public static IReadOnlyList<WorkspaceMemberRowView> FromSeededMembers(
        IReadOnlyList<SeededWorkspaceMember>? items,
        IReadOnlyList<SeededMeshPeer>? peers)
    {
        if (items is null || items.Count == 0)
        {
            return [];
        }

        var result = new WorkspaceMemberRowView[items.Count];
        for (var i = 0; i < items.Count; i++)
        {
            var m = items[i];
            var peer = peers is { Count: > 0 } ? peers[i % peers.Count] : null;
            var meshLabel = peer is not null
                ? $"{peer.MeshAddress} · {peer.Name}"
                : "NetBird mesh pending";

            var presence = m.Presence switch
            {
                PresenceState.Online or PresenceState.Typing => NoePresenceState.Online,
                _ => NoePresenceState.Away
            };

            result[i] = new WorkspaceMemberRowView(
                m.UserId.Value,
                m.DisplayName,
                m.Handle,
                m.Role,
                presence,
                meshLabel,
                FormatRelative(m.LastActiveAt),
                IsTyping: m.Presence == PresenceState.Typing);
        }

        return result;
    }

    public static IReadOnlyList<WorkspaceInviteRowView> FromSeededInvites(IReadOnlyList<SeededWorkspaceInvite>? items)
    {
        if (items is null || items.Count == 0)
        {
            return [];
        }

        var result = new WorkspaceInviteRowView[items.Count];
        for (var i = 0; i < items.Count; i++)
        {
            var inv = items[i];
            result[i] = new WorkspaceInviteRowView(
                inv.InviteId,
                BuildDigestPrefix(inv.InviteId),
                inv.HandleOrEmail,
                inv.Role,
                inv.CreatedBy,
                FormatRelative(inv.ExpiresAt));
        }

        return result;
    }

    public static IReadOnlyList<ShareLinkRowView> FromSeededShareLinks(IReadOnlyList<SeededShareLinkMetadata>? items)
    {
        if (items is null || items.Count == 0)
        {
            return [];
        }

        var result = new ShareLinkRowView[items.Count];
        for (var i = 0; i < items.Count; i++)
        {
            var link = items[i];
            result[i] = new ShareLinkRowView(
                link.SnapshotId.Value,
                link.HmacPrefix,
                link.Title,
                link.ThreadId.Value,
                link.CreatedBy,
                link.ExpiresAt is { } exp ? FormatRelative(exp) : "14d default",
                ViewCount: 0,
                PublicRoute: false,
                Revoked: link.Revoked);
        }

        return result;
    }

    public static NodeIdentityView BuildNodeIdentity(
        SettingsPageProjection? settings,
        IReadOnlyList<SeededMeshPeer>? peers)
    {
        var anchor = peers?.FirstOrDefault(static p => p.Role == NodeRole.Anchor || p.IsAuthority);
        if (anchor is not null)
        {
            return new NodeIdentityView(
                anchor.PeerId.Value,
                anchor.Name,
                anchor.Role,
                settings?.AuthorityMode ?? anchor.AuthorityMode,
                anchor.MeshAddress,
                anchor.Version,
                anchor.IsOnline,
                anchor.IsAuthority,
                "64-bit random incarnation rotated on fresh install or backup restore");
        }

        return new NodeIdentityView(
            "peer-homelab",
            "homelab",
            NodeRole.Anchor,
            settings?.AuthorityMode ?? AuthorityMode.AnchorAuthoritative,
            "100.88.1.10",
            "0.4.2",
            IsOnline: true,
            IsAuthority: true,
            "64-bit random incarnation rotated on fresh install or backup restore");
    }

    public static IReadOnlyList<DeviceSessionRowView> BuildDefaultSessions(
        IReadOnlyList<SeededMeshPeer>? peers,
        bool stepUpActive)
    {
        var anchorPeer = peers?.FirstOrDefault(static p => p.Role == NodeRole.Anchor)?.Name ?? "homelab";
        var laptopPeer = peers?.FirstOrDefault(static p => p.Role == NodeRole.Desktop)?.Name ?? "mario-laptop";
        return
        [
            new(
                "ses-desktop-01",
                "Workstation Desktop",
                "desktop",
                laptopPeer,
                "2d ago",
                "just now",
                "in 28d",
                stepUpActive,
                Sha256Digest.Compute("ua-noe-desktop-linux").Value[..12],
                IsCurrent: true),
            new(
                "ses-browser-02",
                "Browser Session",
                "browser",
                anchorPeer,
                "5d ago",
                "14m ago",
                "in 25d",
                false,
                Sha256Digest.Compute("ua-noe-browser-firefox").Value[..12]),
            new(
                "ses-pwa-03",
                "Mobile PWA",
                "pwa",
                anchorPeer,
                "9d ago",
                "2h ago",
                "in 21d",
                false,
                Sha256Digest.Compute("ua-noe-ios-pwa").Value[..12])
        ];
    }
}
