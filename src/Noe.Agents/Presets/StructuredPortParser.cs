using System.Text;
using System.Text.Json;

namespace Noe.Agents.Presets;

/// <summary>What a specialist's reply amounts to.</summary>
public enum PortOutcome
{
    /// <summary>A trailing fenced <c>json</c> block names one of the specialist's ports.</summary>
    Port,

    /// <summary>No result block at all: the reply is a question for a human.</summary>
    AskingHuman,

    /// <summary>The reply attempted a result block that does not fit the contract. Internal only; never surfaced to the source.</summary>
    MalformedPort,
}

/// <summary>Where a back-edge problem lay, as the specialist that dealt with it reports.</summary>
public enum BackEdgeFault
{
    /// <summary>In the work itself.</summary>
    Work,

    /// <summary>The check or review that sent the work back was wrong.</summary>
    Check,

    /// <summary>The machine, tooling or something else outside the work.</summary>
    Environment,
}

/// <summary>The parsed result of a specialist reply.</summary>
public sealed record StructuredPortResult
{
    public required PortOutcome Outcome { get; init; }

    /// <summary>The chosen port, for <see cref="PortOutcome.Port"/>.</summary>
    public string? Port { get; init; }

    /// <summary>The result object's fields other than <c>port</c>, cloned so they outlive the parse.</summary>
    public IReadOnlyDictionary<string, JsonElement> Fields { get; init; } = new Dictionary<string, JsonElement>();

    /// <summary>The reply text before the result block (or the whole reply when there is none), trimmed.</summary>
    public string Prose { get; init; } = "";

    /// <summary>The question for a human, for <see cref="PortOutcome.AskingHuman"/>.</summary>
    public string? Question { get; init; }

    /// <summary>What is wrong with the result block, for re-prompting the specialist. Never sent to the source.</summary>
    public string? Hint { get; init; }

    /// <summary>Whether this outcome may be surfaced on the external source (issue or PR). Always false for malformed ports.</summary>
    public bool ToSource { get; init; }

    public string? Problem { get; init; }
    public BackEdgeFault? Fault { get; init; }
}

/// <summary>
/// Reads a specialist reply against its structured port contract: the reply ends with exactly one fenced
/// <c>json</c> block whose object names a declared <c>port</c> and only declared or reserved fields.
/// Format errors become <see cref="PortOutcome.MalformedPort"/> with a <see cref="StructuredPortResult.Hint"/>
/// and <c>ToSource = false</c>, so they are corrected internally and never leak to GitHub.
/// </summary>
public static class StructuredPortParser
{
    public const int MaxResultBlockBytes = 64 * 1024;

    private static readonly JsonDocumentOptions JsonOptions = new()
    {
        AllowTrailingCommas = false,
        CommentHandling = JsonCommentHandling.Disallow,
        MaxDepth = 32,
    };

    /// <param name="reply">The full reply text.</param>
    /// <param name="ports">The specialist's ports.</param>
    /// <param name="declaredOutputs">Output fields the specialist may return besides the reserved ones.</param>
    /// <param name="allowExternalQuestions">Whether a question may be surfaced on the external source.</param>
    public static StructuredPortResult Parse(
        string reply,
        IReadOnlyCollection<string> ports,
        IReadOnlyCollection<string>? declaredOutputs = null,
        bool allowExternalQuestions = false)
    {
        ArgumentNullException.ThrowIfNull(reply);
        ArgumentNullException.ThrowIfNull(ports);
        declaredOutputs ??= [];
        var portList = string.Join(", ", ports.Select(p => "`" + p + "`"));
        var text = reply.Replace("\r\n", "\n", StringComparison.Ordinal);
        if (string.IsNullOrWhiteSpace(text))
            return Malformed("", $"The reply was empty. End it with one fenced json block whose \"port\" is one of {portList}.");

        var lines = text.Split('\n');
        var block = FindLastJsonFence(lines);
        if (block is null)
        {
            var trimmed = text.Trim();
            // No json-labelled fence. Still a result attempt when it carries a "port" key in another shape.
            if (LooksLikeResult(trimmed))
                return Malformed(trimmed,
                    $"The result must be a fenced block labelled json (```json … ```) at the end of the reply, whose \"port\" is one of {portList}.");
            return new StructuredPortResult
            {
                Outcome = PortOutcome.AskingHuman,
                Prose = trimmed,
                Question = trimmed,
                ToSource = allowExternalQuestions,
            };
        }

        var (open, close) = block.Value;
        var prose = string.Join('\n', lines[..open]).Trim();
        var json = close < 0 ? string.Join('\n', lines[(open + 1)..]) : string.Join('\n', lines[(open + 1)..close]);
        if (close < 0)
            return Malformed(prose, "The json block is not closed with ```. End the reply with the closed block.");
        var after = string.Join('\n', lines[(close + 1)..]);
        if (!string.IsNullOrWhiteSpace(after))
        {
            // A json example in the middle of a question is not a result attempt.
            if (!json.Contains("\"port\"", StringComparison.Ordinal))
            {
                var whole = text.Trim();
                return new StructuredPortResult
                {
                    Outcome = PortOutcome.AskingHuman,
                    Prose = whole,
                    Question = whole,
                    ToSource = allowExternalQuestions,
                };
            }
            return Malformed(prose, "Nothing may follow the json result block. Move it to the very end of the reply.");
        }
        if (Encoding.UTF8.GetByteCount(json) > MaxResultBlockBytes)
            return Malformed(prose, $"The json result block exceeds {MaxResultBlockBytes / 1024} KiB. Keep long text out of it.");

        JsonDocument document;
        try
        {
            document = JsonDocument.Parse(json, JsonOptions);
        }
        catch (JsonException ex)
        {
            var where = ex.LineNumber is { } line ? $" (line {line + 1})" : "";
            return Malformed(prose, $"The json result block is not valid JSON{where}. Write one JSON object with \"port\": one of {portList}.");
        }

        using (document)
        {
            var root = document.RootElement;
            if (root.ValueKind != JsonValueKind.Object)
                return Malformed(prose, $"The json result block must be one JSON object with \"port\": one of {portList}.");

            var fields = new Dictionary<string, JsonElement>(StringComparer.Ordinal);
            string? port = null;
            string? problem = null;
            BackEdgeFault? fault = null;
            foreach (var property in root.EnumerateObject())
            {
                if (property.Name == "port" ? port is not null : fields.ContainsKey(property.Name))
                    return Malformed(prose, $"The field \"{property.Name}\" appears twice in the json result block.");
                switch (property.Name)
                {
                    case "port":
                        if (property.Value.ValueKind != JsonValueKind.String)
                            return Malformed(prose, $"\"port\" must be a string: one of {portList}.");
                        port = property.Value.GetString()!;
                        continue;
                    case "summary" or "question":
                        if (property.Value.ValueKind is not (JsonValueKind.String or JsonValueKind.Null))
                            return Malformed(prose, $"\"{property.Name}\" must be a string.");
                        break;
                    case "problem":
                        if (property.Value.ValueKind is not (JsonValueKind.String or JsonValueKind.Null))
                            return Malformed(prose, "\"problem\" must be one sentence as a string.");
                        problem = property.Value.GetString();
                        break;
                    case "fault":
                        if (property.Value.ValueKind == JsonValueKind.Null) break;
                        if (property.Value.ValueKind != JsonValueKind.String || !BackEdgePrompts.TryParseFault(property.Value.GetString(), out var parsed))
                            return Malformed(prose, "\"fault\" must be \"work\", \"check\" or \"environment\".");
                        fault = parsed;
                        break;
                    default:
                        if (!declaredOutputs.Contains(property.Name, StringComparer.Ordinal))
                        {
                            var allowed = declaredOutputs.Count == 0 ? "none" : string.Join(", ", declaredOutputs);
                            return Malformed(prose,
                                $"\"{property.Name}\" is not a declared output. Declared: {allowed}; also allowed: summary, problem, fault, question.");
                        }
                        break;
                }
                fields[property.Name] = property.Value.Clone();
            }

            if (port is null)
                return Malformed(prose, $"The json result block has no \"port\". Choose one of {portList}.");
            if (!ports.Contains(port, StringComparer.Ordinal))
                return Malformed(prose, $"\"{port}\" is not a port of this specialist. Choose one of {portList}.");

            return new StructuredPortResult
            {
                Outcome = PortOutcome.Port,
                Port = port,
                Fields = fields,
                Prose = prose,
                Problem = string.IsNullOrWhiteSpace(problem) ? null : problem.Trim(),
                Fault = fault,
                ToSource = false,
            };
        }
    }

    private static StructuredPortResult Malformed(string prose, string hint) => new()
    {
        Outcome = PortOutcome.MalformedPort,
        Prose = prose,
        Hint = hint,
        ToSource = false,
    };

    private static bool LooksLikeResult(string text) =>
        text.Contains("\"port\"", StringComparison.Ordinal)
        && (text.TrimEnd().EndsWith('}') || text.TrimEnd().EndsWith("```", StringComparison.Ordinal));

    // The last line that opens a ```json fence, and its closing fence (-1 when unterminated).
    private static (int Open, int Close)? FindLastJsonFence(string[] lines)
    {
        for (var i = lines.Length - 1; i >= 0; i--)
        {
            if (!IsJsonOpen(lines[i], out var ticks)) continue;
            for (var j = i + 1; j < lines.Length; j++)
            {
                var candidate = lines[j].Trim();
                if (candidate.Length >= ticks && candidate.All(c => c == '`')) return (i, j);
            }
            return (i, -1);
        }
        return null;
    }

    private static bool IsJsonOpen(string line, out int ticks)
    {
        var trimmed = line.Trim();
        ticks = 0;
        while (ticks < trimmed.Length && trimmed[ticks] == '`') ticks++;
        return ticks >= 3 && string.Equals(trimmed[ticks..].Trim(), "json", StringComparison.OrdinalIgnoreCase);
    }
}
