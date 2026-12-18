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
        services.AddSingleton<Func<IWriteUnit, AuthorityTerm, bool>>(sp =>
            (unit, term) => sp.GetRequiredService<QuorumAuthorityLog>().CanDispatch(unit, term));
        services.AddHostedService(sp => sp.GetRequiredService<QuorumAuthorityLog>());

        // AddNoeLedger uses TryAdd for the interface, so either registration order works.
        services.Replace(ServiceDescriptor.Singleton<IExecutionLedger>(sp => new QuorumExecutionLedger(
            sp.GetRequiredService<SqliteExecutionLedger>(), sp.GetRequiredService<QuorumAuthorityLog>())));
        return services;
    }

    private sealed class QuorumExecutionLedger(IExecutionLedger ledger, QuorumAuthorityLog authority) : IExecutionLedger
    {
        public async ValueTask<EffectRecord> MarkDispatchedAsync(EffectId id, AuthorityTerm term, CancellationToken ct)
        {
            // The SQLite writer also rechecks the local term inside the dispatch transaction.
            if (!await authority.EnsureReadIndexAsync(term, ct))
                throw new StaleAuthorityTermException(id, term);
            return await ledger.MarkDispatchedAsync(id, term, ct);
        }

        public ValueTask<EffectRecord> PlanAsync(EffectIntent intent, CancellationToken ct)
            => ledger.PlanAsync(intent, ct);
        public ValueTask<EffectRecord> ConfirmAsync(EffectId id, ExternalReceipt receipt, CancellationToken ct)
            => ledger.ConfirmAsync(id, receipt, ct);
        public ValueTask<EffectRecord> FailAsync(EffectId id, EffectFailure failure, CancellationToken ct)
            => ledger.FailAsync(id, failure, ct);
        public ValueTask<EffectRecord> MarkOutcomeUnknownAsync(EffectId id, string reason, CancellationToken ct)
            => ledger.MarkOutcomeUnknownAsync(id, reason, ct);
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
