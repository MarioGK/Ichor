using Noe.Contracts.Providers;
using Noe.Primitives;

namespace Noe.Abstractions.Providers;

/// <summary>
/// Durable ingestion of provider events (E01). An event is persisted before it is acknowledged; an event whose
/// <c>(ThreadId, OwnerEpoch)</c> does not match the session's current owner fails with <see cref="NoeErrorCode.StaleEpoch"/>.
/// </summary>
public interface IExecutionEventSink
{
    /// <summary>Returns the durable stream sequence assigned to the event.</summary>
    ValueTask<NoeResult<long>> IngestAsync(ProviderSession session, ProviderEvent providerEvent, CancellationToken ct);
    ValueTask RecordAttemptAsync(RunAttempt attempt, CancellationToken ct);
    ValueTask RecordFactAsync(RunFact fact, CancellationToken ct);
}

/// <summary>
/// Durable command admission in front of the per-thread actor (§6.5). Receipts are persisted in the same transaction as
/// the command's effects; replays return the stored result; a digest mismatch or stale owner epoch is rejected;
/// steer/interrupt/queue delivery follows <see cref="DeliveryMode"/>; the last <c>turns</c> permit is reserved for
/// foreground human turns.
/// </summary>
public interface ICommandAdmissionService
{
    ValueTask<AdmissionDecision> AdmitAsync(ThreadCommand command, CancellationToken ct);
    ValueTask<CommandReceipt?> GetReceiptAsync(CommandId commandId, CancellationToken ct);
    ValueTask<NoeResult<CommandReceipt>> CompleteAsync(CommandId commandId, string resultJson, CancellationToken ct);
}

/// <summary>AIMD governor per provider instance with account-level quota leases above it (§12.4, M16).</summary>
public interface IQuotaGovernor
{
    AimdState GetState(ProviderInstanceId provider);

    /// <summary>Never holds a permit on behalf of a waiting parent.</summary>
    ValueTask<NoeResult<IAccountQuotaLease>> AcquireAsync(QuotaRequest request, CancellationToken ct);

    void Report(ProviderInstanceId provider, QuotaSignal signal);
}

/// <summary>A renewable quota slice leased from the authority; disposing releases it.</summary>
public interface IAccountQuotaLease : IAsyncDisposable
{
    QuotaPermit Permit { get; }
    ValueTask<NoeResult<QuotaPermit>> RenewAsync(TimeSpan extension, CancellationToken ct);
    void ReportUsage(TokenUsage usage);
}

/// <summary>Flash model routing with adaptive, measured prefix priming (§15.4, E04).</summary>
public interface IFlashRouter
{
    ValueTask<FlashRouteDecision> RouteAsync(FlashRouteRequest request, CancellationToken ct);
    ValueTask RecordCacheObservationAsync(FlashCacheObservation observation, CancellationToken ct);
}
