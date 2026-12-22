using System.Collections.Frozen;
using System.Text.Json;
using Noe.Abstractions.Queues;
using Noe.Contracts.Providers;
using Noe.Contracts.Queues;
using Noe.Execution.Concurrency;
using Noe.Execution.Events;
using Noe.Primitives;
using Noe.Primitives.Serialization;

namespace Noe.Execution.Admission;

/// <summary><see cref="Suspended"/> keeps the lease. The caller must release it without counting the attempt.</summary>
public enum CommandDispatchOutcome { Completed, Requeued, DeadLettered, LeaseLost, Suspended }

/// <summary>
/// Handles a command lease routed by the shared effects consumer. The consumer retains responsibility
/// for extending long-running leases. This adapter owns acknowledgement and bounded retries.
/// </summary>
public sealed class AdmittedCommandDispatcher
{
    private const string CommandCorrelationPrefix = "command:";

    private readonly DurableCommandAdmissionService _admission;
    private readonly Lazy<INoeQueue> _queue;
    private readonly ISessionBridgeDispatcher _bridge;
    private readonly FrozenDictionary<QueueLane, (ForegroundReservedSemaphore Permits, TimeSpan SlotWait)> _lanePermits;

    public AdmittedCommandDispatcher(
        DurableCommandAdmissionService admission,
        INoeQueue queue,
        ISessionBridgeDispatcher bridge,
        ForegroundReservedSemaphore turns,
        FourLaneOutboxOptions? laneOptions = null,
        TimeProvider? clock = null)
        : this(admission, WrapQueue(queue), bridge, turns, laneOptions, clock)
    {
    }

    internal AdmittedCommandDispatcher(
        DurableCommandAdmissionService admission,
        Func<INoeQueue> queueResolver,
        ISessionBridgeDispatcher bridge,
        ForegroundReservedSemaphore turns,
        FourLaneOutboxOptions? laneOptions = null,
        TimeProvider? clock = null)
    {
        ArgumentNullException.ThrowIfNull(queueResolver);
        _admission = admission ?? throw new ArgumentNullException(nameof(admission));
        _queue = new Lazy<INoeQueue>(
            () => queueResolver() ?? throw new InvalidOperationException("INoeQueue resolver returned null."),
            LazyThreadSafetyMode.PublicationOnly);
        _bridge = bridge ?? throw new ArgumentNullException(nameof(bridge));
        ArgumentNullException.ThrowIfNull(turns);

        var options = laneOptions ?? new FourLaneOutboxOptions();
        options.Validate();
        var time = clock ?? TimeProvider.System;
        _lanePermits = new Dictionary<QueueLane, (ForegroundReservedSemaphore, TimeSpan)>
        {
            [QueueLane.Turns] = (turns, options.Turns.SlotWait),
            [QueueLane.Control] = (new ForegroundReservedSemaphore(options.Control.HardCap, options.Control.ReservedForeground, time), options.Control.SlotWait),
            [QueueLane.Titles] = (new ForegroundReservedSemaphore(options.Titles.HardCap, options.Titles.ReservedForeground, time), options.Titles.SlotWait),
            [QueueLane.Housekeeping] = (new ForegroundReservedSemaphore(options.Housekeeping.HardCap, options.Housekeeping.ReservedForeground, time), options.Housekeeping.SlotWait),
        }.ToFrozenDictionary();
    }

    private static Func<INoeQueue> WrapQueue(INoeQueue queue)
    {
        ArgumentNullException.ThrowIfNull(queue);
        return () => queue;
    }

    public static bool CanDispatch(QueueLease lease) =>
        lease.Queue == DurableCommandAdmissionService.Effects
        && lease.IdempotencyKey is { } key
        && lease.CorrelationId is { } corr
        && corr.Length == CommandCorrelationPrefix.Length + key.Length
        && corr.StartsWith(CommandCorrelationPrefix, StringComparison.Ordinal)
        && corr.AsSpan(CommandCorrelationPrefix.Length).SequenceEqual(key.AsSpan());

    internal static AdmittedCommand? TryDecode(QueueLease lease) => Decode(lease);

    internal static TurnPriority PriorityOf(QueueLease lease)
    {
        var admitted = Decode(lease);
        return admitted?.Command.Foreground == true ? TurnPriority.Foreground : TurnPriority.Background;
    }

    public ValueTask<CommandDispatchOutcome> DispatchAsync(QueueLease lease, CancellationToken ct = default) =>
        DispatchCoreAsync(lease, permitAlreadyHeld: false, hasPredecoded: false, predecoded: null, ct);

    /// <summary>
    /// Invoked by <see cref="FourLaneOutbox"/> after it has already acquired the shared lane concurrency permit,
    /// ensuring the permit semaphore is applied exactly once across effects and admitted commands.
    /// </summary>
    internal ValueTask<CommandDispatchOutcome> DispatchWithHeldPermitAsync(QueueLease lease, CancellationToken ct = default) =>
        DispatchCoreAsync(lease, permitAlreadyHeld: true, hasPredecoded: false, predecoded: null, ct);

    /// <summary>
    /// Invoked by <see cref="FourLaneOutbox"/> with a pre-decoded <see cref="AdmittedCommand"/> to avoid
    /// hashing and deserializing the lease payload twice.
    /// </summary>
    internal ValueTask<CommandDispatchOutcome> DispatchWithHeldPermitAsync(
        QueueLease lease,
        AdmittedCommand? predecoded,
        CancellationToken ct = default) =>
        DispatchCoreAsync(lease, permitAlreadyHeld: true, hasPredecoded: true, predecoded, ct);

    internal ValueTask<CommandDispatchOutcome> DispatchPredecodedAsync(
        QueueLease lease,
        AdmittedCommand? predecoded,
        CancellationToken ct = default) =>
        DispatchCoreAsync(lease, permitAlreadyHeld: false, hasPredecoded: true, predecoded, ct);

    private async ValueTask<CommandDispatchOutcome> DispatchCoreAsync(
        QueueLease lease,
        bool permitAlreadyHeld,
        bool hasPredecoded,
        AdmittedCommand? predecoded,
        CancellationToken ct)
    {
        if (!CanDispatch(lease))
            throw new ArgumentException("Expected an admitted command lease.", nameof(lease));

        var admitted = hasPredecoded ? predecoded : Decode(lease);
        if (admitted is null) return await FailAsync(lease, "InvalidCommand", true, ct);
        var command = admitted.Command;

        SemaphoreLease? permit = null;
        if (!permitAlreadyHeld && _lanePermits.TryGetValue(lease.Lane, out var lanePermit))
        {
            var priority = command.Foreground ? TurnPriority.Foreground : TurnPriority.Background;
            permit = await lanePermit.Permits.TryAcquireAsync(priority, lanePermit.SlotWait, ct);
            if (permit is null) return await FailAsync(lease, "NoPermit", false, ct);
        }

        SessionBridgeResult result;
        using (permit)
        {
            var check = await _admission.CheckDispatchAsync(lease, admitted, ct);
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
                    result = await _bridge.SubmitAsync(admitted, CancellationToken.None);
                    break;
                default:
                    return await FailAsync(lease, check.ToString(), !IsTransientFence(check), ct);
            }
        }

        // Once an actor result is observed, don't discard it on cancellation of the worker.
        if (result.CommandId != command.CommandId.Value || result.OwnerEpoch != admitted.OwnerEpoch.Value)
            return await FailAsync(lease, "BridgeResultMismatch", true, CancellationToken.None);
        if (result.Status == SessionBridgeStatus.Suspended) return CommandDispatchOutcome.Suspended;
        if (result.Status == SessionBridgeStatus.Busy && lease.Attempt < lease.MaxAttempts)
            return await FailAsync(lease, "Busy", false, CancellationToken.None);

        string resultJson = JsonSerializer.Serialize(result, NoeJsonConventions.Options);
        var (completionCheck, storedReceipt) = await _admission.CompleteDispatchedAsync(lease, admitted, resultJson, CancellationToken.None);
        return completionCheck switch
        {
            DispatchCheck.Ready => await AckAsync(lease, CancellationToken.None),
            DispatchCheck.Completed => storedReceipt?.ResultJson == resultJson
                ? await AckAsync(lease, CancellationToken.None)
                : await FailAsync(lease, "IdempotencyConflict", true, CancellationToken.None),
            DispatchCheck.LeaseLost => CommandDispatchOutcome.LeaseLost,
            _ when IsTransientFence(completionCheck) => await FailAsync(lease, completionCheck.ToString(), false, CancellationToken.None),
            _ => await FailAsync(lease, completionCheck.ToString(), true, CancellationToken.None),
        };
    }

    private static bool IsTransientFence(DispatchCheck check) =>
        check is DispatchCheck.ThreadFrozen or DispatchCheck.Quarantined or DispatchCheck.ProjectionsIncomplete or DispatchCheck.NotReady;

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
        await _queue.Value.AckAsync(lease, ct) ? CommandDispatchOutcome.Completed : CommandDispatchOutcome.LeaseLost;

    private async ValueTask<CommandDispatchOutcome> FailAsync(
        QueueLease lease, string reason, bool permanent, CancellationToken ct) =>
        await _queue.Value.NackAsync(lease, new QueueFailure(reason, Permanent: permanent), ct) switch
        {
            NackOutcome.Requeued => CommandDispatchOutcome.Requeued,
            NackOutcome.DeadLettered => CommandDispatchOutcome.DeadLettered,
            _ => CommandDispatchOutcome.LeaseLost
        };
}
