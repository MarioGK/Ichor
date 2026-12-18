using System.Text.Json;
using Noe.Abstractions.Queues;
using Noe.Contracts.Providers;
using Noe.Contracts.Queues;
using Noe.Execution.Concurrency;
using Noe.Primitives;
using Noe.Primitives.Serialization;

namespace Noe.Execution.Admission;

public enum CommandDispatchOutcome { Completed, Requeued, DeadLettered, LeaseLost }

/// <summary>
/// Handles a command lease routed by the shared effects consumer. The consumer retains responsibility
/// for extending long-running leases. This adapter owns acknowledgement and bounded retries.
/// </summary>
public sealed class AdmittedCommandDispatcher(
    DurableCommandAdmissionService admission,
    INoeQueue queue,
    ISessionBridgeDispatcher bridge,
    ForegroundReservedSemaphore turns)
{
    public static bool CanDispatch(QueueLease lease) =>
        lease.Queue == DurableCommandAdmissionService.Effects && lease.IdempotencyKey is not null &&
        lease.CorrelationId == $"command:{lease.IdempotencyKey}";

    public async ValueTask<CommandDispatchOutcome> DispatchAsync(QueueLease lease, CancellationToken ct = default)
    {
        if (!CanDispatch(lease))
            throw new ArgumentException("Expected an admitted command lease.", nameof(lease));

        var admitted = Decode(lease);
        if (admitted is null) return await FailAsync(lease, "InvalidCommand", true, ct);
        var command = admitted.Command;

        SemaphoreLease? permit = null;
        if (lease.Lane == QueueLane.Turns)
        {
            var priority = command.Foreground ? TurnPriority.Foreground : TurnPriority.Background;
            permit = await turns.TryAcquireAsync(priority, TimeSpan.FromSeconds(10), ct);
            if (permit is null) return await FailAsync(lease, "NoPermit", false, ct);
        }

        SessionBridgeResult result;
        using (permit)
        {
            var check = await admission.CheckDispatchAsync(lease, admitted, ct);
            switch (check)
            {
                case DispatchCheck.Completed:
                    // A prior attempt may have committed the result and crashed before ACK.
                    return await AckAsync(lease, ct);
                case DispatchCheck.LeaseLost:
                    return CommandDispatchOutcome.LeaseLost;
                case DispatchCheck.Ready:
                    // C08b cancellation only abandons the wait once the actor has accepted work.
                    // Keep observing the result so a worker shutdown cannot turn it into a retry.
                    ct.ThrowIfCancellationRequested();
                    result = await bridge.SubmitAsync(admitted, CancellationToken.None);
                    break;
                default:
                    return await FailAsync(lease, check.ToString(), check != DispatchCheck.ThreadFrozen, ct);
            }
        }

        // Once an actor result is observed, don't discard it on cancellation of the worker.
        if (result.CommandId != command.CommandId.Value || result.OwnerEpoch != admitted.OwnerEpoch.Value)
            return await FailAsync(lease, "BridgeResultMismatch", true, CancellationToken.None);
        if (result.Status == SessionBridgeStatus.Busy && lease.Attempt < lease.MaxAttempts)
            return await FailAsync(lease, "Busy", false, CancellationToken.None);

        string resultJson = JsonSerializer.Serialize(result, NoeJsonConventions.Options);
        var (completionCheck, storedReceipt) = await admission.CompleteDispatchedAsync(lease, admitted, resultJson, CancellationToken.None);
        return completionCheck switch
        {
            DispatchCheck.Ready => await AckAsync(lease, CancellationToken.None),
            DispatchCheck.Completed => storedReceipt?.ResultJson == resultJson
                ? await AckAsync(lease, CancellationToken.None)
                : await FailAsync(lease, "IdempotencyConflict", true, CancellationToken.None),
            DispatchCheck.LeaseLost => CommandDispatchOutcome.LeaseLost,
            DispatchCheck.ThreadFrozen => await FailAsync(lease, completionCheck.ToString(), false, CancellationToken.None),
            _ => await FailAsync(lease, completionCheck.ToString(), true, CancellationToken.None),
        };
    }

    private static AdmittedCommand? Decode(QueueLease lease)
    {
        if (Sha256Digest.Compute(lease.PayloadJson) != lease.PayloadDigest) return null;
        try
        {
            var admitted = JsonSerializer.Deserialize<AdmittedCommand>(lease.PayloadJson, NoeJsonConventions.Options);
            return admitted?.Command is { PayloadJson: not null } command &&
                command.CommandId.Value == lease.IdempotencyKey && admitted.Lane == lease.Lane &&
                admitted.AuthorityTerm == lease.AuthorityTerm &&
                ThreadCommand.ComputePayloadDigest(command.PayloadJson) == command.PayloadDigest ? admitted : null;
        }
        catch (JsonException) { return null; }
    }

    private async ValueTask<CommandDispatchOutcome> AckAsync(QueueLease lease, CancellationToken ct) =>
        await queue.AckAsync(lease, ct) ? CommandDispatchOutcome.Completed : CommandDispatchOutcome.LeaseLost;

    private async ValueTask<CommandDispatchOutcome> FailAsync(
        QueueLease lease, string reason, bool permanent, CancellationToken ct) =>
        await queue.NackAsync(lease, new QueueFailure(reason, Permanent: permanent), ct) switch
        {
            NackOutcome.Requeued => CommandDispatchOutcome.Requeued,
            NackOutcome.DeadLettered => CommandDispatchOutcome.DeadLettered,
            _ => CommandDispatchOutcome.LeaseLost
        };
}
