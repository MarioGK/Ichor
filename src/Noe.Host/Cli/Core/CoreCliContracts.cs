using System.Text;
using Noe.Host.Config;
using Noe.Primitives;

namespace Noe.Host.Cli.Core;

/// <summary>Starts the Noe server host for <c>noe up</c>. Implemented by <c>Program.cs</c>.</summary>
public interface INoeServerRunner
{
    Task<int> RunAsync(NoeUpOptions options, CancellationToken ct);
}

/// <summary>Controls and inspects the local Noe daemon via its PID file.</summary>
public interface INoeDaemonController
{
    Task<DaemonStopResult> StopAsync(string pidFilePath, TimeSpan timeout, CancellationToken ct);

    Task<DaemonStopResult> StopAsync(NoePaths paths, TimeSpan timeout, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(paths);
        return StopAsync(PidFileDaemonController.GetPidFilePath(paths), timeout, ct);
    }

    Task<DaemonStatusSnapshot> GetStatusAsync(NoePaths paths, CancellationToken ct);
}

/// <summary>OS process inspection and graceful termination seam for <see cref="PidFileDaemonController"/>.</summary>
public interface INoeProcessControl
{
    bool IsProcessRunning(int pid);

    /// <summary>
    /// Verifies that the process identified by <paramref name="metadata"/> is running, owned/signalable,
    /// and matches any recorded start time and process/executable name (prevents signaling recycled PIDs).
    /// </summary>
    bool IsMatchingProcess(PidFileMetadata metadata) => IsProcessRunning(metadata.Pid);

    bool TrySendGracefulStop(int pid, out string? error);

    Task<bool> WaitForExitAsync(int pid, TimeSpan timeout, CancellationToken ct);
}

public enum DaemonStopStatus
{
    Stopped,
    NotRunning,
    MissingPidFile,
    InvalidPidFile,
    PathOutsideDataDir,
    TimedOut,
    Failed,
}

public sealed record DaemonStopResult(
    DaemonStopStatus Status,
    bool Success,
    int? Pid,
    string Message);

public enum DaemonState
{
    Running,
    Stopped,
    StalePidFile,
    InvalidPidFile,
}

public sealed record DaemonStatusSnapshot(
    DaemonState State,
    bool IsRunning,
    int? Pid,
    DateTimeOffset? StartedAtUtc,
    TimeSpan? Uptime,
    string PidFilePath,
    string? Error = null);

public sealed record PidFileMetadata(
    int Pid,
    string? Nonce = null,
    DateTimeOffset? StartedAtUtc = null,
    string? ProcessName = null);

/// <summary>Enrolls this node into an existing Noe mesh using an invite or setup token.</summary>
public interface INoeJoinCoordinator
{
    Task<JoinResult> JoinAsync(JoinRequest request, CancellationToken ct);
}

/// <summary>Join parameters. <see cref="Token"/> is redacted from <see cref="ToString"/> to avoid accidental leakage.</summary>
public sealed record JoinRequest(
    string Token,
    string? AnchorUrl,
    NoeNodeRole Role,
    string NodeName,
    string DataDir,
    string ConfigPath,
    bool FromStdin)
{
    private bool PrintMembers(StringBuilder builder)
    {
        builder.Append("Token = <redacted>, AnchorUrl = ");
        builder.Append(AnchorUrl ?? "<null>");
        builder.Append(", Role = ");
        builder.Append(Role);
        builder.Append(", NodeName = ");
        builder.Append(NodeName);
        builder.Append(", DataDir = ");
        builder.Append(DataDir);
        builder.Append(", ConfigPath = ");
        builder.Append(ConfigPath);
        builder.Append(", FromStdin = ");
        builder.Append(FromStdin);
        return true;
    }
}

public sealed record JoinResult(
    bool Success,
    PeerId? PeerId,
    string NodeName,
    NoeNodeRole Role,
    string? AnchorUrl,
    string ConfigPath,
    string DataDir,
    string Message,
    string? ErrorCode = null);

/// <summary>Authority inspection and transition seam for <c>noe status</c> and <c>noe authority</c>.</summary>
public interface INoeAuthorityCliService
{
    Task<AuthorityStatusSnapshot> GetStatusAsync(CancellationToken ct);

    Task<AuthorityTransferCliResult> TransferAsync(AuthorityTransferCliRequest request, CancellationToken ct);

    Task<AuthorityForceRecoverCliResult> ForceRecoverAsync(AuthorityForceRecoverCliRequest request, CancellationToken ct);

    Task<AuthorityUnfreezeCliResult> UnfreezeAsync(AuthorityUnfreezeCliRequest request, CancellationToken ct);

    Task<IReadOnlyList<AuthorityVoterInfo>> ListVotersAsync(CancellationToken ct);
}

public sealed record AuthorityStatusSnapshot(
    AuthorityMode Mode,
    AuthorityTerm Term,
    PeerId? LocalPeerId,
    PeerId? LeaderPeerId,
    bool IsAuthority,
    bool IsQuarantined,
    string? QuarantineReason = null,
    bool IsFrozen = false,
    string? FreezeReason = null,
    int VoterCount = 0);

public sealed record AuthorityTransferCliRequest(PeerId TargetPeerId);

public sealed record AuthorityTransferCliResult(
    bool Success,
    AuthorityTerm NewTerm,
    PeerId? PreviousHolder,
    PeerId? NewHolder,
    string Message,
    string? ErrorCode = null);

/// <summary>Forced Mode A recovery request. <see cref="StepUpCode"/> is redacted from <see cref="ToString"/>.</summary>
public sealed record AuthorityForceRecoverCliRequest(
    string Reason,
    bool ConfirmDataLoss,
    string? StepUpCode = null)
{
    private bool PrintMembers(StringBuilder builder)
    {
        builder.Append("Reason = ");
        builder.Append(Reason);
        builder.Append(", ConfirmDataLoss = ");
        builder.Append(ConfirmDataLoss);
        builder.Append(", StepUpCode = ");
        builder.Append(string.IsNullOrEmpty(StepUpCode) ? "<none>" : "<redacted>");
        return true;
    }
}

public sealed record AuthorityForceRecoverCliResult(
    bool Success,
    AuthorityTerm NewTerm,
    PeerId? NewHolder,
    string Message,
    string? ErrorCode = null);

public sealed record AuthorityUnfreezeCliRequest(string Reason, bool Confirm);

public sealed record AuthorityUnfreezeCliResult(
    bool Success,
    bool IsFrozen,
    string Message,
    string? ErrorCode = null);

public sealed record AuthorityVoterInfo(
    PeerId PeerId,
    string Name,
    NodeRole Role,
    bool IsLeader,
    bool IsEligible,
    bool Online);

/// <summary>Peer management seam for <c>noe peer</c>.</summary>
public interface INoePeerCliService
{
    Task<IReadOnlyList<PeerCliInfo>> ListPeersAsync(NoeNodeRole? roleFilter, CancellationToken ct);

    Task<PeerCliInfo?> InspectPeerAsync(PeerId peerId, CancellationToken ct);

    Task<PeerRevokeCliResult> RevokePeerAsync(PeerRevokeCliRequest request, CancellationToken ct);

    Task<PeerApproveCliResult> ApprovePeerAsync(PeerApproveCliRequest request, CancellationToken ct);

    Task<PeerInviteCliResult> CreateInviteAsync(PeerInviteCliRequest request, CancellationToken ct);
}

public sealed record PeerCliInfo(
    PeerId PeerId,
    string Name,
    NoeNodeRole Role,
    PeerTrustLevel TrustTier,
    bool Online,
    bool Approved,
    bool Revoked,
    string? MeshAddress = null,
    DateTimeOffset? LastSeenUtc = null);

public sealed record PeerRevokeCliRequest(PeerId PeerId, string Reason);

public sealed record PeerRevokeCliResult(
    bool Success,
    PeerId PeerId,
    string Message,
    string? ErrorCode = null);

public sealed record PeerApproveCliRequest(PeerId PeerId, PeerTrustLevel? TrustTier = null);

public sealed record PeerApproveCliResult(
    bool Success,
    PeerId PeerId,
    PeerTrustLevel TrustTier,
    string Message,
    string? ErrorCode = null);

public sealed record PeerInviteCliRequest(PeerTrustLevel TrustTier, int TtlHours);

public sealed record PeerInviteCliResult(
    bool Success,
    string InviteId,
    PeerTrustLevel TrustTier,
    DateTimeOffset ExpiresAtUtc,
    bool SingleUse,
    string RedeemHint,
    string Message,
    string? ErrorCode = null);
