using System.Globalization;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Components.Models;
using Noe.Web.Projections;

namespace Noe.Web.Pages.Sandboxes;

public sealed record MeshPeerDisplayModel(
    string PeerId,
    string Name,
    NodeRole Role,
    PeerTrustLevel TrustTier,
    bool IsOnline,
    string Ipv4Address,
    string Ipv6Address,
    string IdentityLabel,
    string DeploymentMode,
    string SyncAgeLabel,
    bool IsAuthority,
    string Version,
    bool CanRevoke,
    string? RevokeBlockedReason = null);

public sealed record GoldenImageSnapshotModel(
    string Name,
    SandboxPoolType Pool,
    string RuntimeLabel,
    string SnapshotMode,
    decimal SizeGb,
    decimal WarnThresholdGb,
    decimal HardLimitGb,
    string StampShort,
    string BaseTag,
    bool CredentialFreeVerified,
    bool IsFresh,
    DateTimeOffset BuiltAt,
    string RebuildActionUrl);

public sealed record BackupDrillEntryModel(
    string GenerationId,
    string Kind,
    DateTimeOffset Timestamp,
    string DigestSummary,
    string SizeLabel,
    string Status,
    NoeBadgeVariant StatusVariant,
    string Notes);

public sealed record HarnessParityEntryModel(
    string HarnessName,
    string ContractLabel,
    string FixtureId,
    string PinnedVersion,
    bool Passing);

public static class SandboxesDisplayDefaults
{
    public const decimal DefaultDiskAndSnapshotRatePerGbMonth = 0.08m;
    public const decimal DefaultSoftCapPercent = 80m;
    public const decimal DefaultSnapshotWarnGb = 12.0m;
    public const decimal DefaultSnapshotHardLimitGb = 15.0m;
    public const int DefaultRestoreDrillThresholdDays = 14;

    public static string NormalizeTab(string? tab) =>
        tab?.Trim().ToLowerInvariant() switch
        {
            "mesh" or "peers" or "mesh-peers" => "mesh",
            "recoverability" or "recovery" or "safety" => "recoverability",
            "snapshots" or "images" or "golden-images" => "snapshots",
            "all" or "overview" => "all",
            _ => "sandboxes"
        };

    public static string FormatRatePerGbMonth(decimal rate) =>
        $"${rate.ToString("0.00", CultureInfo.InvariantCulture)}/GB-mo";

    public static string FormatUsdExact(decimal amount)
    {
        var abs = Math.Abs(amount);
        var sign = amount < 0 ? "-" : string.Empty;
        return $"{sign}${abs.ToString("0.00", CultureInfo.InvariantCulture)}";
    }

    public static string FormatAuthorityLabel(AuthorityMode mode, string anchorName, bool healthy)
    {
        var modeLabel = mode == AuthorityMode.AnchorAuthoritative ? "Mode A" : "Mode B";
        var healthLabel = healthy ? "Healthy" : "Unreachable";
        return $"{modeLabel} · Anchor: {anchorName} · {healthLabel}";
    }

    public static string FormatPoolBadgeText(SandboxSummaryProjection sandbox) => sandbox.Pool switch
    {
        SandboxPoolType.Vm => $"vm · KVM {sandbox.Vcpus}×{sandbox.MemoryGb} {sandbox.DiskGb} GB",
        SandboxPoolType.Performance => $"perf · {sandbox.Vcpus}×{sandbox.MemoryGb} {sandbox.DiskGb} GB",
        _ => $"default · gVisor {sandbox.Vcpus}×{sandbox.MemoryGb} {sandbox.DiskGb} GB"
    };

    public static NoeBadgeVariant PoolBadgeVariant(SandboxPoolType pool) => pool switch
    {
        SandboxPoolType.Vm => NoeBadgeVariant.Coding,
        SandboxPoolType.Performance => NoeBadgeVariant.Swarm,
        _ => NoeBadgeVariant.Outline
    };

    public static NoeBadgeVariant TrustGroupBadgeVariant(string trustGroup) =>
        trustGroup.Trim().ToLowerInvariant() switch
        {
            "sensitive" => NoeBadgeVariant.NeedsYou,
            "public" => NoeBadgeVariant.Waiting,
            _ => NoeBadgeVariant.Outline
        };

    public static NoeBotStatus ToBotStatus(SandboxState state) => state switch
    {
        SandboxState.Running or SandboxState.Starting or SandboxState.Waking or SandboxState.Provisioning => NoeBotStatus.Working,
        SandboxState.Draining or SandboxState.Stopping or SandboxState.Restarting or SandboxState.Updating or SandboxState.Deleting => NoeBotStatus.Waiting,
        SandboxState.Failed => NoeBotStatus.Failed,
        _ => NoeBotStatus.Idle
    };

    public static string SandboxStateLabel(SandboxState state) => state switch
    {
        SandboxState.Running => "running",
        SandboxState.Sleeping => "sleeping",
        SandboxState.Draining => "evacuating",
        SandboxState.Waking => "waking",
        SandboxState.Starting => "starting",
        SandboxState.Stopping => "stopping",
        SandboxState.Stopped => "stopped",
        SandboxState.Provisioning => "provisioning",
        SandboxState.Restarting => "restarting",
        SandboxState.Updating => "updating",
        SandboxState.Deleting => "deleting",
        SandboxState.Deleted => "deleted",
        SandboxState.Failed => "failed",
        _ => "unknown"
    };

    public static int ReadinessStepCount(GuestReadinessStage stage) => stage switch
    {
        GuestReadinessStage.ProcessAlive => 1,
        GuestReadinessStage.Authenticated => 2,
        GuestReadinessStage.StateSynchronized => 3,
        GuestReadinessStage.ExecutionReady => 4,
        _ => 0
    };

    public static string ReadinessStageLabel(GuestReadinessStage stage) => stage switch
    {
        GuestReadinessStage.ProcessAlive => "ProcessAlive",
        GuestReadinessStage.Authenticated => "Authenticated",
        GuestReadinessStage.StateSynchronized => "StateSync",
        GuestReadinessStage.ExecutionReady => "Ready",
        _ => "Unknown"
    };

    public static string? GetDeleteBlockedReason(SandboxSummaryProjection sandbox)
    {
        if (sandbox.HasEvacuationBlock)
        {
            return sandbox.ActiveThreadCount > 0
                ? $"Blocked: {sandbox.ActiveThreadCount} active thread{(sandbox.ActiveThreadCount == 1 ? string.Empty : "s")} hold worktree leases and no verified evacuation receipt exists."
                : "Blocked: missing verified evacuation receipt for this sandbox generation.";
        }

        if (sandbox.ActiveThreadCount > 0)
        {
            return $"Blocked: {sandbox.ActiveThreadCount} active thread{(sandbox.ActiveThreadCount == 1 ? string.Empty : "s")} still hosted; evacuate before deletion.";
        }

        return null;
    }

    public static string FormatIdleOrHoldSummary(SandboxSummaryProjection sandbox)
    {
        if (sandbox.State == SandboxState.Sleeping)
        {
            return sandbox.SleepScheduledAt is not null
                ? "Auto-sleep safety net · auto_wake off"
                : "Sleeping · disk billed only";
        }

        if (sandbox.State == SandboxState.Draining)
        {
            return "Draining · flushing generation acks";
        }

        if (sandbox.ActiveThreadCount > 0)
        {
            return $"{sandbox.ActiveThreadCount} active hold{(sandbox.ActiveThreadCount == 1 ? string.Empty : "s")} (sleep deferred)";
        }

        return "Idle · sleep timer armed (12 min)";
    }

    public static string FormatRelativeAge(DateTimeOffset timestamp, DateTimeOffset now)
    {
        if (timestamp == default)
        {
            return "—";
        }

        var delta = now - timestamp;
        if (delta < TimeSpan.Zero)
        {
            delta = TimeSpan.Zero;
        }

        if (delta.TotalSeconds < 60)
        {
            return $"{Math.Max(1, (int)delta.TotalSeconds).ToString(CultureInfo.InvariantCulture)}s ago";
        }

        if (delta.TotalMinutes < 60)
        {
            return $"{((int)delta.TotalMinutes).ToString(CultureInfo.InvariantCulture)}m ago";
        }

        if (delta.TotalHours < 24)
        {
            return $"{((int)delta.TotalHours).ToString(CultureInfo.InvariantCulture)}h ago";
        }

        return $"{((int)delta.TotalDays).ToString(CultureInfo.InvariantCulture)}d ago";
    }

    public static IReadOnlyList<MeshPeerDisplayModel> BuildMeshPeers(
        IReadOnlyList<SeededMeshPeer>? seededPeers,
        IReadOnlyList<SandboxSummaryProjection> sandboxes)
    {
        var list = new List<MeshPeerDisplayModel>();

        if (seededPeers is { Count: > 0 })
        {
            for (var i = 0; i < seededPeers.Count; i++)
            {
                var p = seededPeers[i];
                var trustTier = p.Role switch
                {
                    NodeRole.Anchor or NodeRole.Desktop => PeerTrustLevel.TrustedAdmin,
                    NodeRole.Worker => PeerTrustLevel.Worker,
                    _ => PeerTrustLevel.Sandbox
                };
                var deployMode = p.Role switch
                {
                    NodeRole.Anchor => "cloud-byop",
                    NodeRole.Desktop => "direct",
                    _ => "self-hosted"
                };
                var lastOctet = p.MeshAddress.Split('.').LastOrDefault() ?? (10 + i).ToString(CultureInfo.InvariantCulture);
                list.Add(new MeshPeerDisplayModel(
                    PeerId: p.PeerId.Value,
                    Name: p.Name,
                    Role: p.Role,
                    TrustTier: trustTier,
                    IsOnline: p.IsOnline,
                    Ipv4Address: p.MeshAddress,
                    Ipv6Address: $"fd7a:115c:a1e0::{lastOctet}",
                    IdentityLabel: $"nb-{p.Name}",
                    DeploymentMode: deployMode,
                    SyncAgeLabel: p.SyncAgeLabel,
                    IsAuthority: p.IsAuthority,
                    Version: p.Version,
                    CanRevoke: !p.IsAuthority,
                    RevokeBlockedReason: p.IsAuthority ? "Authority anchor cannot be revoked directly; transfer authority first." : null));
            }
        }

        for (var i = 0; i < sandboxes.Count; i++)
        {
            var s = sandboxes[i];
            if (list.Any(existing => string.Equals(existing.Name, s.Name, StringComparison.OrdinalIgnoreCase)))
            {
                continue;
            }

            var isOnline = s.State is SandboxState.Running or SandboxState.Starting or SandboxState.Waking or SandboxState.Draining;
            var octet = 101 + i;
            var modeLabel = s.Pool == SandboxPoolType.Vm ? "wireguard-kernel" : "netstack-userspace";
            var canRevoke = GetDeleteBlockedReason(s) is null;
            list.Add(new MeshPeerDisplayModel(
                PeerId: $"peer-{s.SandboxId.Value}",
                Name: s.Name,
                Role: NodeRole.Sandbox,
                TrustTier: PeerTrustLevel.Sandbox,
                IsOnline: isOnline,
                Ipv4Address: $"100.88.2.{octet}",
                Ipv6Address: $"fd7a:115c:a1e0::2:{octet}",
                IdentityLabel: $"nb-{s.Name} (single id)",
                DeploymentMode: modeLabel,
                SyncAgeLabel: s.State == SandboxState.Sleeping ? "sleeping" : "12s ago",
                IsAuthority: false,
                Version: "0.4.2",
                CanRevoke: canRevoke,
                RevokeBlockedReason: canRevoke ? null : "Active threads hosted on sandbox peer; evacuate before revoking identity."));
        }

        return list;
    }

    public static IReadOnlyList<GoldenImageSnapshotModel> DefaultGoldenSnapshots(DateTimeOffset referenceTime) =>
    [
        new(
            Name: "sandbox-default",
            Pool: SandboxPoolType.Default,
            RuntimeLabel: "gVisor · linux/amd64",
            SnapshotMode: "filesystem",
            SizeGb: 3.90m,
            WarnThresholdGb: DefaultSnapshotWarnGb,
            HardLimitGb: DefaultSnapshotHardLimitGb,
            StampShort: "sha256:9f41c8a2d1b0",
            BaseTag: "base-2026-12-15",
            CredentialFreeVerified: true,
            IsFresh: true,
            BuiltAt: referenceTime.AddDays(-3),
            RebuildActionUrl: "/cmd/snapshots/sandbox-default/rebuild"),
        new(
            Name: "sandbox-vm",
            Pool: SandboxPoolType.Vm,
            RuntimeLabel: "KVM · linux/amd64",
            SnapshotMode: "filesystem",
            SizeGb: 4.63m,
            WarnThresholdGb: DefaultSnapshotWarnGb,
            HardLimitGb: DefaultSnapshotHardLimitGb,
            StampShort: "sha256:4b72e6f18c33",
            BaseTag: "base-2026-12-15",
            CredentialFreeVerified: true,
            IsFresh: true,
            BuiltAt: referenceTime.AddDays(-3),
            RebuildActionUrl: "/cmd/snapshots/sandbox-vm/rebuild")
    ];

    public static IReadOnlyList<BackupDrillEntryModel> DefaultBackupsAndDrills(DateTimeOffset referenceTime) =>
    [
        new(
            GenerationId: "bkp-2026-12-15-g42",
            Kind: "Restore Drill",
            Timestamp: referenceTime.AddDays(-3),
            DigestSummary: "42/42 SHA-256 verified",
            SizeLabel: "1.84 GB",
            Status: "Passed",
            StatusVariant: NoeBadgeVariant.Verified,
            Notes: "Empty-node quarantine boot · peer incarnation rotated · 0 drift"),
        new(
            GenerationId: "bkp-2026-12-15-g42",
            Kind: "Backup",
            Timestamp: referenceTime.AddDays(-3).AddMinutes(-18),
            DigestSummary: "42/42 digests written",
            SizeLabel: "1.84 GB",
            Status: "Verified",
            StatusVariant: NoeBadgeVariant.Verified,
            Notes: "noe.db + journals + CAS + refs/noe/* + wrapped vault keys"),
        new(
            GenerationId: "bkp-2026-12-08-g41",
            Kind: "Backup",
            Timestamp: referenceTime.AddDays(-10),
            DigestSummary: "39/39 digests written",
            SizeLabel: "1.61 GB",
            Status: "Verified",
            StatusVariant: NoeBadgeVariant.Verified,
            Notes: "Weekly anchor snapshot on homelab"),
        new(
            GenerationId: "bkp-2026-12-01-g40",
            Kind: "Restore Drill",
            Timestamp: referenceTime.AddDays(-17),
            DigestSummary: "36/36 SHA-256 verified",
            SizeLabel: "1.42 GB",
            Status: "Passed",
            StatusVariant: NoeBadgeVariant.Verified,
            Notes: "Evacuated-sandbox restore into empty destination")
    ];

    public static IReadOnlyList<HarnessParityEntryModel> DefaultHarnessParity() =>
    [
        new("Direct API", "OpenAI/Anthropic/DeepSeek/Google", "T01", "pinned", true),
        new("OpenCode v1", "Fork + summary compaction", "T02", "v1.x", true),
        new("OpenCode v2", "Native compaction consumption", "T02", "v2.x", true),
        new("Codex app-server", "App-server JSON-RPC", "T03", "pinned", true),
        new("Claude Code", "stream-json + fail-closed bridge", "T04", "pinned", true),
        new("Antigravity ACP", "ACP stdio contract", "T05", "pinned", true),
        new("Pi RPC", "Mandatory RPC + live compaction", "T06", "pinned", true)
    ];

    public static string NodeRoleLabel(NodeRole role) => role switch
    {
        NodeRole.Anchor => "anchor",
        NodeRole.Desktop => "desktop",
        NodeRole.Worker => "worker",
        _ => "sandbox"
    };

    public static string TrustTierLabel(PeerTrustLevel tier) => tier switch
    {
        PeerTrustLevel.TrustedAdmin => "TrustedAdmin",
        PeerTrustLevel.Worker => "Worker",
        _ => "Sandbox"
    };

    public static NoeBadgeVariant TrustTierVariant(PeerTrustLevel tier) => tier switch
    {
        PeerTrustLevel.TrustedAdmin => NoeBadgeVariant.Accent,
        PeerTrustLevel.Worker => NoeBadgeVariant.Working,
        _ => NoeBadgeVariant.Outline
    };
}
