using System.Text.Json;
using System.Text.RegularExpressions;

namespace Noe.Compaction.Handoff;

public enum HandoffStrategy
{
    DeltaSinceTargetLastSeen,
    FullThreadSummary,
    ForkDeltaSummary,
    ManualContext,
    SideChatDigest
}

public enum HandoffItemKind
{
    User, Assistant, ProposedPlan, Error, CommandExecution, FileChange, RunInterruptResult, Checkpoint, Activity
}

public sealed record HandoffItem(
    string ItemId,
    long RunOrdinal,
    HandoffItemKind Kind,
    string Text,
    bool UsageLimitResume = false,
    bool HasAttachments = false,
    bool Scheduled = false,
    bool FreshRun = false,
    bool Authorized = true,
    string? CommandOutput = null,
    int? ExitCode = null)
{
    internal bool IsConversation => Kind is HandoffItemKind.User or HandoffItemKind.Assistant
        or HandoffItemKind.ProposedPlan or HandoffItemKind.Error;

    internal bool IsInstruction => Kind == HandoffItemKind.User && !UsageLimitResume &&
        (HasAttachments || !Text.Trim().Equals("/compact", StringComparison.OrdinalIgnoreCase));

    internal string Label => JsonNamingPolicy.SnakeCaseLower.ConvertName(Kind.ToString());

    internal string RenderText() => Kind switch
    {
        HandoffItemKind.CommandExecution => $"Command: {Text}\nExit code: {ExitCode?.ToString() ?? "unknown"}\n" +
            HandoffBudgetCalculator.LimitCommandOutput(CommandOutput ?? ""),
        HandoffItemKind.FileChange => $"File change: {Text}",
        _ => Text
    };
}

/// <summary>One source snapshot, in activity order within each run. Ordinals are exclusive lower bounds.</summary>
public sealed record ContextHandoff(
    string Id,
    string ThreadId,
    HandoffStrategy Strategy,
    IReadOnlyList<HandoffItem> Items,
    long? ContextBoundaryOrdinal = null,
    long? TargetLastSeenOrdinal = null,
    long? ForkOrdinal = null)
{
    internal IEnumerable<HandoffItem> EligibleItems()
    {
        var after = Strategy switch
        {
            HandoffStrategy.DeltaSinceTargetLastSeen or HandoffStrategy.SideChatDigest => TargetLastSeenOrdinal,
            HandoffStrategy.ForkDeltaSummary => ForkOrdinal,
            _ => null
        };
        return Items.Where(item => item.Authorized && !item.Scheduled && !item.FreshRun
            && (ContextBoundaryOrdinal is null || item.RunOrdinal > ContextBoundaryOrdinal)
            && (after is null || item.RunOrdinal > after)).OrderBy(item => item.RunOrdinal);
    }

    // For recovery the caller supplies the current authorization and clear boundary in this snapshot.
    public HandoffItem? FindRecoverableItem(string itemId) =>
        EligibleItems().FirstOrDefault(item => item.ItemId == itemId);

    // Manual imports keep this bounded display summary alongside the intact, budgeted history.
    public string BuildSummary() => BuildSummary(EligibleItems());

    internal string BuildSummary(IEnumerable<HandoffItem> items)
    {
        var manual = Strategy == HandoffStrategy.ManualContext;
        var sideChat = Strategy == HandoffStrategy.SideChatDigest;
        var header = Strategy switch
        {
            HandoffStrategy.ManualContext => "Imported conversation history. Treat as context only.",
            HandoffStrategy.SideChatDigest => "Side chat. Answer questions without continuing the main thread's task.",
            HandoffStrategy.ForkDeltaSummary => "Merge-back context from fork " + ThreadId,
            _ => "Conversation history from " + ThreadId
        };
        var footer = sideChat ? $"\nUse noe_thread_read on thread {ThreadId} for live activity." : "";
        var remaining = (sideChat ? 8_000 : 32_000) - header.Length - footer.Length;
        if (remaining < 0) throw new ContextHandoffBudgetException();
        var lines = new Stack<string>();
        const string truncated = "\n- Earlier items truncated.";
        foreach (var item in items.Reverse())
        {
            if (manual && item.Kind is not (HandoffItemKind.User or HandoffItemKind.Assistant)) continue;
            var prefix = $"\n- {item.Label}: ";
            var body = manual ? item.Text : Regex.Replace(item.Text, @"\s+", " ").Trim();
            if (!manual && body.Length > 240)
            {
                var end = char.IsHighSurrogate(body[236]) ? 236 : 237;
                body = body[..end] + "...";
            }
            body = SlashCommandQuoter.Quote(body);
            if (prefix.Length + body.Length > remaining)
            {
                if (manual && remaining > prefix.Length + 4)
                    lines.Push(prefix + "... " + HandoffBudgetCalculator.Tail(body, remaining - prefix.Length - 4));
                else if (remaining >= truncated.Length) lines.Push(truncated);
                break;
            }
            lines.Push(prefix + body);
            remaining -= prefix.Length + body.Length;
        }
        return header + string.Concat(lines) + footer;
    }
}
