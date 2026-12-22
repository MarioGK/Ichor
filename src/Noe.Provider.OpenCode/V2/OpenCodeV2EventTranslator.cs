using System.Text;
using System.Text.Json;
using Noe.Contracts.Providers;
using Noe.Primitives;
using Noe.Provider.OpenCode.Lifecycle;

namespace Noe.Provider.OpenCode.V2;

/// <summary>
/// Per-turn OpenCode v2 SSE frame translator and <c>message.list</c> durable recovery reconciler.
/// Parses raw UTF-8 SSE payloads directly via <see cref="JsonDocument.Parse(ReadOnlyMemory{byte}, JsonDocumentOptions)"/>.
/// </summary>
internal sealed class OpenCodeV2EventTranslator(
    OpenCodeEventStamp stamp,
    OwnerEpoch ownerEpoch,
    string expectedSessionId,
    string? serverPassword,
    bool supportsV2NativeBackgroundCompaction,
    OpenCodeV2CompactionCoordinator compactionCoordinator)
{
    private readonly Dictionary<string, int> _emittedTextLengths = new(StringComparer.Ordinal);
    private readonly Dictionary<string, long> _lastDurableSeqByAggregate = new(StringComparer.Ordinal);
    private readonly StringBuilder _compactionSummaryBuffer = new();
    private TokenUsage _latestUsage = TokenUsage.Zero;

    public string? PromptUserMessageId { get; set; }
    public bool Terminated { get; private set; }

    public void ProcessSseFrame(OpenCodeSseUtf8Frame frame, List<ProviderEvent> results)
    {
        if (OpenCodeHttpHelpers.IsUtf8WhiteSpace(frame.DataUtf8.Span))
        {
            return;
        }

        if (!System.Text.Unicode.Utf8.IsValid(frame.DataUtf8.Span))
        {
            EmitProtocolFailure(
                results,
                frame.GetDataString(),
                "Received invalid UTF-8 payload on OpenCode v2 SSE stream.",
                stamp.Now);
            Terminated = true;
            return;
        }

        JsonDocument doc;
        try
        {
            doc = JsonDocument.Parse(frame.DataUtf8);
        }
        catch (JsonException)
        {
            // Fail closed on unreadable/malformed SSE payloads without corrupting compaction or session state.
            EmitProtocolFailure(
                results,
                frame.GetDataString(),
                "Received unreadable malformed JSON payload on OpenCode v2 SSE stream.",
                stamp.Now);
            Terminated = true;
            return;
        }

        var occurredAt = stamp.Now;
        try
        {
            using (doc)
            {
                var root = doc.RootElement;
                if (root.ValueKind != JsonValueKind.Object)
                {
                    EmitProtocolFailure(
                        results,
                        frame.GetDataString(),
                        "Received non-object SSE event payload from OpenCode v2.",
                        occurredAt);
                    Terminated = true;
                    return;
                }

                if (!root.TryGetProperty("type"u8, out var typeProp) || typeProp.ValueKind != JsonValueKind.String)
                {
                    EmitProtocolFailure(
                        results,
                        frame.GetDataString(),
                        "Received OpenCode v2 SSE event missing required 'type' field.",
                        occurredAt);
                    Terminated = true;
                    return;
                }

                occurredAt = OpenCodeHttpHelpers.ParseUnixTimeMsOrFallback(root, "created"u8, occurredAt);

                if (typeProp.ValueEquals("server.connected"u8))
                {
                    return;
                }

                if (typeProp.ValueEquals("server.heartbeat"u8))
                {
                    results.Add(stamp.Heartbeat(occurredAt));
                    return;
                }

                var eventType = typeProp.GetString();
                if (string.IsNullOrWhiteSpace(eventType))
                {
                    EmitProtocolFailure(
                        results,
                        frame.GetDataString(),
                        "Received OpenCode v2 SSE event missing required 'type' field.",
                        occurredAt);
                    Terminated = true;
                    return;
                }

                if (!root.TryGetProperty("data"u8, out var dataEl) || dataEl.ValueKind != JsonValueKind.Object)
                {
                    EmitProtocolFailure(
                        results,
                        frame.GetDataString(),
                        "Received OpenCode v2 SSE event missing required 'data' object.",
                        occurredAt);
                    Terminated = true;
                    return;
                }

                // Strict session filtering: reject missing, empty, or mismatched sessionID on all session-scoped events.
                if (!dataEl.TryGetProperty("sessionID"u8, out var sessionIdProp) ||
                    sessionIdProp.ValueKind != JsonValueKind.String ||
                    !sessionIdProp.ValueEquals(expectedSessionId))
                {
                    return;
                }

                // Per-stream durable sequence deduplication per aggregateID (evaluated AFTER session filtering).
                if (root.TryGetProperty("durable"u8, out var durableEl) && durableEl.ValueKind == JsonValueKind.Object)
                {
                    var aggregateId = OpenCodeHttpHelpers.ReadString(durableEl, "aggregateID"u8);
                    if (!string.IsNullOrWhiteSpace(aggregateId) &&
                        durableEl.TryGetProperty("seq"u8, out var seqEl) &&
                        seqEl.ValueKind == JsonValueKind.Number &&
                        seqEl.TryGetInt64(out var durableSeq))
                    {
                        if (_lastDurableSeqByAggregate.TryGetValue(aggregateId, out var prevSeq) && durableSeq <= prevSeq)
                        {
                            return;
                        }

                        _lastDurableSeqByAggregate[aggregateId] = durableSeq;
                    }
                }

                switch (eventType)
                {
                    case "session.created":
                    case "session.execution.started":
                        break;

                    case "session.inbox.enqueued":
                        if (dataEl.TryGetProperty("item"u8, out var itemEl) &&
                            itemEl.ValueKind == JsonValueKind.Object &&
                            itemEl.TryGetProperty("type"u8, out var itemTypeProp) &&
                            itemTypeProp.ValueKind == JsonValueKind.String &&
                            (itemTypeProp.ValueEquals("compaction"u8) ||
                             string.Equals(itemTypeProp.GetString(), "compaction", StringComparison.OrdinalIgnoreCase)))
                        {
                            var inboxId = OpenCodeHttpHelpers.ReadString(dataEl, "inboxID"u8);
                            compactionCoordinator.MarkNativeCompactionStarted(expectedSessionId, reason: "enqueued", inputId: inboxId, ownerEpoch: ownerEpoch);
                        }

                        break;

                    case "session.compaction.started":
                    {
                        var reason = OpenCodeHttpHelpers.ReadString(dataEl, "reason"u8);
                        var inputId = OpenCodeHttpHelpers.ReadString(dataEl, "inputID"u8);
                        _compactionSummaryBuffer.Clear();
                        compactionCoordinator.MarkNativeCompactionStarted(expectedSessionId, reason, inputId, ownerEpoch);

                        var (mode, trigger) = MapCompactionReason(reason);
                        var contextTokens = OpenCodeHttpHelpers.ComputeContextTokens(_latestUsage);
                        results.Add(stamp.CompactionTriggered(
                            mode: mode,
                            trigger: trigger,
                            tokensBefore: contextTokens > 0 ? contextTokens : null,
                            occurredAt: occurredAt));
                        break;
                    }

                    case "session.compaction.delta":
                    {
                        var deltaText = OpenCodeHttpHelpers.ReadString(dataEl, "text"u8);
                        if (!string.IsNullOrEmpty(deltaText))
                        {
                            OpenCodeHttpHelpers.AppendBounded(
                                _compactionSummaryBuffer,
                                deltaText,
                                OpenCodeHttpHelpers.MaxCompactionSummaryChars);
                            results.Add(stamp.RawDiagnostic("opencode-v2.compaction.delta", Redact(deltaText), occurredAt));
                        }

                        break;
                    }

                    case "session.compaction.ended":
                    {
                        var reason = OpenCodeHttpHelpers.ReadString(dataEl, "reason"u8);
                        var text = OpenCodeHttpHelpers.ReadString(dataEl, "text"u8) ?? _compactionSummaryBuffer.ToString();
                        var cost = Math.Max(0m, OpenCodeHttpHelpers.ReadDecimal(dataEl, "cost"u8));
                        JsonElement? tokensEl = dataEl.TryGetProperty("tokens"u8, out var t) ? t : null;
                        var usage = OpenCodeHttpHelpers.ParseTokenUsage(tokensEl, cost, inclusiveComponents: false);

                        compactionCoordinator.MarkNativeCompactionEnded(expectedSessionId, reason, text, usage, ownerEpoch);
                        _compactionSummaryBuffer.Clear();

                        if (usage.Total > 0 || cost > 0)
                        {
                            _latestUsage = usage;
                            results.Add(stamp.UsageUpdated(usage, OpenCodeHttpHelpers.ComputeContextTokens(usage), null, occurredAt));
                        }

                        results.Add(stamp.RawDiagnostic("opencode-v2.compaction.ended", Redact(text), occurredAt));
                        break;
                    }

                    case "session.compaction.failed":
                    {
                        compactionCoordinator.ClearNativeCompaction(expectedSessionId, ownerEpoch);
                        _compactionSummaryBuffer.Clear();
                        results.Add(stamp.RawDiagnostic("opencode-v2.compaction.failed", Redact(frame.GetDataString()), occurredAt));
                        break;
                    }

                    case "session.text.delta":
                    case "message.delta":
                    {
                        var deltaText = OpenCodeHttpHelpers.ReadString(dataEl, "text"u8)
                            ?? OpenCodeHttpHelpers.ReadString(dataEl, "delta"u8);
                        var messageId = OpenCodeHttpHelpers.ReadString(dataEl, "messageID"u8)
                            ?? OpenCodeHttpHelpers.ReadString(dataEl, "id"u8);
                        if (!string.IsNullOrEmpty(deltaText))
                        {
                            if (!string.IsNullOrWhiteSpace(messageId))
                            {
                                _emittedTextLengths.TryGetValue(messageId, out var prior);
                                _emittedTextLengths[messageId] = prior + deltaText.Length;
                            }

                            results.Add(stamp.TextDelta(deltaText, messageId, occurredAt));
                        }

                        break;
                    }

                    case "session.reasoning.delta":
                    {
                        var deltaText = OpenCodeHttpHelpers.ReadString(dataEl, "text"u8)
                            ?? OpenCodeHttpHelpers.ReadString(dataEl, "delta"u8);
                        if (!string.IsNullOrEmpty(deltaText))
                        {
                            results.Add(stamp.ReasoningDelta(deltaText, occurredAt));
                        }

                        break;
                    }

                    case "session.tool.started":
                    {
                        var callId = OpenCodeHttpHelpers.ReadString(dataEl, "callID"u8)
                            ?? OpenCodeHttpHelpers.ReadString(dataEl, "toolCallID"u8)
                            ?? OpenCodeHttpHelpers.ReadString(dataEl, "id"u8)
                            ?? "tool";
                        var toolName = OpenCodeHttpHelpers.ReadString(dataEl, "tool"u8)
                            ?? OpenCodeHttpHelpers.ReadString(dataEl, "name"u8)
                            ?? "tool";
                        string? argsJson = dataEl.TryGetProperty("input"u8, out var inputEl) ? inputEl.GetRawText() : null;
                        results.Add(stamp.ToolCallStarted(callId, toolName, argsJson, occurredAt));
                        break;
                    }

                    case "session.tool.completed":
                    {
                        var callId = OpenCodeHttpHelpers.ReadString(dataEl, "callID"u8)
                            ?? OpenCodeHttpHelpers.ReadString(dataEl, "toolCallID"u8)
                            ?? OpenCodeHttpHelpers.ReadString(dataEl, "id"u8)
                            ?? "tool";
                        var status = OpenCodeHttpHelpers.ReadString(dataEl, "status"u8);
                        var outcome = string.Equals(status, "error", StringComparison.OrdinalIgnoreCase) ||
                                      string.Equals(status, "failed", StringComparison.OrdinalIgnoreCase)
                            ? ToolCallOutcome.Failed
                            : ToolCallOutcome.Succeeded;
                        var output = OpenCodeHttpHelpers.ReadString(dataEl, "output"u8)
                            ?? OpenCodeHttpHelpers.ReadString(dataEl, "error"u8);
                        results.Add(stamp.ToolCallCompleted(callId, outcome, output, occurredAt));
                        break;
                    }

                    case "session.execution.succeeded":
                    {
                        if (!supportsV2NativeBackgroundCompaction)
                        {
                            compactionCoordinator.ClearNativeCompaction(expectedSessionId, ownerEpoch);
                        }

                        results.Add(stamp.TurnCompleted(_latestUsage, TurnStopReason.EndTurn, occurredAt));
                        Terminated = true;
                        break;
                    }

                    case "session.execution.failed":
                    {
                        compactionCoordinator.ClearNativeCompaction(expectedSessionId, ownerEpoch);
                        var parsedError = ExtractV2ErrorMessage(dataEl);
                        if (string.IsNullOrWhiteSpace(parsedError))
                        {
                            // Forward-compatible fail-closed handling for undecodable/future terminal execution events
                            // (v2_sse_stream_recovery_and_unreadable_event.jsonl).
                            results.Add(stamp.RawDiagnostic("opencode-v2.sse.unreadable", Redact(frame.GetDataString()), occurredAt));
                            results.Add(stamp.TurnFailed(
                                ProviderFailureKind.Protocol,
                                "OpenCode v2 execution failed with an unrecognized or future event payload.",
                                retryable: false,
                                occurredAt: occurredAt));
                        }
                        else
                        {
                            results.Add(stamp.TurnFailed(
                                ProviderFailureKind.Unknown,
                                Redact(parsedError),
                                retryable: false,
                                occurredAt: occurredAt));
                        }

                        Terminated = true;
                        break;
                    }

                    default:
                    {
                        if (eventType.StartsWith("session.execution.", StringComparison.Ordinal))
                        {
                            EmitProtocolFailure(
                                results,
                                frame.GetDataString(),
                                $"Received unrecognized OpenCode v2 terminal execution event '{eventType}'.",
                                occurredAt);
                            Terminated = true;
                            break;
                        }

                        results.Add(stamp.RawDiagnostic("opencode-v2.sse", Redact(frame.GetDataString()), occurredAt));
                        break;
                    }
                }
            }
        }
        catch (InvalidOperationException ex) when (ex is not ObjectDisposedException)
        {
            EmitProtocolFailure(
                results,
                frame.GetDataString(),
                $"Received malformed JSON string on OpenCode v2 SSE stream: {ex.Message}",
                occurredAt);
            Terminated = true;
        }
    }

    public void ReconcileRecoveredMessages(IReadOnlyList<OpenCodeV2Message> messages, List<ProviderEvent> results)
    {
        if (string.IsNullOrWhiteSpace(PromptUserMessageId))
        {
            // Without a prompt user message anchor from POST /prompt, only resume assistant messages
            // already observed on this turn's SSE stream so prior turns are never replayed.
            foreach (var msg in messages)
            {
                if (string.Equals(msg.Type, "assistant", StringComparison.OrdinalIgnoreCase) &&
                    !string.IsNullOrEmpty(msg.Text) &&
                    _emittedTextLengths.TryGetValue(msg.Id, out var alreadyEmitted) &&
                    msg.Text.Length > alreadyEmitted)
                {
                    var delta = msg.Text[alreadyEmitted..];
                    _emittedTextLengths[msg.Id] = msg.Text.Length;
                    var occurredAt = OpenCodeHttpHelpers.FromUnixTimeMsOrFallback(msg.CreatedMs, stamp.Now);
                    results.Add(stamp.TextDelta(delta, msg.Id, occurredAt));
                }
            }

            return;
        }

        var startIndex = -1;
        for (var i = 0; i < messages.Count; i++)
        {
            if (string.Equals(messages[i].Id, PromptUserMessageId, StringComparison.Ordinal))
            {
                startIndex = i + 1;
                break;
            }
        }

        if (startIndex < 0)
        {
            // Prompt user message is not yet visible in message.list; fail closed and do not replay prior turns.
            return;
        }

        for (var i = startIndex; i < messages.Count; i++)
        {
            var msg = messages[i];
            if (string.Equals(msg.Type, "assistant", StringComparison.OrdinalIgnoreCase) &&
                !string.IsNullOrEmpty(msg.Text))
            {
                _emittedTextLengths.TryGetValue(msg.Id, out var alreadyEmitted);
                if (msg.Text.Length > alreadyEmitted)
                {
                    var delta = msg.Text[alreadyEmitted..];
                    _emittedTextLengths[msg.Id] = msg.Text.Length;
                    var occurredAt = OpenCodeHttpHelpers.FromUnixTimeMsOrFallback(msg.CreatedMs, stamp.Now);
                    results.Add(stamp.TextDelta(delta, msg.Id, occurredAt));
                }
            }
            else if (string.Equals(msg.Type, "compaction", StringComparison.OrdinalIgnoreCase) &&
                     string.Equals(msg.Status, "completed", StringComparison.OrdinalIgnoreCase))
            {
                if (compactionCoordinator.IsNativeCompactionActive(expectedSessionId))
                {
                    compactionCoordinator.MarkNativeCompactionEnded(
                        expectedSessionId,
                        msg.Reason,
                        msg.Summary ?? string.Empty,
                        _latestUsage,
                        ownerEpoch);
                }
            }
        }
    }

    private void EmitProtocolFailure(List<ProviderEvent> results, string payload, string message, DateTimeOffset occurredAt)
    {
        compactionCoordinator.ClearNativeCompaction(expectedSessionId, ownerEpoch);
        results.Add(stamp.RawDiagnostic("opencode-v2.sse.unreadable", Redact(payload), occurredAt));
        results.Add(stamp.TurnFailed(ProviderFailureKind.Protocol, Redact(message), retryable: false, occurredAt));
    }

    private string Redact(string? text) => OpenCodeHttpHelpers.RedactSecrets(text, serverPassword);

    private static (CompactionMode Mode, CompactionTrigger Trigger) MapCompactionReason(string? reason)
    {
        if (string.Equals(reason, "manual", StringComparison.OrdinalIgnoreCase))
        {
            return (CompactionMode.Manual, CompactionTrigger.Manual);
        }

        if (string.Equals(reason, "overflow", StringComparison.OrdinalIgnoreCase))
        {
            return (CompactionMode.Native, CompactionTrigger.Overflow);
        }

        return (CompactionMode.Native, CompactionTrigger.Threshold);
    }

    private static string? ExtractV2ErrorMessage(JsonElement dataEl)
    {
        var directMessage = OpenCodeHttpHelpers.ReadString(dataEl, "message"u8);
        if (!string.IsNullOrWhiteSpace(directMessage))
        {
            return directMessage;
        }

        if (dataEl.TryGetProperty("error"u8, out var errEl))
        {
            if (errEl.ValueKind == JsonValueKind.String)
            {
                return errEl.GetString();
            }

            if (errEl.ValueKind == JsonValueKind.Object)
            {
                return OpenCodeHttpHelpers.ReadString(errEl, "message"u8)
                    ?? OpenCodeHttpHelpers.ReadString(errEl, "_tag"u8);
            }
        }

        return null;
    }
}
