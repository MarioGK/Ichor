using System.Text.Json;

namespace Noe.Provider.Antigravity.Session;

public enum AntigravityChildWorkKind
{
    /// <summary>Classic <c>invoke_subagent</c>: the subagent runs inside the tool call.</summary>
    Subagent,

    /// <summary>Native <c>swarm</c> <c>action=add</c>: the worker outlives the tool call (and possibly the turn).</summary>
    SwarmWorker,
}

public enum AntigravityChildWorkStatus { Launching, Running, Completed, Failed }

/// <summary>A tracked child conversation launched from a parent session.</summary>
public sealed record AntigravityChildWork(
    string ToolCallId,
    AntigravityChildWorkKind Kind,
    string? Name,
    string? Model,
    string? ConversationId,
    AntigravityChildWorkStatus Status)
{
    /// <summary>True while a swarm worker keeps running after its launching tool call settled.</summary>
    public bool OutlivesToolCall => Kind == AntigravityChildWorkKind.SwarmWorker && Status == AntigravityChildWorkStatus.Running;
}

/// <summary>Thread-safe registry of child work per live session (child launches can settle between turns).</summary>
internal sealed class AntigravityChildWorkTracker
{
    private readonly Lock _gate = new();
    private readonly Dictionary<string, AntigravityChildWork> _children = new(StringComparer.Ordinal);
    private readonly HashSet<string> _announced = new(StringComparer.Ordinal);

    public IReadOnlyList<AntigravityChildWork> Snapshot()
    {
        lock (_gate)
            return [.. _children.Values.OrderBy(c => c.ToolCallId, StringComparer.Ordinal)];
    }

    public bool IsChild(string toolCallId)
    {
        lock (_gate)
            return _children.ContainsKey(toolCallId);
    }

    /// <summary>Registers <c>invoke_subagent</c> and <c>swarm action=add</c> launches.</summary>
    public void ObserveLaunch(string toolCallId, string toolName, JsonElement? rawInput, JsonElement? meta)
    {
        AntigravityChildWorkKind? kind = null;
        string? name = null;
        string? model = null;
        var input = rawInput is { ValueKind: JsonValueKind.Object } i ? i : (JsonElement?)null;

        if (string.Equals(toolName, "invoke_subagent", StringComparison.Ordinal))
        {
            kind = AntigravityChildWorkKind.Subagent;
            name = Str(input, "Role") ?? Str(input, "TypeName");
        }
        else if (IsSwarmAdd(toolName, input, meta))
        {
            kind = AntigravityChildWorkKind.SwarmWorker;
            name = Str(input, "name");
            model = Str(input, "model");
        }

        if (kind is null)
            return;

        lock (_gate)
            _children.TryAdd(toolCallId, new AntigravityChildWork(toolCallId, kind.Value, name, model, null, AntigravityChildWorkStatus.Launching));
    }

    /// <summary>
    /// Applies a <c>tool_call_update</c> to a tracked child. Returns the child exactly once when its conversation id
    /// first becomes known (the moment Noe can address the spawned child session).
    /// </summary>
    public AntigravityChildWork? ObserveUpdate(string toolCallId, string? status, JsonElement? rawOutput)
    {
        lock (_gate)
        {
            if (!_children.TryGetValue(toolCallId, out var child))
                return null;

            var output = rawOutput is { ValueKind: JsonValueKind.Object } o ? o : (JsonElement?)null;
            var conversationId = child.ConversationId ?? Str(output, "conversationId");
            var updated = child with
            {
                ConversationId = conversationId,
                Name = child.Name ?? Str(output, "name"),
                Model = child.Model ?? Str(output, "model"),
                Status = status switch
                {
                    "failed" => AntigravityChildWorkStatus.Failed,
                    "completed" when child.Kind == AntigravityChildWorkKind.SwarmWorker => AntigravityChildWorkStatus.Running,
                    "completed" => AntigravityChildWorkStatus.Completed,
                    _ when conversationId is not null => AntigravityChildWorkStatus.Running,
                    _ => child.Status,
                },
            };
            _children[toolCallId] = updated;

            return conversationId is not null && _announced.Add(toolCallId) ? updated : null;
        }
    }

    private static bool IsSwarmAdd(string toolName, JsonElement? input, JsonElement? meta)
    {
        if (meta is { ValueKind: JsonValueKind.Object } m
            && m.TryGetProperty("antigravity", out var ag) && ag.ValueKind == JsonValueKind.Object
            && ag.TryGetProperty("swarm", out var swarm) && swarm.ValueKind == JsonValueKind.Object)
        {
            return Str(swarm, "tool") == "swarm" && (Str(swarm, "action") ?? Str(input, "action")) == "add";
        }

        return string.Equals(toolName, "swarm", StringComparison.Ordinal) && Str(input, "action") == "add";
    }

    private static string? Str(JsonElement? element, string name) =>
        element is { ValueKind: JsonValueKind.Object } e && e.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String
            ? v.GetString()
            : null;
}
