using System.Text.Json;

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
        (HasAttachments || !Text.AsSpan().Trim().Equals("/compact", StringComparison.OrdinalIgnoreCase));

    internal string Label => Kind switch
    {
        HandoffItemKind.User => "user",
        HandoffItemKind.Assistant => "assistant",
        HandoffItemKind.ProposedPlan => "proposed_plan",
        HandoffItemKind.Error => "error",
        HandoffItemKind.CommandExecution => "command_execution",
        HandoffItemKind.FileChange => "file_change",
        HandoffItemKind.RunInterruptResult => "run_interrupt_result",
        HandoffItemKind.Checkpoint => "checkpoint",
        HandoffItemKind.Activity => "activity",
        _ => JsonNamingPolicy.SnakeCaseLower.ConvertName(Kind.ToString())
    };

    internal string SummaryPrefix => Kind switch
    {
        HandoffItemKind.User => "\n- user: ",
        HandoffItemKind.Assistant => "\n- assistant: ",
        HandoffItemKind.ProposedPlan => "\n- proposed_plan: ",
        HandoffItemKind.Error => "\n- error: ",
        HandoffItemKind.CommandExecution => "\n- command_execution: ",
        HandoffItemKind.FileChange => "\n- file_change: ",
        HandoffItemKind.RunInterruptResult => "\n- run_interrupt_result: ",
        HandoffItemKind.Checkpoint => "\n- checkpoint: ",
        HandoffItemKind.Activity => "\n- activity: ",
        _ => $"\n- {Label}: "
    };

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
    private const int MaxSummaryBodyChars = 240;

    private long? LowerBound()
    {
        var after = Strategy switch
        {
            HandoffStrategy.DeltaSinceTargetLastSeen or HandoffStrategy.SideChatDigest => TargetLastSeenOrdinal,
            HandoffStrategy.ForkDeltaSummary => ForkOrdinal,
            _ => null
        };
        if (ContextBoundaryOrdinal is null) return after;
        if (after is null) return ContextBoundaryOrdinal;
        return Math.Max(ContextBoundaryOrdinal.Value, after.Value);
    }

    private static bool IsEligible(HandoffItem item, long? minOrdinalExclusive) =>
        item.Authorized && !item.Scheduled && !item.FreshRun &&
        (minOrdinalExclusive is null || item.RunOrdinal > minOrdinalExclusive.Value);

    private bool IsEligibleInOrder(long? minOrdinal)
    {
        bool hasPrev = false;
        long prevOrdinal = 0;
        for (int i = 0; i < Items.Count; i++)
        {
            var item = Items[i];
            if (!IsEligible(item, minOrdinal))
                continue;
            if (hasPrev && item.RunOrdinal < prevOrdinal)
                return false;
            prevOrdinal = item.RunOrdinal;
            hasPrev = true;
        }
        return true;
    }

    private static void StableSortByOrdinal(List<HandoffItem> list)
    {
        var indexed = new (HandoffItem Item, int Index)[list.Count];
        for (int i = 0; i < list.Count; i++)
            indexed[i] = (list[i], i);
        Array.Sort(indexed, static (a, b) =>
        {
            int cmp = a.Item.RunOrdinal.CompareTo(b.Item.RunOrdinal);
            return cmp != 0 ? cmp : a.Index.CompareTo(b.Index);
        });
        for (int i = 0; i < indexed.Length; i++)
            list[i] = indexed[i].Item;
    }

    internal List<HandoffItem> EligibleItems()
    {
        var minOrdinal = LowerBound();
        var eligible = new List<HandoffItem>(Items.Count);
        bool sorted = true;
        long prevOrdinal = 0;
        for (int i = 0; i < Items.Count; i++)
        {
            var item = Items[i];
            if (!IsEligible(item, minOrdinal))
                continue;
            if (eligible.Count > 0 && item.RunOrdinal < prevOrdinal)
                sorted = false;
            prevOrdinal = item.RunOrdinal;
            eligible.Add(item);
        }
        if (!sorted)
            StableSortByOrdinal(eligible);
        return eligible;
    }

    // For recovery the caller supplies the current authorization and clear boundary in this snapshot.
    public HandoffItem? FindRecoverableItem(string itemId)
    {
        var minOrdinal = LowerBound();
        HandoffItem? best = null;
        for (int i = 0; i < Items.Count; i++)
        {
            var item = Items[i];
            if (item.ItemId != itemId || !IsEligible(item, minOrdinal))
                continue;
            if (best is null || item.RunOrdinal < best.RunOrdinal)
                best = item;
        }
        return best;
    }

    // Manual imports keep this bounded display summary alongside the intact, budgeted history.
    public string BuildSummary()
    {
        var minOrdinal = LowerBound();
        if (IsEligibleInOrder(minOrdinal))
            return BuildSummaryFromOrdered(Items, filterEligible: true, minOrdinal);
        return BuildSummaryFromOrdered(EligibleItems(), filterEligible: false, minOrdinal: null);
    }

    internal string BuildSummary(IReadOnlyList<HandoffItem> items) =>
        BuildSummaryFromOrdered(items, filterEligible: false, minOrdinal: null);

    private string BuildSummaryFromOrdered(IReadOnlyList<HandoffItem> items, bool filterEligible, long? minOrdinal)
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

        var segments = new List<(string Prefix, string Body)>();
        const string truncated = "\n- Earlier items truncated.";
        int bodyChars = 0;

        for (int i = items.Count - 1; i >= 0; i--)
        {
            var item = items[i];
            if (filterEligible && !IsEligible(item, minOrdinal)) continue;
            if (manual && item.Kind is not (HandoffItemKind.User or HandoffItemKind.Assistant)) continue;
            var prefix = item.SummaryPrefix;
            var body = manual ? item.Text : NormalizeSummaryBody(item.Text);
            body = SlashCommandQuoter.Quote(body);
            if (prefix.Length + body.Length > remaining)
            {
                if (manual && remaining > prefix.Length + 4)
                {
                    var tail = HandoffBudgetCalculator.Tail(body, remaining - prefix.Length - 4);
                    var truncatedPrefix = prefix + "... ";
                    segments.Add((truncatedPrefix, tail));
                    bodyChars += truncatedPrefix.Length + tail.Length;
                }
                else if (remaining >= truncated.Length)
                {
                    segments.Add((truncated, string.Empty));
                    bodyChars += truncated.Length;
                }
                break;
            }
            segments.Add((prefix, body));
            bodyChars += prefix.Length + body.Length;
            remaining -= prefix.Length + body.Length;
        }

        int totalLength = header.Length + bodyChars + footer.Length;
        return string.Create(totalLength, (header, segments, footer), static (dest, state) =>
        {
            var (hdr, segs, ftr) = state;
            int pos = 0;
            hdr.AsSpan().CopyTo(dest.Slice(pos));
            pos += hdr.Length;
            for (int i = segs.Count - 1; i >= 0; i--)
            {
                var (p, b) = segs[i];
                p.AsSpan().CopyTo(dest.Slice(pos));
                pos += p.Length;
                if (b.Length > 0)
                {
                    b.AsSpan().CopyTo(dest.Slice(pos));
                    pos += b.Length;
                }
            }
            ftr.AsSpan().CopyTo(dest.Slice(pos));
        });
    }

    private static string NormalizeSummaryBody(string text)
    {
        var span = text.AsSpan();
        if (span.Length == 0)
            return text;

        // Fast path: already trimmed, single-ASCII-space normalized, and within the 240-char cap.
        if (span.Length <= MaxSummaryBodyChars && !char.IsWhiteSpace(span[0]) && !char.IsWhiteSpace(span[^1]))
        {
            bool alreadyNormalized = true;
            bool prevSpace = false;
            for (int i = 0; i < span.Length; i++)
            {
                char c = span[i];
                if (c == ' ')
                {
                    if (prevSpace)
                    {
                        alreadyNormalized = false;
                        break;
                    }
                    prevSpace = true;
                }
                else if (char.IsWhiteSpace(c))
                {
                    alreadyNormalized = false;
                    break;
                }
                else
                {
                    prevSpace = false;
                }
            }
            if (alreadyNormalized)
                return text;
        }

        Span<char> buffer = stackalloc char[MaxSummaryBodyChars];
        int idx = 0;
        while (idx < span.Length && char.IsWhiteSpace(span[idx]))
            idx++;
        if (idx == span.Length)
            return string.Empty;

        int outLen = 0;
        bool pendingSpace = false;
        for (; idx < span.Length; idx++)
        {
            char c = span[idx];
            if (char.IsWhiteSpace(c))
            {
                pendingSpace = true;
                continue;
            }

            if (pendingSpace)
            {
                if (outLen >= MaxSummaryBodyChars)
                    return TruncateNormalized(buffer);
                buffer[outLen++] = ' ';
                pendingSpace = false;
            }

            if (outLen >= MaxSummaryBodyChars)
                return TruncateNormalized(buffer);
            buffer[outLen++] = c;
        }

        return new string(buffer.Slice(0, outLen));
    }

    private static string TruncateNormalized(ReadOnlySpan<char> normalized240)
    {
        int end = char.IsHighSurrogate(normalized240[236]) ? 236 : 237;
        return string.Concat(normalized240.Slice(0, end), "...");
    }
}
