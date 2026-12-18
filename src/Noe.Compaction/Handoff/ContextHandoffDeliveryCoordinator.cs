namespace Noe.Compaction.Handoff;

public sealed class HandoffDeliveryResult
{
    private readonly Func<HandoffDeliveryState, CancellationToken, Task>? _complete;

    internal HandoffDeliveryResult(string prompt, Func<HandoffDeliveryState, CancellationToken, Task>? complete = null)
    {
        Prompt = prompt;
        _complete = complete;
    }

    public string Prompt { get; }
    public bool IsInline => _complete is not null;

    public Task MarkDeliveredAsync(CancellationToken cancellationToken = default) =>
        _complete?.Invoke(HandoffDeliveryState.Inline, cancellationToken) ?? Task.CompletedTask;

    /// <summary>Only for a refusal proven to precede prompt consumption. Ambiguous failures stay Pending.</summary>
    public Task MarkConfirmedUnsentAsync(CancellationToken cancellationToken = default) =>
        _complete?.Invoke(HandoffDeliveryState.ConfirmedUnsent, cancellationToken) ?? Task.CompletedTask;
}

public sealed class ContextHandoffDeliveryCoordinator(IHandoffDeliveryStore store, HandoffBudgetCalculator? calculator = null)
{
    private readonly HandoffBudgetCalculator _calculator = calculator ?? new();

    /// <summary>Injection returns false only when unsupported. An exception leaves delivery uncertain.</summary>
    public async Task<HandoffDeliveryResult> DeliverAsync(
        string nativeThreadId,
        IReadOnlyList<ContextHandoff> handoffs,
        HandoffTurn turn,
        Func<IReadOnlyList<HandoffResponseItem>, CancellationToken, Task<bool>>? injectHistoryAsync = null,
        bool prefersMessageReferences = false,
        IReadOnlySet<HandoffItemReference>? alreadyDelivered = null,
        CancellationToken cancellationToken = default)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(nativeThreadId);
        var pending = new List<ContextHandoff>();
        foreach (var handoff in handoffs.DistinctBy(h => h.Id))
        {
            var record = await store.ReadAsync(nativeThreadId, handoff.Id, cancellationToken);
            if (record?.State == HandoffDeliveryState.Pending) throw new ContextHandoffDeliveryUncertainException();
            if (record is null || record.State == HandoffDeliveryState.ConfirmedUnsent) pending.Add(handoff);
        }

        var deferInline = SlashCommandQuoter.IsSlashCommand(turn.UserText);
        if (pending.Count == 0 || (deferInline && injectHistoryAsync is null)) return new(turn.UserText);

        HandoffHistory history;
        try
        {
            history = HandoffHistorySelector.Select(pending, _calculator.Calculate(turn), prefersMessageReferences, alreadyDelivered);
        }
        catch (ContextHandoffBudgetException) when (deferInline)
        {
            return new(turn.UserText);
        }
        if (history.Messages.Count == 0) return new(turn.UserText);

        var ids = pending.Select(h => h.Id).ToArray();
        var attempt = Guid.NewGuid();
        if (!await store.TryBeginAsync(nativeThreadId, ids, attempt, cancellationToken))
            throw new ContextHandoffDeliveryUncertainException();

        Task Complete(HandoffDeliveryState state, CancellationToken token) =>
            store.CompleteAsync(nativeThreadId, ids, attempt, state, token);

        if (injectHistoryAsync is not null && await injectHistoryAsync(history.Messages, cancellationToken))
        {
            await Complete(HandoffDeliveryState.Injected, CancellationToken.None);
            return new(turn.UserText);
        }
        if (deferInline)
        {
            await Complete(HandoffDeliveryState.ConfirmedUnsent, CancellationToken.None);
            return new(turn.UserText);
        }
        return new(history.InlinePrefix + turn.UserText, Complete);
    }
}
