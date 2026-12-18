using Noe.Abstractions.Queues;
using Noe.Contracts.Policy;
using Noe.Primitives;

namespace Noe.Ledger;

/// <summary>Plan in the caller's existing write transaction without entering the writer again.</summary>
public interface ITransactionalEffectPlanner
{
    EffectRecord Plan(IWriteUnit unit, EffectIntent intent);
}

/// <summary>Only use after determining that repeating the external operation is safe.
/// A successful authorization starts a new dispatched attempt for an outcome-unknown effect.</summary>
public interface IDispatchRetryAuthorizer
{
    ValueTask<EffectRecord> AuthorizeDispatchRetryAsync(EffectId effectId, AuthorityTerm term, CancellationToken ct = default);
}

public interface IRunScopedCallLedger
{
    ValueTask<CallReplay> BeginCallAsync(HandlerRunId handlerRunId, string stepKey, string? itemKey,
        StoredValidation validation, bool resumable, CancellationToken ct = default);
}

/// <summary>Final local fence in the transaction recording the dispatch attempt.</summary>
public interface IAuthorityDispatchGuard
{
    bool CanDispatch(IWriteUnit unit, AuthorityTerm term);
}

/// <summary>Run the majority check before borrowing the SQLite writer.</summary>
public interface IAsyncAuthorityDispatchGuard
{
    ValueTask<bool> EnsureCanDispatchAsync(AuthorityTerm term, CancellationToken ct);
}
