using Noe.Abstractions.Policy;
using Noe.Contracts.Policy;
using Noe.Ledger;
using Noe.Primitives;

namespace Noe.UnitTests.Authority;

internal static class AttemptFencing
{
    internal static async Task AssertPinnedAsync(IExecutionLedger ledger, SqliteExecutionLedger store,
        AuthorityTerm term, CancellationToken ct)
    {
        var retry = Assert.IsAssignableFrom<IDispatchRetryAuthorizer>(ledger);
        var settlement = Assert.IsAssignableFrom<IAttemptSettlement>(ledger);
        var id = (await ledger.PlanAsync(new(IntentKey.New(), "merge", default, "{}", ""), ct)).EffectId;
        var first = await ledger.MarkDispatchedAsync(id, term, ct);
        await settlement.MarkOutcomeUnknownAsync(id, "timeout", first.Attempts, ct);
        var second = await retry.AuthorizeDispatchRetryAsync(id, first.Attempts, term, ct);
        Assert.Equal(2, second.Attempts);
        await Assert.ThrowsAsync<InvalidOperationException>(() => ledger.FailAsync(id, new("late"), ct).AsTask());
        await Assert.ThrowsAsync<InvalidOperationException>(() => ledger.ConfirmAsync(id, new("{}"), ct).AsTask());
        await Assert.ThrowsAsync<InvalidOperationException>(() => ledger.MarkOutcomeUnknownAsync(id, "late", ct).AsTask());
        await Assert.ThrowsAsync<InvalidOperationException>(() => settlement.FailAsync(id, new("late"), 1, ct).AsTask());
        await Assert.ThrowsAsync<InvalidOperationException>(() => settlement.ConfirmAsync(id, new("{}"), 1, ct).AsTask());
        await Assert.ThrowsAsync<InvalidOperationException>(() => settlement.MarkOutcomeUnknownAsync(id, "late", 1, ct).AsTask());
        Assert.Equal(second, await store.GetEffectAsync(id, ct));

        var unknown = await settlement.MarkOutcomeUnknownAsync(id, "second timeout", second.Attempts, ct);
        await Assert.ThrowsAsync<InvalidOperationException>(() => ledger.ConfirmAsync(id, new("{}"), ct).AsTask());
        await Assert.ThrowsAsync<InvalidOperationException>(() => ledger.FailAsync(id, new("late"), ct).AsTask());
        await Assert.ThrowsAsync<InvalidOperationException>(() => retry.AuthorizeDispatchRetryAsync(id, 1, term, ct).AsTask());
        await Assert.ThrowsAsync<InvalidOperationException>(() => retry.AuthorizeDispatchRetryAsync(id, term, ct).AsTask());
        await Assert.ThrowsAsync<InvalidOperationException>(() => settlement.FailAsync(id, new("late"), 1, ct).AsTask());
        Assert.Equal(unknown, await store.GetEffectAsync(id, ct));
        var third = await retry.AuthorizeDispatchRetryAsync(id, unknown.Attempts, term, ct);
        Assert.Equal(3, third.Attempts);
        await Assert.ThrowsAsync<InvalidOperationException>(() => settlement.FailAsync(id, new("late"), 1, ct).AsTask());
        Assert.Equal(third, await store.GetEffectAsync(id, ct));
        Assert.Equal(EffectState.Confirmed, (await settlement.ConfirmAsync(id, new("{}"), third.Attempts, ct)).EffectState);
    }
}
