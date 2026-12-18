using System.Text.Json;
using Noe.Contracts.Providers;
using Noe.Primitives;
using Noe.Primitives.Serialization;

namespace Noe.Execution.Admission;

/// <summary>
/// Import C08b's read-only snapshot, including overdue rows. Each admitted receipt is its own migration
/// marker, so an interrupted import can resume without consuming or mutating the upstream store.
/// </summary>
public sealed class UpstreamResumeImporter(ISessionBridgeDispatcher bridge, DurableCommandAdmissionService admission)
{
    public static CommandId CommandIdFor(string sessionId, string resumeId)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(sessionId);
        ArgumentException.ThrowIfNullOrWhiteSpace(resumeId);
        var key = JsonSerializer.Serialize(new[] { sessionId, resumeId }, NoeJsonConventions.Options);
        return new($"resume:{Sha256Digest.Compute(key)}");
    }

    public async ValueTask<int> ImportAsync(CancellationToken ct = default)
    {
        var pending = await bridge.ExportPendingResumesAsync(ct);
        int imported = 0;
        foreach (var row in pending)
        {
            ct.ThrowIfCancellationRequested();
            var command = ThreadCommand.Create(CommandIdFor(row.SessionId, row.ResumeId), new ThreadId(row.SessionId),
                default, ThreadCommandKind.Turn, DeliveryMode.Queue, false,
                JsonSerializer.Serialize(row, NoeJsonConventions.Options), row.ResumeAt);
            var decision = await admission.AdmitResumeAsync(command, row.ResumeAt, ct);
            if (!decision.Accepted)
                throw new InvalidOperationException($"Could not import resume {command.CommandId} ({decision.Reason}).");
            if (decision.Outcome == AdmissionOutcome.Admitted) imported++;
        }
        return imported;
    }
}
