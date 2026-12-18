using System.Text.Json;
using System.Text.Json.Serialization;

namespace Noe.Host.Cli.Core;

internal sealed record InitOutput(
    string DataDir,
    string ConfigPath,
    string Role,
    string AuthorityMode,
    string MeshDeployment,
    string PrivateListen,
    string? PublicListen,
    string BootstrapId,
    string BootstrapHint,
    bool SingleUse,
    string ExpiresAtUtc,
    bool Overwritten);

internal sealed record JoinOutput(
    bool Success,
    string? PeerId,
    string NodeName,
    string Role,
    string? AnchorUrl,
    string ConfigPath,
    string DataDir,
    string Message,
    string? ErrorCode);

internal sealed record DownOutput(
    bool Success,
    string Status,
    int? Pid,
    string PidFilePath,
    string Message);

internal sealed record ListenerOutput(
    string Kind,
    string Endpoint,
    string Protocols);

internal sealed record StatusOutput(
    string NodeName,
    string Role,
    string? PeerId,
    string DataDir,
    string ConfigPath,
    bool ConfigExists,
    string DaemonState,
    bool Running,
    int? Pid,
    long? UptimeSeconds,
    string AuthorityMode,
    long AuthorityEpoch,
    string? LeaderPeerId,
    bool IsAuthority,
    bool IsQuarantined,
    string? QuarantineReason,
    bool IsFrozen,
    IReadOnlyList<ListenerOutput> Listeners);

internal sealed record AuthorityStatusOutput(
    string Mode,
    long Epoch,
    string? LocalPeerId,
    string? LeaderPeerId,
    bool IsAuthority,
    bool IsQuarantined,
    string? QuarantineReason,
    bool IsFrozen,
    string? FreezeReason,
    int VoterCount);

internal sealed record AuthorityTransferOutput(
    bool Success,
    long NewEpoch,
    string? PreviousHolder,
    string? NewHolder,
    string Message,
    string? ErrorCode);

internal sealed record AuthorityRecoverOutput(
    bool Success,
    long NewEpoch,
    string? NewHolder,
    string Message,
    string? ErrorCode);

internal sealed record AuthorityUnfreezeOutput(
    bool Success,
    bool IsFrozen,
    string Message,
    string? ErrorCode);

internal sealed record AuthorityVoterOutput(
    string PeerId,
    string Name,
    string Role,
    bool IsLeader,
    bool IsEligible,
    bool Online);

internal sealed record AuthorityVotersOutput(IReadOnlyList<AuthorityVoterOutput> Voters);

internal sealed record PeerOutput(
    string PeerId,
    string Name,
    string Role,
    string TrustTier,
    bool Online,
    bool Approved,
    bool Revoked,
    string? MeshAddress,
    string? LastSeenUtc);

internal sealed record PeerListOutput(IReadOnlyList<PeerOutput> Peers);

internal sealed record PeerInviteOutput(
    bool Success,
    string InviteId,
    string TrustTier,
    string ExpiresAtUtc,
    bool SingleUse,
    string RedeemHint,
    string Message,
    string? ErrorCode);

internal sealed record PeerRevokeOutput(
    bool Success,
    string PeerId,
    string Message,
    string? ErrorCode);

internal sealed record PeerApproveOutput(
    bool Success,
    string PeerId,
    string TrustTier,
    string Message,
    string? ErrorCode);

internal sealed record CoreCliErrorOutput(
    string Code,
    string Message,
    int ExitCode);

[JsonSourceGenerationOptions(
    PropertyNamingPolicy = JsonKnownNamingPolicy.CamelCase,
    WriteIndented = true,
    DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull)]
[JsonSerializable(typeof(InitOutput))]
[JsonSerializable(typeof(JoinOutput))]
[JsonSerializable(typeof(DownOutput))]
[JsonSerializable(typeof(StatusOutput))]
[JsonSerializable(typeof(AuthorityStatusOutput))]
[JsonSerializable(typeof(AuthorityTransferOutput))]
[JsonSerializable(typeof(AuthorityRecoverOutput))]
[JsonSerializable(typeof(AuthorityUnfreezeOutput))]
[JsonSerializable(typeof(AuthorityVotersOutput))]
[JsonSerializable(typeof(PeerOutput))]
[JsonSerializable(typeof(PeerListOutput))]
[JsonSerializable(typeof(PeerInviteOutput))]
[JsonSerializable(typeof(PeerRevokeOutput))]
[JsonSerializable(typeof(PeerApproveOutput))]
[JsonSerializable(typeof(CoreCliErrorOutput))]
internal sealed partial class CoreCliJsonContext : JsonSerializerContext;

internal static class CoreCliOutput
{
    public static void WriteJson<T>(TextWriter writer, T value, System.Text.Json.Serialization.Metadata.JsonTypeInfo<T> typeInfo)
    {
        writer.WriteLine(JsonSerializer.Serialize(value, typeInfo));
    }
}
