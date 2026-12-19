using System.Text.Json.Nodes;
using static Noe.Compaction.Claude.TranscriptFailure;
using static Noe.Compaction.Claude.ClaudeRow;

namespace Noe.Compaction.Claude;

public sealed record ClaudeTail(
    Guid[] ActiveChainTailUuids, Guid[] TailSourceUuids, Guid[]? RetainedSourceUuids, Guid CopyHeadUuid);

internal sealed partial class ClaudeTranscript
{
    public List<ClaudeRow> ForkRows(ClaudeRow cut) =>
        Expand(Chain.TakeWhile(r => r != cut).Append(cut).ToList(), Chain[0].Index, cut.Index);

    public (ClaudeTail Plan, List<ClaudeRow> Rows) Tail(Guid cut, Guid? cursor, ClaudeTranscript copy)
    {
        int at = Chain.FindIndex(r => r.Id == cut);
        Require(at >= 0 && !Rows.Skip(Chain[at].Index + 1).Any(r => r.IsBoundary || r.IsSummary),
            FallbackReason.CutNotOnActiveChain);
        var chain = Chain.Skip(at + 1).ToList();
        var tail = Expand(chain, Chain[at].Index + 1, Rows.Count - 1);
        Require(cursor == null || Chain.Concat(tail).Any(r => r.Id == cursor), FallbackReason.SettledCursorNotFound);
        var ids = tail.Select(r => r.Id).ToArray();
        return (new ClaudeTail(chain.Select(r => r.Id).ToArray(), ids, copy.Retained(ids), copy.Chain[^1].Id), tail);
    }

    // Unknown preservation bounds require the conservative attachment budget.
    private Guid[]? Retained(Guid[] tail)
    {
        var boundary = ParseRowObject(Chain.Last(r => r.IsBoundary));
        var metadata = boundary["compactMetadata"]!;
        var preserved = metadata["preservedMessages"];
        var ids = preserved?["allUuids"] ?? preserved?["uuids"];
        if (ids is null)
            return preserved != null || metadata["preservedSegment"] != null ? null : tail;
        var keep = ids.AsArray().Select(Uuid).ToHashSet();
        var from = new List<Guid>(keep.Count);
        foreach (var r in Rows)
        {
            if (!keep.Contains(r.Id))
                continue;
            if (r.ForkedFromMessageUuid is not { } original)
                return null;
            from.Add(original);
        }
        return from.Count == keep.Count ? [.. from, .. tail] : null;
    }

    private sealed class Siblings
    {
        public List<ClaudeRow> Calls { get; } = [];
        public List<ClaudeRow> Direct { get; } = [];
        public List<ClaudeRow> Linked { get; } = [];
    }

    // A Claude message can span several assistant rows. The last active row of each
    // message anchors its sibling calls, then the direct and still-unanswered linked results.
    private List<ClaudeRow> Expand(List<ClaudeRow> chain, int first, int last)
    {
        var active = chain.ToHashSet();
        var anchors = chain.Where(r => r.MessageId != null).GroupBy(r => r.MessageId!)
            .ToDictionary(g => g.Key, g => g.Last());
        var window = Rows.Skip(first).Take(last - first + 1).Where(r => r.IsChain).ToList();
        var assistants = window.Where(r => r.MessageId != null).ToDictionary(r => r.Id);
        var owners = new Dictionary<string, string>();
        foreach (var row in assistants.Values)
            foreach (var call in row.Calls)
                Require(owners.TryAdd(call, row.MessageId!));

        var groups = new Dictionary<ClaudeRow, Siblings>();
        foreach (var row in window)
        {
            Require(row.Type != "attachment", FallbackReason.UnplaceableOffChainEntry);
            if (active.Contains(row))
                continue;
            assistants.TryGetValue(row.Parent ?? Guid.Empty, out var parent);
            var message = row.MessageId ?? parent?.MessageId;
            if (message == null && row.Results.Count > 0)
                message = owners.GetValueOrDefault(row.Results[0]);
            if (message == null || !anchors.TryGetValue(message, out var anchor) ||
                (row.MessageId == null && row.Results.Count == 0) ||
                row.Results.Any(id => owners.GetValueOrDefault(id) != message))
                throw new TranscriptFailure(FallbackReason.UnplaceableOffChainEntry);

            if (!groups.TryGetValue(anchor, out var group))
                groups[anchor] = group = new Siblings();
            if (row.MessageId != null)
                group.Calls.Add(row);
            else if (parent != null)
                group.Direct.Add(row);
            else
                group.Linked.Add(row);
        }

        var answered = chain.SelectMany(r => r.Results).ToHashSet();
        var ordered = new List<ClaudeRow>();
        foreach (var row in chain)
        {
            ordered.Add(row);
            if (!groups.TryGetValue(row, out var group))
                continue;
            ordered.AddRange(group.Calls.OrderBy(GetTimestamp, StringComparer.Ordinal));
            var results = group.Direct.OrderBy(r => assistants[r.Parent!.Value].Index).ToList();
            answered.UnionWith(results.SelectMany(r => r.Results));
            foreach (var linked in group.Linked)
            {
                if (linked.Results.All(answered.Contains))
                    continue;
                answered.UnionWith(linked.Results);
                results.Add(linked);
            }
            ordered.AddRange(results.OrderBy(GetTimestamp, StringComparer.Ordinal));
        }

        var pending = new HashSet<string>();
        foreach (var row in ordered)
        {
            pending.UnionWith(row.Calls);
            foreach (var result in row.Results)
                Require(pending.Remove(result), FallbackReason.ToolResultWithoutCall);
        }
        Require(pending.Count == 0, FallbackReason.UnansweredToolUseInTail);
        return ordered;
    }

    public IEnumerable<JsonObject> Rechain(List<ClaudeRow> rows, Guid sourceId, Guid copyId,
        Func<Guid> generate, ClaudeTranscript? copy = null)
    {
        var reserved = Rows.Concat(copy?.Rows ?? []).Select(r => r.Id).ToHashSet();
        var mapped = new Dictionary<Guid, Guid>();
        Guid? parent = copy?.Chain[^1].Id;
        foreach (var row in rows)
        {
            var id = generate();
            Require(id.Version == 4 && reserved.Add(id));
            var data = ParseRowObject(row);
            data["uuid"] = id.ToString();
            data["parentUuid"] = parent?.ToString();
            data["sessionId"] = copyId.ToString();
            data["forkedFrom"] = new JsonObject { ["sessionId"] = sourceId.ToString(), ["messageUuid"] = row.Id.ToString() };
            data.Remove("logicalParentUuid");
            if (data.Remove("sourceToolAssistantUUID", out var assistant) && mapped.TryGetValue(Uuid(assistant), out var tool))
                data["sourceToolAssistantUUID"] = tool.ToString();
            if (copy == null && row.HasBackgroundTaskId)
                Detach(data, sourceId);
            mapped.Add(row.Id, id);
            parent = id;
            yield return data;
        }
        if (rows.Count > 0 && copy?.Rows.Any(r => r.Type == "last-prompt") == true)
            yield return new JsonObject { ["type"] = "last-prompt", ["leafUuid"] = parent.ToString(), ["sessionId"] = copyId.ToString() };
    }

    public static bool Detach(JsonObject data, Guid sourceId) =>
        Text(data, "type") == "user" && Text(data["forkedFrom"], "sessionId") == sourceId.ToString() &&
        data["toolUseResult"] is JsonObject result && result.Remove("backgroundTaskId");
}
