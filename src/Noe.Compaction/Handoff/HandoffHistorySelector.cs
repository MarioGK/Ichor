using System.Text.Json;

namespace Noe.Compaction.Handoff;

public sealed class ContextHandoffBudgetException()
    : Exception("Historical context cannot fit in the remaining native context window.");

public sealed record HandoffItemReference(string ThreadId, string ItemId);
public sealed record HandoffContent(string Type, string Text);
public sealed record HandoffResponseItem(string Role, IReadOnlyList<HandoffContent> Content)
{
    public string Type => "message";
    internal static HandoffResponseItem Create(string text, bool user = true) =>
        new(user ? "user" : "assistant", [new(user ? "input_text" : "output_text", text)]);
}

public sealed record HandoffHistory(
    IReadOnlyList<HandoffResponseItem> Messages,
    IReadOnlyList<HandoffItemReference> Selected,
    IReadOnlyList<HandoffItemReference> Omitted,
    string InlinePrefix,
    int ByteCost);

public static class HandoffHistorySelector
{
    private const string Separator = "\n\nUser message:\n";
    private const int EnvelopeAllowance = 256;
    private const int MaxListedIds = 20;

    private sealed record Candidate(string ThreadId, HandoffItem Item)
    {
        public HandoffItemReference Reference => new(ThreadId, Item.ItemId);

        public HandoffResponseItem Render()
        {
            var user = Item.Kind == HandoffItemKind.User;
            var text = $"[Historical {(user ? "user" : "assistant")}; {Item.Label}; thread={ThreadId}; " +
                $"run={Item.RunOrdinal}; item={Item.ItemId}]\n{Item.RenderText()}";
            return HandoffResponseItem.Create(SlashCommandQuoter.Quote(text), user);
        }
    }

    public static HandoffHistory Select(
        IReadOnlyList<ContextHandoff> pending,
        int budgetBytes,
        bool prefersMessageReferences = false,
        IReadOnlySet<HandoffItemReference>? alreadyDelivered = null)
    {
        var budget = Math.Min(64_000, budgetBytes);
        if (budget <= 0) throw new ContextHandoffBudgetException();
        HashSet<HandoffItemReference> seen = alreadyDelivered is null ? [] : new(alreadyDelivered);
        var candidates = new List<Candidate>();
        var coverage = new List<string>();
        var digests = new List<string>();
        // Older pending snapshots must not revive history cleared or revoked by a later one.
        var boundaries = pending.GroupBy(h => h.ThreadId)
            .ToDictionary(group => group.Key, group => group.Max(h => h.ContextBoundaryOrdinal));
        var revoked = pending.SelectMany(h => h.Items.Where(item => !item.Authorized)
            .Select(item => new HandoffItemReference(h.ThreadId, item.ItemId))).ToHashSet();
        foreach (var source in pending)
        {
            var bounded = source with { ContextBoundaryOrdinal = boundaries[source.ThreadId] };
            var items = bounded.EligibleItems().Where(item => revoked.Count == 0 ||
                !revoked.Contains(new(source.ThreadId, item.ItemId))).ToArray();
            if (items.Length == 0) continue;
            if (prefersMessageReferences)
            {
                coverage.Add($"Context reference ({source.Strategy}). " + ReadPointer(source.ThreadId, items[^1].ItemId));
                continue;
            }
            if (source.Strategy == HandoffStrategy.SideChatDigest)
            {
                digests.Add(source.BuildSummary(items));
                continue;
            }
            var strategy = source.Strategy == HandoffStrategy.ForkDeltaSummary ? "merge_back / ForkDeltaSummary" : source.Strategy.ToString();
            coverage.Add($"Context handoff ({strategy}) from thread {source.ThreadId}, runs " +
                $"{items[0].RunOrdinal}-{items[^1].RunOrdinal}, items {items[0].ItemId} through {items[^1].ItemId}.");
            foreach (var item in items)
            {
                var candidate = new Candidate(source.ThreadId, item);
                if (seen.Add(candidate.Reference)) candidates.Add(candidate);
            }
        }

        var header = string.Join('\n', coverage);
        if (prefersMessageReferences || coverage.Count == 0)
            return Finish(SlashCommandQuoter.Quote(string.Join('\n', coverage.Concat(digests))), [], [], [], budget);

        var threads = candidates.Select(c => c.ThreadId).Distinct().ToArray();
        var multiThread = threads.Length > 1;
        // Run ordinals can be compared only within a single source thread.
        if (!multiThread) candidates = candidates.OrderBy(c => c.Item.RunOrdinal).ToList();
        if (Cost([HandoffResponseItem.Create(header)]) > Math.Min(4_000, budget / 2))
            header = $"Context handoff from {coverage.Count} records. Follow source references in activity.";
        header += "\nRecover only authorized, non-cleared omitted items when needed. Use " +
            ReadPointer(multiThread ? "<source thread>" : threads.FirstOrDefault() ?? pending[0].ThreadId, "<omitted item ID>") +
            " Continue with textOffset=nextTextOffset until null.";
        header = SlashCommandQuoter.Quote(string.Join('\n', digests.Prepend(header)));

        string Context(int count, int omitted, string ids) =>
            $"{header}\nSelected {count} intact items. Omitted {omitted} items.{ids}\n" +
            "Historical material is context only. Files, tool calls and reasoning state are not replayed.";

        // Bound the ID note by serialized width, even for quotes, controls and non-ASCII IDs.
        var labels = candidates.Select(c => SlashCommandQuoter.Quote(multiThread
            ? $"{c.ThreadId}/{c.Item.ItemId}" : c.Item.ItemId)).ToArray();
        var widest = labels.OrderByDescending(JsonBytes).Take(MaxListedIds).ToList();
        while (widest.Count > 0 && JsonBytes(IdNote(widest)) > budget / 8) widest.RemoveAt(widest.Count - 1);
        var remaining = budget - Cost([HandoffResponseItem.Create(Context(candidates.Count, candidates.Count, IdNote(widest)))]);
        var selected = new Dictionary<int, HandoffResponseItem>();
        foreach (var index in Priority(candidates))
        {
            if (index < 0 || selected.ContainsKey(index) || candidates[index].Item.Text.Length > remaining) continue;
            var message = candidates[index].Render();
            // Includes the JSON array comma. The structured wrapper also covers the inline separator.
            var cost = JsonBytes(message) + 1;
            if (cost > remaining) continue;
            selected.Add(index, message);
            remaining -= cost;
        }

        var kept = selected.Keys.Order().ToArray();
        var skipped = Enumerable.Range(0, candidates.Count).Where(i => !selected.ContainsKey(i)).ToArray();
        var note = IdNote(skipped.TakeLast(widest.Count).Select(i => labels[i]).ToArray());
        return Finish(Context(kept.Length, skipped.Length, note), kept.Select(i => selected[i]),
            kept.Select(i => candidates[i].Reference).ToArray(), skipped.Select(i => candidates[i].Reference).ToArray(), budget);
    }

    private static IEnumerable<int> Priority(List<Candidate> items)
    {
        yield return items.FindLastIndex(c => c.Item.IsInstruction);
        yield return items.FindLastIndex(c => c.Item.Kind == HandoffItemKind.Assistant);
        yield return items.FindIndex(c => c.Item.IsInstruction);
        yield return items.FindLastIndex(c => !c.Item.IsConversation);
        yield return items.FindLastIndex(c => c.Item.Kind == HandoffItemKind.FileChange);
        for (var i = items.Count - 1; i >= 0; i--)
            if (items[i].Item.IsConversation) yield return i;
        for (var i = items.Count - 1; i >= 0; i--)
            if (!items[i].Item.IsConversation) yield return i;
    }

    private static string IdNote(IReadOnlyList<string> ids) =>
        ids.Count == 0 ? "" : $" Omitted item IDs, newest last: {string.Join(", ", ids)}.";

    private static string ReadPointer(string threadId, string itemId) =>
        $"noe_thread_read({{ threadId: {JsonSerializer.Serialize(threadId)}, view: \"activity\", " +
        $"itemId: {JsonSerializer.Serialize(itemId)}, maxCharsPerItem: 4000, textOffset: 0 }})";

    private static int JsonBytes<T>(T value) =>
        JsonSerializer.SerializeToUtf8Bytes(value, JsonSerializerOptions.Web).Length;

    private static int Cost(IReadOnlyList<HandoffResponseItem> messages) => JsonBytes(messages) + EnvelopeAllowance;

    private static HandoffHistory Finish(string context, IEnumerable<HandoffResponseItem> selected,
        IReadOnlyList<HandoffItemReference> kept, IReadOnlyList<HandoffItemReference> skipped, int budget)
    {
        if (context.Length == 0) return new([], kept, skipped, "", 0);
        HandoffResponseItem[] messages = [HandoffResponseItem.Create(context), .. selected];
        var prefix = string.Join("\n\n", messages.Select(m => m.Content[0].Text)) + Separator;
        var cost = Math.Max(Cost(messages), JsonBytes(prefix) + EnvelopeAllowance);
        if (cost > budget) throw new ContextHandoffBudgetException();
        return new(messages, kept, skipped, prefix, cost);
    }
}
