using System.Text.Json;
using Noe.Abstractions.Providers;
using Noe.Abstractions.Queues;
using Noe.Contracts.Providers;
using Noe.Contracts.Queues;
using Noe.Execution.Events;
using Noe.Primitives;
using Noe.Primitives.Serialization;

namespace Noe.Execution.Admission;

public sealed class DurableCommandAdmissionService : ICommandAdmissionService
{
    internal static readonly QueueName Effects = new("effects");

    private readonly Lazy<ISqliteWriteExecutor> _writer;
    private readonly SqliteCommandReceiptStore _receipts;
    private readonly Lazy<INoeQueue> _queue;
    private readonly IThreadOwnershipProvider _ownership;
    private readonly PeerId _localPeerId;
    private readonly Func<AuthorityTerm> _currentTerm;
    private readonly TimeProvider _clock;
    private readonly IExecutionReadinessGuard? _readinessGuard;

    public DurableCommandAdmissionService(
        ISqliteWriteExecutor writer,
        SqliteCommandReceiptStore receipts,
        INoeQueue queue,
        IThreadOwnershipProvider ownership,
        PeerId localPeerId,
        Func<AuthorityTerm> currentTerm,
        TimeProvider clock,
        IExecutionReadinessGuard? readinessGuard = null)
        : this(
            WrapRequired(writer, nameof(writer)),
            receipts,
            WrapRequired(queue, nameof(queue)),
            ownership,
            localPeerId,
            currentTerm,
            clock,
            readinessGuard)
    {
    }

    internal DurableCommandAdmissionService(
        Func<ISqliteWriteExecutor> writerResolver,
        SqliteCommandReceiptStore receipts,
        Func<INoeQueue> queueResolver,
        IThreadOwnershipProvider ownership,
        PeerId localPeerId,
        Func<AuthorityTerm> currentTerm,
        TimeProvider clock,
        IExecutionReadinessGuard? readinessGuard = null)
    {
        ArgumentNullException.ThrowIfNull(writerResolver);
        ArgumentNullException.ThrowIfNull(queueResolver);
        _writer = new Lazy<ISqliteWriteExecutor>(
            () => writerResolver() ?? throw new InvalidOperationException("ISqliteWriteExecutor resolver returned null."),
            LazyThreadSafetyMode.ExecutionAndPublication);
        _receipts = receipts ?? throw new ArgumentNullException(nameof(receipts));
        _queue = new Lazy<INoeQueue>(
            () => queueResolver() ?? throw new InvalidOperationException("INoeQueue resolver returned null."),
            LazyThreadSafetyMode.ExecutionAndPublication);
        _ownership = ownership ?? throw new ArgumentNullException(nameof(ownership));
        _localPeerId = localPeerId;
        _currentTerm = currentTerm ?? throw new ArgumentNullException(nameof(currentTerm));
        _clock = clock ?? throw new ArgumentNullException(nameof(clock));
        _readinessGuard = readinessGuard;
    }

    private static Func<T> WrapRequired<T>(T value, string paramName) where T : class
    {
        ArgumentNullException.ThrowIfNull(value, paramName);
        return () => value;
    }

    public ValueTask<CommandReceipt?> GetReceiptAsync(CommandId commandId, CancellationToken ct = default) =>
        _receipts.GetReceiptAsync(commandId, ct);

    public ValueTask<NoeResult<CommandReceipt>> CompleteAsync(CommandId commandId, string resultJson, CancellationToken ct = default) =>
        _receipts.UpdateResultAsync(commandId, resultJson, ct);

    public ValueTask<AdmissionDecision> AdmitAsync(ThreadCommand command, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(command);
        ct.ThrowIfCancellationRequested();
        // Don't trust a digest supplied alongside a mutable wire payload. Do canonicalization off the writer.
        bool validDigest = ThreadCommand.ComputePayloadDigest(command.PayloadJson) == command.PayloadDigest;
        return _writer.Value.ExecuteAsync((unit, _) => ValueTask.FromResult(Admit(unit, command, validDigest)), ct);
    }

    internal ValueTask<AdmissionDecision> AdmitResumeAsync(ThreadCommand command, DateTimeOffset resumeAt, CancellationToken ct) =>
        _writer.Value.ExecuteAsync((unit, _) => ValueTask.FromResult(Admit(unit, command, true, resumeAt)), ct);

    private AdmissionDecision Admit(IWriteUnit unit, ThreadCommand command, bool validDigest, DateTimeOffset? resumeAt = null)
    {
        var prior = _receipts.Find(unit, command.CommandId);
        var (owner, epoch, frozen) = _ownership.GetOwnership(unit, command.ThreadId);
        AdmissionDecision Reject(AdmissionOutcome outcome, string reason) =>
            new(outcome, command.CommandId, epoch, null, null, reason);

        // Imported schedules have no upstream epoch. Bind them to the owner in this very transaction.
        if (resumeAt.HasValue) command = command with { ExpectedOwnerEpoch = epoch };
        if (!validDigest || prior is not null && prior.ThreadId != command.ThreadId)
            return Reject(AdmissionOutcome.RejectedDigestMismatch, "DigestMismatch");

        var outcome = CommandAdmissionRules.Classify(command, epoch, prior);
        if (outcome == AdmissionOutcome.Replayed)
            return new(outcome, command.CommandId, epoch, null, prior, null);
        if (outcome == AdmissionOutcome.RejectedDigestMismatch)
            return Reject(outcome, "DigestMismatch");

        var term = ResolveCurrentTerm(unit);
        var readiness = _readinessGuard?.CheckReadiness(unit, command.ThreadId, term) ?? ExecutionReadinessResult.Ready;
        if (!readiness.IsReady && readiness.Status is ExecutionReadinessStatus.Quarantined or ExecutionReadinessStatus.ProjectionsIncomplete)
            return Reject(AdmissionOutcome.RejectedPolicy, readiness.Reason ?? readiness.Status.ToString());

        if (owner == default || owner != _localPeerId)
            return Reject(AdmissionOutcome.RejectedNotOwner, "NotOwner");
        if (frozen)
            return Reject(AdmissionOutcome.RejectedPolicy, "ThreadFrozen");
        if (outcome == AdmissionOutcome.RejectedStaleEpoch)
            return Reject(outcome, "StaleEpoch");
        if (!readiness.IsReady)
            return Reject(AdmissionOutcome.RejectedPolicy, readiness.Reason ?? readiness.Status.ToString());

        var now = DateTimeOffset.FromUnixTimeMilliseconds(_clock.GetUtcNow().ToUnixTimeMilliseconds());
        var receipt = new CommandReceipt(command.CommandId, command.ThreadId, owner, epoch, command.PayloadDigest,
            AdmissionOutcome.Admitted, null, term, now);
        if (!_receipts.TryRecord(unit, receipt, command.Kind, out long sequence))
            throw new InvalidOperationException("Receipt changed within a single writer operation.");

        var lane = LaneFor(command);
        var admitted = new AdmittedCommand(command, epoch, term, lane, sequence, null, now);
        // Future-scheduled imported resumes must not sit at the head of thread:{id}:turns where
        // their invisible NotBefore would block runnable foreground turns on the same thread.
        bool futureResume = resumeAt.HasValue && resumeAt.Value > now;
        string orderingKey = futureResume
            ? $"thread:{command.ThreadId.Value}:resume:{command.CommandId.Value}"
            : FourLaneOutbox.OrderingKeyFor(command.ThreadId, lane);
        _queue.Value.Enqueue(unit, Effects, new EnqueueRequest
        {
            PayloadJson = JsonSerializer.Serialize(admitted, NoeJsonConventions.Options),
            Lane = lane,
            // D05's group head is queue-wide. Lane-qualified keys (matching FourLaneOutbox) keep
            // lanes independent so a blocked or slow turns head cannot strand control or housekeeping.
            OrderingKey = orderingKey,
            IdempotencyKey = command.CommandId.Value,
            CorrelationId = $"command:{command.CommandId}",
            Priority = command.Foreground ? 1 : 0,
            AuthorityTerm = term,
            NotBefore = resumeAt
        });
        return new(AdmissionOutcome.Admitted, command.CommandId, epoch, admitted, receipt, null);
    }

    private static QueueLane LaneFor(ThreadCommand command)
    {
        // Composer delivery overrides the turn kind. Other commands retain C04's dedicated
        // lanes, e.g. housekeeping for compaction and control for detach or drain.
        if (command.Kind is not (ThreadCommandKind.Turn or ThreadCommandKind.Steer or ThreadCommandKind.Interrupt))
            return command.Lane;
        return command.Delivery switch
        {
            DeliveryMode.Steer or DeliveryMode.Interrupt => QueueLane.Control,
            DeliveryMode.Queue => QueueLane.Turns,
            _ => throw new ArgumentOutOfRangeException(nameof(command))
        };
    }

    // Called after waiting for a turn permit. No actor call or retry delay ever holds the writer.
    internal ValueTask<DispatchCheck> CheckDispatchAsync(QueueLease lease, AdmittedCommand admitted, CancellationToken ct) =>
        _writer.Value.ExecuteAsync((unit, _) => ValueTask.FromResult(CheckDispatch(unit, lease, admitted)), ct);

    // Revalidates lease hold/expiry and (owner, epoch, term) inside the same write unit as committing result_json.
    internal ValueTask<(DispatchCheck Check, CommandReceipt? Receipt)> CompleteDispatchedAsync(
        QueueLease lease, AdmittedCommand admitted, string resultJson, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(resultJson);
        if (!SqliteCommandReceiptStore.IsValidResultJson(resultJson))
            return ValueTask.FromResult<(DispatchCheck, CommandReceipt?)>((DispatchCheck.InvalidCommand, null));
        return _writer.Value.ExecuteAsync((unit, _) => ValueTask.FromResult(CompleteDispatched(unit, lease, admitted, resultJson)), ct);
    }

    private (DispatchCheck Check, CommandReceipt? Receipt) CompleteDispatched(
        IWriteUnit unit, QueueLease lease, AdmittedCommand admitted, string resultJson)
    {
        var check = CheckDispatch(unit, lease, admitted);
        if (check != DispatchCheck.Ready)
            return (check, check == DispatchCheck.Completed ? _receipts.Find(unit, admitted.Command.CommandId) : null);

        var updated = _receipts.UpdateResult(unit, admitted.Command.CommandId, resultJson);
        return updated.IsSuccess ? (DispatchCheck.Ready, updated.Value) : (DispatchCheck.InvalidCommand, null);
    }

    private DispatchCheck CheckDispatch(IWriteUnit unit, QueueLease lease, AdmittedCommand admitted)
    {
        using var active = SqliteCommandReceiptStore.Command(unit, """
            SELECT 1 FROM queue_items WHERE id = $id AND status = 'leased' AND lease_token = $token
                AND lease_expires_ms > $now AND payload_digest = $digest
            """, ("$id", lease.Id), ("$token", lease.LeaseToken), ("$now", _clock.GetUtcNow().ToUnixTimeMilliseconds()),
            ("$digest", Convert.FromHexString(lease.PayloadDigest.Value)));
        if (active.ExecuteScalar() is null) return DispatchCheck.LeaseLost;

        var command = admitted.Command;
        var receipt = _receipts.Find(unit, command.CommandId);
        if (receipt is null || receipt.Admission != AdmissionOutcome.Admitted ||
            receipt.ThreadId != command.ThreadId || receipt.PayloadDigest != command.PayloadDigest ||
            receipt.OwnerEpoch != admitted.OwnerEpoch || command.ExpectedOwnerEpoch != admitted.OwnerEpoch ||
            receipt.AuthorityTerm != admitted.AuthorityTerm || admitted.Lane != LaneFor(command))
            return DispatchCheck.InvalidCommand;
        if (receipt.ResultJson is not null) return DispatchCheck.Completed;

        var liveTerm = ResolveCurrentTerm(unit);
        if (_readinessGuard is not null)
        {
            var readiness = _readinessGuard.CheckReadiness(unit, command.ThreadId, admitted.AuthorityTerm);
            if (!readiness.IsReady)
            {
                return readiness.Status switch
                {
                    ExecutionReadinessStatus.Quarantined => DispatchCheck.Quarantined,
                    ExecutionReadinessStatus.ProjectionsIncomplete => DispatchCheck.ProjectionsIncomplete,
                    ExecutionReadinessStatus.StaleTerm => DispatchCheck.StaleTerm,
                    _ => DispatchCheck.NotReady,
                };
            }
        }

        var (owner, epoch, frozen) = _ownership.GetOwnership(unit, command.ThreadId);
        if (owner != _localPeerId || owner != receipt.OwnerPeerId) return DispatchCheck.NotOwner;
        if (epoch != admitted.OwnerEpoch) return DispatchCheck.StaleEpoch;
        if (frozen) return DispatchCheck.ThreadFrozen;
        if (liveTerm != admitted.AuthorityTerm) return DispatchCheck.StaleTerm;
        return DispatchCheck.Ready;
    }

    private AuthorityTerm ResolveCurrentTerm(IWriteUnit unit) =>
        _readinessGuard is not null && _readinessGuard.TryGetCurrentTerm(unit, out var term)
            ? term
            : _currentTerm();
}

internal enum DispatchCheck
{
    Ready,
    Completed,
    LeaseLost,
    InvalidCommand,
    NotOwner,
    StaleEpoch,
    ThreadFrozen,
    StaleTerm,
    Quarantined,
    ProjectionsIncomplete,
    NotReady,
}
