using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Noe.Abstractions.Mesh;
using Noe.Abstractions.Policy;
using Noe.Abstractions.Queues;
using Noe.Contracts.Policy;
using Noe.Ledger;
using Noe.Primitives;

namespace Noe.Authority.ModeB;

public static class NoeAuthorityModeBServiceCollectionExtensions
{
    /// <summary>Use with AddNoeLedger to fence IExecutionLedger dispatches on the same hosted voter.</summary>
    public static IServiceCollection AddNoeAuthorityModeB(this IServiceCollection services, QuorumAuthorityOptions options)
    {
        services.AddSingleton(options.Freeze());
        services.AddSingleton<QuorumAuthorityLog>();
        services.AddSingleton<IAuthorityLog>(sp => sp.GetRequiredService<QuorumAuthorityLog>());
        services.AddSingleton<IAuthorityDispatchGuard>(sp => sp.GetRequiredService<QuorumAuthorityLog>());
        services.AddSingleton<IAsyncAuthorityDispatchGuard>(sp => sp.GetRequiredService<QuorumAuthorityLog>());
        services.AddSingleton<Func<IWriteUnit, AuthorityTerm, bool>>(sp =>
            (unit, term) => sp.GetRequiredService<QuorumAuthorityLog>().CanDispatch(unit, term));
        services.AddHostedService(sp => sp.GetRequiredService<QuorumAuthorityLog>());

        // AddNoeLedger uses TryAdd for the interface, so either registration order works.
        services.Replace(ServiceDescriptor.Singleton<IExecutionLedger>(sp => new QuorumExecutionLedger(
            sp.GetRequiredService<SqliteExecutionLedger>())));
        return services;
    }

    private sealed class QuorumExecutionLedger(SqliteExecutionLedger ledger)
        : IExecutionLedger, ITransactionalEffectPlanner, IDispatchRetryAuthorizer, IAttemptSettlement, IRunScopedCallLedger
    {
        // The concrete ledger owns both guards so every entry point does exactly one majority round.
        public ValueTask<EffectRecord> MarkDispatchedAsync(EffectId id, AuthorityTerm term, CancellationToken ct)
            => ledger.MarkDispatchedAsync(id, term, ct);
        public ValueTask<EffectRecord> AuthorizeDispatchRetryAsync(EffectId effectId, AuthorityTerm term, CancellationToken ct)
            => ledger.AuthorizeDispatchRetryAsync(effectId, term, ct);
        public ValueTask<EffectRecord> AuthorizeDispatchRetryAsync(EffectId effectId, int expectedAttemptNo, AuthorityTerm term, CancellationToken ct)
            => ledger.AuthorizeDispatchRetryAsync(effectId, expectedAttemptNo, term, ct);
        public EffectRecord Plan(IWriteUnit unit, EffectIntent intent) => ledger.Plan(unit, intent);
        public ValueTask<CallReplay> BeginCallAsync(HandlerRunId handlerRunId, string stepKey, string? itemKey,
            StoredValidation validation, bool resumable, CancellationToken ct)
            => ledger.BeginCallAsync(handlerRunId, stepKey, itemKey, validation, resumable, ct);
        public ValueTask<EffectRecord> PlanAsync(EffectIntent intent, CancellationToken ct)
            => ledger.PlanAsync(intent, ct);
        public ValueTask<EffectRecord> ConfirmAsync(EffectId id, ExternalReceipt receipt, CancellationToken ct)
            => ledger.ConfirmAsync(id, receipt, ct);
        public ValueTask<EffectRecord> ConfirmAsync(EffectId id, ExternalReceipt receipt, int expectedAttemptNo, CancellationToken ct)
            => ledger.ConfirmAsync(id, receipt, expectedAttemptNo, ct);
        public ValueTask<EffectRecord> FailAsync(EffectId id, EffectFailure failure, CancellationToken ct)
            => ledger.FailAsync(id, failure, ct);
        public ValueTask<EffectRecord> FailAsync(EffectId id, EffectFailure failure, int expectedAttemptNo, CancellationToken ct)
            => ledger.FailAsync(id, failure, expectedAttemptNo, ct);
        public ValueTask<EffectRecord> MarkOutcomeUnknownAsync(EffectId id, string reason, CancellationToken ct)
            => ledger.MarkOutcomeUnknownAsync(id, reason, ct);
        public ValueTask<EffectRecord> MarkOutcomeUnknownAsync(EffectId id, string reason, int expectedAttemptNo, CancellationToken ct)
            => ledger.MarkOutcomeUnknownAsync(id, reason, expectedAttemptNo, ct);
        public ValueTask<ReconcileResult> ReconcileAsync(EffectId id, CancellationToken ct)
            => ledger.ReconcileAsync(id, ct);
        public IAsyncEnumerable<EffectRecord> ListUnsettledAsync(CancellationToken ct)
            => ledger.ListUnsettledAsync(ct);
        public ValueTask<CallReplay> BeginCallAsync(CallIdentity identity, StoredValidation validation, bool resumable, CancellationToken ct)
            => ledger.BeginCallAsync(identity, validation, resumable, ct);
        public ValueTask CompleteCallAsync(CallIdentity identity, CallResult result, CancellationToken ct)
            => ledger.CompleteCallAsync(identity, result, ct);
    }
}
