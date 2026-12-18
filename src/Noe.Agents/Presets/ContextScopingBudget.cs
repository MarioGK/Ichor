using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Noe.Agents.Presets;

/// <summary>One earlier result or document a specialist reads, by name.</summary>
public sealed record ContextRead(string Name, string Content);

/// <summary>The reads that fit the budget, oldest first, and what was dropped or truncated to fit.</summary>
public sealed record ScopedContext(
    IReadOnlyList<ContextRead> Kept,
    IReadOnlyList<string> Dropped,
    IReadOnlyList<string> Truncated,
    int TotalBytes)
{
    /// <summary>Renders the kept reads for a prompt and names every dropped or truncated block.</summary>
    public string Render()
    {
        if (Kept.Count == 0 && Dropped.Count == 0) return "";
        var text = new StringBuilder("Context reads (oldest first):\n");
        foreach (var read in Kept)
            text.Append("### ").Append(read.Name).Append('\n').Append(read.Content.TrimEnd()).Append("\n\n");
        if (Truncated.Count > 0)
            text.Append("Truncated to their end: ").Append(string.Join(", ", Truncated)).Append(".\n");
        if (Dropped.Count > 0)
            text.Append("Dropped for budget (oldest first): ").Append(string.Join(", ", Dropped)).Append(".\n");
        return text.ToString().TrimEnd() + "\n";
    }
}

/// <summary>
/// Bounds what earlier blocks contribute to a prompt. Every string field is tail-truncated (its end is kept,
/// where tools report what failed) to <see cref="FieldLimitBytes"/>; all reads together are held to
/// <see cref="TotalLimitBytes"/> by dropping the oldest reads first and naming them.
/// </summary>
public sealed class ContextScopingBudget
{
    public const int DefaultFieldLimitBytes = 8 * 1024;
    public const int DefaultTotalLimitBytes = 24 * 1024;
    public const string Ellipsis = "…";

    private static readonly int EllipsisBytes = Encoding.UTF8.GetByteCount(Ellipsis);

    private static readonly JsonSerializerOptions JsonWrite = new()
    {
        Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
    };

    public ContextScopingBudget(int fieldLimitBytes = DefaultFieldLimitBytes, int totalLimitBytes = DefaultTotalLimitBytes)
    {
        ArgumentOutOfRangeException.ThrowIfLessThan(fieldLimitBytes, EllipsisBytes + 1);
        ArgumentOutOfRangeException.ThrowIfLessThan(totalLimitBytes, fieldLimitBytes);
        FieldLimitBytes = fieldLimitBytes;
        TotalLimitBytes = totalLimitBytes;
    }

    public static ContextScopingBudget Default { get; } = new();

    public int FieldLimitBytes { get; }
    public int TotalLimitBytes { get; }

    /// <summary>Keeps the end of <paramref name="value"/> within <paramref name="limitBytes"/> UTF-8 bytes, prefixed by an ellipsis.</summary>
    public static string TruncateTail(string value, int limitBytes)
    {
        ArgumentNullException.ThrowIfNull(value);
        if (Encoding.UTF8.GetByteCount(value) <= limitBytes) return value;
        if (limitBytes <= EllipsisBytes) return "";
        var budget = limitBytes - EllipsisBytes;
        var start = value.Length;
        var used = 0;
        while (start > 0)
        {
            var from = start - 1;
            if (char.IsLowSurrogate(value[from]) && from > 0 && char.IsHighSurrogate(value[from - 1])) from--;
            var bytes = Encoding.UTF8.GetByteCount(value.AsSpan(from, start - from));
            if (used + bytes > budget) break;
            used += bytes;
            start = from;
        }
        return Ellipsis + value[start..];
    }

    /// <summary>Tail-truncates one string field to the field limit.</summary>
    public string TruncateField(string value) => TruncateTail(value, FieldLimitBytes);

    /// <summary>
    /// Tail-truncates every string field of a JSON object or array; any other content is one string field.
    /// </summary>
    public string TruncateFields(string content, out bool truncated)
    {
        ArgumentNullException.ThrowIfNull(content);
        var trimmed = content.TrimStart();
        if (trimmed.StartsWith('{') || trimmed.StartsWith('['))
        {
            JsonNode? node = null;
            try { node = JsonNode.Parse(content); }
            catch (JsonException) { }
            if (node is not null)
            {
                var cut = false;
                var result = Cut(node, ref cut);
                truncated = cut;
                return cut ? result!.ToJsonString(JsonWrite) : content;
            }
        }
        var field = TruncateField(content);
        truncated = !ReferenceEquals(field, content);
        return field;
    }

    /// <summary>
    /// Scopes reads (oldest first) to the budget: fields are truncated, then the oldest reads are dropped until the
    /// total fits. A single read that alone exceeds the total is tail-truncated to fit.
    /// </summary>
    public ScopedContext Scope(IEnumerable<ContextRead> readsOldestFirst)
    {
        ArgumentNullException.ThrowIfNull(readsOldestFirst);
        var kept = new List<ContextRead>();
        var truncated = new List<string>();
        foreach (var read in readsOldestFirst)
        {
            var content = TruncateFields(read.Content, out var cut);
            if (cut) truncated.Add(read.Name);
            kept.Add(read with { Content = content });
        }

        var sizes = kept.Select(Size).ToList();
        var total = sizes.Sum();
        var dropped = new List<string>();
        while (total > TotalLimitBytes && kept.Count > 1)
        {
            dropped.Add(kept[0].Name);
            truncated.Remove(kept[0].Name);
            total -= sizes[0];
            kept.RemoveAt(0);
            sizes.RemoveAt(0);
        }
        if (total > TotalLimitBytes && kept.Count == 1)
        {
            var only = kept[0];
            var room = Math.Max(0, TotalLimitBytes - Encoding.UTF8.GetByteCount(only.Name));
            kept[0] = only with { Content = TruncateTail(only.Content, room) };
            if (!truncated.Contains(only.Name)) truncated.Add(only.Name);
            total = Size(kept[0]);
        }
        return new ScopedContext(kept, dropped, truncated, total);
    }

    private static int Size(ContextRead read) =>
        Encoding.UTF8.GetByteCount(read.Name) + Encoding.UTF8.GetByteCount(read.Content);

    private JsonNode? Cut(JsonNode? node, ref bool cut)
    {
        switch (node)
        {
            case JsonObject fields:
                var copy = new JsonObject();
                foreach (var (key, value) in fields) copy[key] = Cut(value, ref cut);
                return copy;
            case JsonArray items:
                var list = new JsonArray();
                foreach (var item in items) list.Add(Cut(item, ref cut));
                return list;
            case JsonValue value when value.GetValueKind() == JsonValueKind.String:
                var text = value.GetValue<string>();
                var shortened = TruncateField(text);
                if (ReferenceEquals(shortened, text)) return value.DeepClone();
                cut = true;
                return JsonValue.Create(shortened);
            default:
                return node?.DeepClone();
        }
    }
}

/// <summary>
/// Prompt snippets for back-edges: the specialist sending work back states the <c>problem</c>; the specialist
/// that dealt with it states what the problem actually was and its <c>fault</c> (<c>work|check|environment</c>).
/// </summary>
public static class BackEdgePrompts
{
    public const int ProblemMaxLength = 240;

    /// <summary>For a specialist that can send work back through <paramref name="backPorts"/>.</summary>
    public static string ProblemRequest(IEnumerable<string> backPorts)
    {
        ArgumentNullException.ThrowIfNull(backPorts);
        var named = string.Join(" or ", backPorts.Select(p => "`" + p + "`"));
        return named.Length == 0
            ? ""
            : $"When you choose {named}, the work goes back: add `\"problem\"` to the json block, one sentence stating what is wrong.\n";
    }

    /// <summary>For a specialist that just handled returned work.</summary>
    public const string ResolutionRequest =
        "Add to the json block `\"problem\"`, one sentence stating what the problem actually was, and `\"fault\"`, where it lay: "
        + "`work` (in the work), `check` (the check or review itself was wrong) or `environment` (the machine or something outside the work).\n";

    /// <summary>Why the work came back, placed before the task so it is not overlooked.</summary>
    public static string Incoming(string fromSpecialist, string port, string? problem, BackEdgeFault? fault = null)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(fromSpecialist);
        ArgumentException.ThrowIfNullOrWhiteSpace(port);
        var text = new StringBuilder()
            .Append("Returned by `").Append(fromSpecialist).Append("` via `").Append(port).Append('`');
        var line = OneLine(problem);
        text.Append(line.Length == 0 ? " without a stated problem.\n" : ": " + line + "\n");
        text.Append("Fix exactly this problem.");
        switch (fault)
        {
            case BackEdgeFault.Work:
                text.Append(" Reported fault: `work`; change the work.");
                break;
            case BackEdgeFault.Check:
                text.Append(" Reported fault: `check`; if the check or review is wrong, keep the work and say why in `problem` with `\"fault\": \"check\"`.");
                break;
            case BackEdgeFault.Environment:
                text.Append(" Reported fault: `environment`; do not change code to work around it. Take `blocked` with the evidence.");
                break;
        }
        return text.Append('\n').ToString();
    }

    /// <summary>One line, collapsed whitespace, at most <see cref="ProblemMaxLength"/> characters.</summary>
    public static string OneLine(string? problem)
    {
        var line = string.Join(' ', (problem ?? "").Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries));
        return line.Length <= ProblemMaxLength ? line : line[..(ProblemMaxLength - 1)] + ContextScopingBudget.Ellipsis;
    }

    public static bool TryParseFault(string? value, out BackEdgeFault fault)
    {
        switch (value)
        {
            case "work": fault = BackEdgeFault.Work; return true;
            case "check": fault = BackEdgeFault.Check; return true;
            case "environment": fault = BackEdgeFault.Environment; return true;
            default: fault = default; return false;
        }
    }

    public static string FaultName(BackEdgeFault fault) => fault switch
    {
        BackEdgeFault.Work => "work",
        BackEdgeFault.Check => "check",
        BackEdgeFault.Environment => "environment",
        _ => throw new ArgumentOutOfRangeException(nameof(fault)),
    };
}
