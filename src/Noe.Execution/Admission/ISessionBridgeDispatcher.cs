using Noe.Contracts.Providers;

namespace Noe.Execution.Admission;

/// <summary>
/// The host maps the original payload (including an exact run target for controls), command ID and
/// admitted owner epoch to C08b's INoeSessionActorBridge. Execution never opens an upstream actor itself.
/// </summary>
public interface ISessionBridgeDispatcher
{
    Task<SessionBridgeResult> SubmitAsync(AdmittedCommand command, CancellationToken ct);
    Task<IReadOnlyList<UpstreamResumeRecord>> ExportPendingResumesAsync(CancellationToken ct);
}

/// <summary>
/// <see cref="Suspended"/>: the host is stopping before the command finished. It gets no receipt and is handed back
/// without using up a delivery attempt.
/// </summary>
public enum SessionBridgeStatus { Accepted, Busy, NotFound, Failed, Suspended }

public sealed record SessionBridgeResult(string CommandId, string SessionId, long OwnerEpoch,
    SessionBridgeStatus Status, string? Code = null, string? RunId = null);

public sealed record UpstreamResumeRecord(string SessionId, string ResumeId, DateTimeOffset ResumeAt,
    string ProviderKey, int Attempt, string From, string Reason);
