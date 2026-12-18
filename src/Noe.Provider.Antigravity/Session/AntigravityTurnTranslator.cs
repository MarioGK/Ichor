using System.Globalization;
using System.Text;
using System.Text.Json;
using Noe.Contracts.Providers;
using Noe.Primitives;

namespace Noe.Provider.Antigravity.Session;

/// <summary>Stamps every event of one run with <c>(InstanceId, ThreadId, OwnerEpoch, RunId)</c> and a strictly increasing sequence.</summary>
internal sealed class EventStamper(ProviderInstanceId instanceId, ThreadId threadId, OwnerEpoch ownerEpoch, RunId runId, TimeProvider timeProvider)
{
    private long _sequence;

    public ProviderEvent.TextDelta Text(string text) => new(text, null)
    { InstanceId = instanceId, ThreadId = threadId, OwnerEpoch = ownerEpoch, RunId = runId, Sequence = Next(), OccurredAt = timeProvider.GetUtcNow() };

    public ProviderEvent.ReasoningDelta Reasoning(string text) => new(text)
    { InstanceId = instanceId, ThreadId = threadId, OwnerEpoch = ownerEpoch, RunId = runId, Sequence = Next(), OccurredAt = timeProvider.GetUtcNow() };

    public ProviderEvent.ToolCallStarted ToolStarted(string id, string name, string? args) => new(id, name, args, null)
    { InstanceId = instanceId, ThreadId = threadId, OwnerEpoch = ownerEpoch, RunId = runId, Sequence = Next(), OccurredAt = timeProvider.GetUtcNow() };

    public ProviderEvent.ToolCallCompleted ToolCompleted(string id, ToolCallOutcome outcome, string? summary) => new(id, outcome, summary)
    { InstanceId = instanceId, ThreadId = threadId, OwnerEpoch = ownerEpoch, RunId = runId, Sequence = Next(), OccurredAt = timeProvider.GetUtcNow() };

    public ProviderEvent.SubagentSpawned Subagent(string conversationId, string? name) => new(new ProviderThreadId(conversationId), null, name)
    { InstanceId = instanceId, ThreadId = threadId, OwnerEpoch = ownerEpoch, RunId = runId, Sequence = Next(), OccurredAt = timeProvider.GetUtcNow() };

    public ProviderEvent.UsageUpdated Usage(TokenUsage usage, long? used, long? size) => new(usage, used, size)
    { InstanceId = instanceId, ThreadId = threadId, OwnerEpoch = ownerEpoch, RunId = runId, Sequence = Next(), OccurredAt = timeProvider.GetUtcNow() };

    public ProviderEvent.TurnCompleted Completed(TokenUsage usage, TurnStopReason reason) => new(usage, reason)
    { InstanceId = instanceId, ThreadId = threadId, OwnerEpoch = ownerEpoch, RunId = runId, Sequence = Next(), OccurredAt = timeProvider.GetUtcNow() };

    public ProviderEvent.TurnFailed Failed(ProviderFailureKind kind, string message, bool retryable) => new(kind, message, retryable)
    { InstanceId = instanceId, ThreadId = threadId, OwnerEpoch = ownerEpoch, RunId = runId, Sequence = Next(), OccurredAt = timeProvider.GetUtcNow() };

    private long Next() => ++_sequence;
}

/// <summary>Translates ACP <c>session/update</c> payloads of one turn into normalized <see cref="ProviderEvent"/>s.</summary>
internal sealed class AntigravityTurnTranslator(EventStamper stamp, AntigravityChildWorkTracker childWork)
{
    private const int MaxSummaryChars = 2048;
    private readonly HashSet<string> _completedToolCalls = new(StringComparer.Ordinal);

    public TokenUsage LastUsage { get; private set; } = TokenUsage.Zero;

    public IReadOnlyList<ProviderEvent> Translate(JsonElement update)
    {
        var events = new List<ProviderEvent>(2);
        switch (Str(update, "sessionUpdate"))
        {
            case "agent_message_chunk":
                if (ContentText(update) is { Length: > 0 } text)
                    events.Add(stamp.Text(text));
                break;
            case "agent_thought_chunk":
                if (ContentText(update) is { Length: > 0 } thought)
                    events.Add(stamp.Reasoning(thought));
                break;
            case "tool_call":
                TranslateToolCall(update, events);
                break;
            case "tool_call_update":
                TranslateToolCallUpdate(update, events);
                break;
            case "usage_update":
                TranslateUsage(update, events);
                break;
        }

        return events;
    }

    private void TranslateToolCall(JsonElement update, List<ProviderEvent> events)
    {
        if (Str(update, "toolCallId") is not { Length: > 0 } id)
            return;
        var meta = update.TryGetProperty("_meta", out var m) ? m : (JsonElement?)null;
        var rawInput = update.TryGetProperty("rawInput", out var ri) && ri.ValueKind != JsonValueKind.Null ? ri : (JsonElement?)null;
        var name = ResolveToolName(Str(update, "title"), Str(update, "kind"), meta);

        events.Add(stamp.ToolStarted(id, name, rawInput?.GetRawText()));
        childWork.ObserveLaunch(id, name, rawInput, meta);
        TranslateToolCallUpdate(update, events);
    }

    private void TranslateToolCallUpdate(JsonElement update, List<ProviderEvent> events)
    {
        if (Str(update, "toolCallId") is not { Length: > 0 } id)
            return;
        var status = Str(update, "status");
        var rawOutput = update.TryGetProperty("rawOutput", out var ro) && ro.ValueKind != JsonValueKind.Null ? ro : (JsonElement?)null;

        if (childWork.ObserveUpdate(id, status, rawOutput) is { ConversationId: { } conversationId } child)
            events.Add(stamp.Subagent(conversationId, child.Name));

        if (status is "completed" or "failed" && _completedToolCalls.Add(id))
        {
            var outcome = status == "completed" ? ToolCallOutcome.Succeeded : ToolCallOutcome.Failed;
            events.Add(stamp.ToolCompleted(id, outcome, Summarize(update, rawOutput)));
        }
    }

    private void TranslateUsage(JsonElement update, List<ProviderEvent> events)
    {
        long? used = Int(update, "used");
        long? size = Int(update, "size");
        var usage = LastUsage;
        if (update.TryGetProperty("usage", out var u) && u.ValueKind == JsonValueKind.Object)
        {
            long input = Int(u, "inputTokens") ?? 0;
            long output = Int(u, "outputTokens") ?? 0;
            long cached = Int(u, "cachedInputTokens") ?? 0;
            long cacheWrite = Int(u, "cacheCreationInputTokens") ?? 0;
            long reasoning = Int(u, "reasoningTokens") ?? Int(u, "thoughtsTokens") ?? 0;
            // Gemini-style accounting: inputTokens includes the cached prefix. Split it so Total never double counts.
            usage = new TokenUsage(Math.Max(0, input - cached), output, cached, cacheWrite, reasoning, 0m);
            used ??= input + output;
        }
        else if (used is null && size is null)
        {
            return;
        }

        if (update.TryGetProperty("cost", out var cost) && cost.ValueKind == JsonValueKind.Object
            && Str(cost, "currency") is "USD" && cost.TryGetProperty("amount", out var amount) && TryGetAmount(amount, out var usd))
            usage = usage with { CostUsd = usd };

        LastUsage = usage;
        events.Add(stamp.Usage(usage, used, size));
    }

    private static string ResolveToolName(string? title, string? kind, JsonElement? meta)
    {
        if (meta is { ValueKind: JsonValueKind.Object } m
            && m.TryGetProperty("antigravity", out var ag) && ag.ValueKind == JsonValueKind.Object
            && ag.TryGetProperty("swarm", out var swarm) && Str(swarm, "tool") is { Length: > 0 } swarmTool)
            return swarmTool;
        if (title is not null)
        {
            var trimmed = title.Trim().TrimEnd('?');
            if (trimmed.StartsWith("Run ", StringComparison.Ordinal) && trimmed.Length > 4 && !trimmed[4..].Contains(' ', StringComparison.Ordinal))
                return trimmed[4..];
            if (trimmed.StartsWith("MCP Tool ", StringComparison.Ordinal) && trimmed.Length > 9)
                return trimmed[9..];
        }

        return kind ?? title ?? "tool";
    }

    private static string? Summarize(JsonElement update, JsonElement? rawOutput)
    {
        if (rawOutput is { } output)
        {
            if (output.ValueKind == JsonValueKind.Object && Str(output, "summary") is { } summary)
                return Truncate(summary);
            return Truncate(output.ValueKind == JsonValueKind.String ? output.GetString()! : output.GetRawText());
        }

        if (update.TryGetProperty("content", out var content) && content.ValueKind == JsonValueKind.Array)
        {
            var sb = new StringBuilder();
            foreach (var block in content.EnumerateArray())
            {
                if (block.ValueKind == JsonValueKind.Object && block.TryGetProperty("content", out var inner)
                    && inner.ValueKind == JsonValueKind.Object && ContentText(inner) is { } t)
                    sb.Append(t);
            }

            return sb.Length > 0 ? Truncate(sb.ToString()) : null;
        }

        return null;
    }

    private static string Truncate(string text) => text.Length <= MaxSummaryChars ? text : text[..MaxSummaryChars];

    private static string? ContentText(JsonElement element)
    {
        if (element.ValueKind != JsonValueKind.Object)
            return null;
        var content = element.TryGetProperty("content", out var c) ? c : element;
        return content.ValueKind == JsonValueKind.Object && Str(content, "type") == "text" ? Str(content, "text") : null;
    }

    private static string? Str(JsonElement element, string name) =>
        element.ValueKind == JsonValueKind.Object && element.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;

    /// <summary>A JSON number, or a plain decimal string ("0.01"); anything else is ignored rather than thrown on.</summary>
    private static bool TryGetAmount(JsonElement amount, out decimal value)
    {
        value = 0m;
        return amount.ValueKind switch
        {
            JsonValueKind.Number => amount.TryGetDecimal(out value),
            JsonValueKind.String => decimal.TryParse(amount.GetString(), NumberStyles.AllowDecimalPoint | NumberStyles.AllowLeadingSign, CultureInfo.InvariantCulture, out value),
            _ => false,
        };
    }

    private static long? Int(JsonElement element, string name) =>
        element.ValueKind == JsonValueKind.Object && element.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.Number && v.TryGetInt64(out var n) ? n : null;
}
