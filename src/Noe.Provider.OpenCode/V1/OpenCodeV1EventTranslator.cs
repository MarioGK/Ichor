using System.Text.Json;
using Noe.Contracts.Providers;
using Noe.Provider.OpenCode.Lifecycle;

namespace Noe.Provider.OpenCode.V1;

/// <summary>
/// Per-turn OpenCode v1 SSE frame translator and <c>session.messages</c> catch-up reconciler.
/// Parses raw UTF-8 SSE payloads directly via <see cref="JsonDocument.Parse(ReadOnlyMemory{byte}, JsonDocumentOptions)"/>.
/// </summary>
internal sealed class OpenCodeV1EventTranslator(
    OpenCodeEventStamp stamp,
    string expectedSessionId,
    string userMessageId,
    string? serverPassword)
{
    private readonly HashSet<string> _startedTools = new(StringComparer.Ordinal);
    private readonly HashSet<string> _completedTools = new(StringComparer.Ordinal);
    private readonly Dictionary<string, int> _emittedTextLengths = new(StringComparer.Ordinal);
    private readonly Dictionary<string, int> _emittedReasoningLengths = new(StringComparer.Ordinal);
    private readonly HashSet<string> _emittedCompactionParts = new(StringComparer.Ordinal);
    private TokenUsage _latestUsage = TokenUsage.Zero;

    public bool Terminated { get; private set; }

    public void ProcessSseFrame(OpenCodeSseUtf8Frame frame, List<ProviderEvent> results)
    {
        if (OpenCodeHttpHelpers.IsUtf8WhiteSpace(frame.DataUtf8.Span))
        {
            return;
        }

        if (!System.Text.Unicode.Utf8.IsValid(frame.DataUtf8.Span))
        {
            EmitProtocolFailure(results, frame.GetDataString(), "Received invalid UTF-8 payload on OpenCode v1 SSE stream.");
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
            EmitProtocolFailure(results, frame.GetDataString(), "Received malformed JSON on OpenCode v1 SSE stream.");
            Terminated = true;
            return;
        }

        try
        {
            using (doc)
            {
                var root = doc.RootElement;
                if (root.ValueKind != JsonValueKind.Object)
                {
                    EmitProtocolFailure(results, frame.GetDataString(), "Received non-object SSE event payload from OpenCode v1.");
                    Terminated = true;
                    return;
                }

                if (!root.TryGetProperty("type"u8, out var typeProp) || typeProp.ValueKind != JsonValueKind.String)
                {
                    EmitProtocolFailure(results, frame.GetDataString(), "Received OpenCode v1 SSE event missing required 'type' field.");
                    Terminated = true;
                    return;
                }

                if (typeProp.ValueEquals("server.connected"u8))
                {
                    return;
                }

                if (typeProp.ValueEquals("server.heartbeat"u8))
                {
                    results.Add(stamp.Heartbeat());
                    return;
                }

                var eventType = typeProp.GetString();
                if (string.IsNullOrWhiteSpace(eventType))
                {
                    EmitProtocolFailure(results, frame.GetDataString(), "Received OpenCode v1 SSE event missing required 'type' field.");
                    Terminated = true;
                    return;
                }

                if (!root.TryGetProperty("properties"u8, out var props) || props.ValueKind != JsonValueKind.Object)
                {
                    EmitProtocolFailure(results, frame.GetDataString(), "Received OpenCode v1 SSE event missing required 'properties' object.");
                    Terminated = true;
                    return;
                }

                var eventSessionId = ExtractSessionId(props);
                if (string.IsNullOrWhiteSpace(eventSessionId) ||
                    !string.Equals(eventSessionId, expectedSessionId, StringComparison.Ordinal))
                {
                    return;
                }

                switch (eventType)
                {
                    case "message.part.updated":
                        if (props.TryGetProperty("part"u8, out var partEl) &&
                            OpenCodeV1HttpClient.TryParsePart(partEl, out var part))
                        {
                            if (!string.IsNullOrWhiteSpace(part.SessionId) &&
                                !string.Equals(part.SessionId, expectedSessionId, StringComparison.Ordinal))
                            {
                                return;
                            }

                            var explicitDelta = OpenCodeHttpHelpers.ReadString(props, "delta"u8);
                            EmitEventsForPart(part, explicitDelta, results);
                        }

                        break;

                    case "message.updated":
                        if (props.TryGetProperty("info"u8, out var infoEl) &&
                            OpenCodeV1HttpClient.TryParseMessageInfo(infoEl, out var info))
                        {
                            if (!string.IsNullOrWhiteSpace(info.SessionId) &&
                                !string.Equals(info.SessionId, expectedSessionId, StringComparison.Ordinal))
                            {
                                return;
                            }

                            if (string.Equals(info.Role, "assistant", StringComparison.OrdinalIgnoreCase))
                            {
                                if ((info.Tokens.Total > 0 || info.CostUsd > 0) && info.Tokens != _latestUsage)
                                {
                                    _latestUsage = info.Tokens;
                                    results.Add(stamp.UsageUpdated(
                                        info.Tokens,
                                        OpenCodeHttpHelpers.ComputeContextTokens(info.Tokens),
                                        null));
                                }

                                if (!string.IsNullOrWhiteSpace(info.ErrorMessage))
                                {
                                    results.Add(stamp.TurnFailed(
                                        ProviderFailureKind.Unknown,
                                        Redact(info.ErrorMessage),
                                        retryable: false));
                                    Terminated = true;
                                }
                            }
                        }

                        break;

                    case "session.error":
                        var errMessage = OpenCodeHttpHelpers.ReadString(props, "message"u8)
                            ?? (props.TryGetProperty("error"u8, out var errObj)
                                ? OpenCodeHttpHelpers.ReadString(errObj, "message"u8) ?? errObj.GetRawText()
                                : "OpenCode v1 session error.");
                        results.Add(stamp.TurnFailed(
                            ProviderFailureKind.Unknown,
                            Redact(errMessage),
                            retryable: false));
                        Terminated = true;
                        break;

                    case "session.idle":
                        results.Add(stamp.TurnCompleted(_latestUsage, TurnStopReason.EndTurn));
                        Terminated = true;
                        break;

                    case "session.status":
                        if (props.TryGetProperty("status"u8, out var statusEl) &&
                            statusEl.ValueKind == JsonValueKind.Object &&
                            statusEl.TryGetProperty("type"u8, out var statusType) &&
                            statusType.ValueKind == JsonValueKind.String &&
                            (statusType.ValueEquals("idle"u8) ||
                             string.Equals(statusType.GetString(), "idle", StringComparison.OrdinalIgnoreCase)))
                        {
                            results.Add(stamp.TurnCompleted(_latestUsage, TurnStopReason.EndTurn));
                            Terminated = true;
                        }

                        break;

                    default:
                        results.Add(stamp.RawDiagnostic("opencode-v1.sse", Redact(frame.GetDataString())));
                        break;
                }
            }
        }
        catch (InvalidOperationException ex) when (ex is not ObjectDisposedException)
        {
            EmitProtocolFailure(
                results,
                frame.GetDataString(),
                $"Received malformed JSON string on OpenCode v1 SSE stream: {ex.Message}");
            Terminated = true;
        }
    }

    public void ReconcileMessages(IReadOnlyList<OpenCodeV1Message> messages, List<ProviderEvent> results)
    {
        foreach (var message in messages)
        {
            if (!string.Equals(message.Info.Role, "assistant", StringComparison.OrdinalIgnoreCase))
            {
                continue;
            }

            if (!string.Equals(message.Info.ParentId, userMessageId, StringComparison.Ordinal))
            {
                continue;
            }

            if ((message.Info.Tokens.Total > 0 || message.Info.CostUsd > 0) && message.Info.Tokens != _latestUsage)
            {
                _latestUsage = message.Info.Tokens;
                results.Add(stamp.UsageUpdated(
                    message.Info.Tokens,
                    OpenCodeHttpHelpers.ComputeContextTokens(message.Info.Tokens),
                    null));
            }

            foreach (var part in message.Parts)
            {
                EmitEventsForPart(part, explicitDelta: null, results);
            }

            if (!string.IsNullOrWhiteSpace(message.Info.ErrorMessage))
            {
                results.Add(stamp.TurnFailed(
                    ProviderFailureKind.Unknown,
                    Redact(message.Info.ErrorMessage),
                    retryable: false));
                Terminated = true;
                break;
            }
        }
    }

    private void EmitProtocolFailure(List<ProviderEvent> results, string payload, string message)
    {
        var now = stamp.Now;
        results.Add(stamp.RawDiagnostic("opencode-v1.sse.unreadable", Redact(payload), now));
        results.Add(stamp.TurnFailed(ProviderFailureKind.Protocol, Redact(message), retryable: false, now));
    }

    private void EmitEventsForPart(OpenCodeV1Part part, string? explicitDelta, List<ProviderEvent> results)
    {
        var now = stamp.Now;

        switch (part.Type)
        {
            case "tool":
                var callId = !string.IsNullOrWhiteSpace(part.CallId) ? part.CallId : part.Id;
                var toolName = !string.IsNullOrWhiteSpace(part.ToolName) ? part.ToolName : "tool";
                var status = part.ToolStatus ?? string.Empty;

                if (string.Equals(status, "running", StringComparison.OrdinalIgnoreCase))
                {
                    if (_startedTools.Add(callId))
                    {
                        results.Add(stamp.ToolCallStarted(callId, toolName, part.ToolInputJson, now));
                    }
                }
                else if (string.Equals(status, "completed", StringComparison.OrdinalIgnoreCase) ||
                         string.Equals(status, "error", StringComparison.OrdinalIgnoreCase))
                {
                    if (_startedTools.Add(callId))
                    {
                        results.Add(stamp.ToolCallStarted(callId, toolName, part.ToolInputJson, now));
                    }

                    if (_completedTools.Add(callId))
                    {
                        var outcome = string.Equals(status, "completed", StringComparison.OrdinalIgnoreCase)
                            ? ToolCallOutcome.Succeeded
                            : ToolCallOutcome.Failed;
                        var summary = outcome == ToolCallOutcome.Succeeded ? part.ToolOutput : (part.ToolError ?? part.ToolOutput);
                        results.Add(stamp.ToolCallCompleted(callId, outcome, summary, now));
                    }
                }

                break;

            case "text":
                if (part.Ignored)
                {
                    break;
                }

                var textKey = !string.IsNullOrWhiteSpace(part.Id) ? part.Id : part.MessageId;
                var deltaText = ComputeUnemittedDelta(textKey, explicitDelta, part.Text, _emittedTextLengths);
                if (!string.IsNullOrEmpty(deltaText))
                {
                    results.Add(stamp.TextDelta(
                        deltaText,
                        string.IsNullOrWhiteSpace(part.MessageId) ? null : part.MessageId,
                        now));
                }

                break;

            case "reasoning":
                var reasoningKey = !string.IsNullOrWhiteSpace(part.Id) ? part.Id : part.MessageId;
                var deltaReasoning = ComputeUnemittedDelta(reasoningKey, explicitDelta, part.Text, _emittedReasoningLengths);
                if (!string.IsNullOrEmpty(deltaReasoning))
                {
                    results.Add(stamp.ReasoningDelta(deltaReasoning, now));
                }

                break;

            case "compaction":
                var compKey = !string.IsNullOrWhiteSpace(part.Id) ? part.Id : part.MessageId;
                if (_emittedCompactionParts.Add(compKey))
                {
                    var contextTokens = OpenCodeHttpHelpers.ComputeContextTokens(_latestUsage);
                    results.Add(stamp.CompactionTriggered(
                        mode: part.AutoCompaction ? CompactionMode.Native : CompactionMode.Manual,
                        trigger: part.AutoCompaction ? CompactionTrigger.Threshold : CompactionTrigger.Manual,
                        tokensBefore: contextTokens > 0 ? contextTokens : null,
                        occurredAt: now));
                }

                break;
        }
    }

    private string Redact(string? text) => OpenCodeHttpHelpers.RedactSecrets(text, serverPassword);

    private static string? ComputeUnemittedDelta(
        string key,
        string? explicitDelta,
        string? fullText,
        Dictionary<string, int> emittedLengths)
    {
        emittedLengths.TryGetValue(key, out var alreadyEmitted);

        if (!string.IsNullOrEmpty(fullText))
        {
            if (fullText.Length <= alreadyEmitted)
            {
                return null;
            }

            emittedLengths[key] = fullText.Length;
            return fullText[alreadyEmitted..];
        }

        if (!string.IsNullOrEmpty(explicitDelta))
        {
            emittedLengths[key] = alreadyEmitted + explicitDelta.Length;
            return explicitDelta;
        }

        return null;
    }

    private static string? ExtractSessionId(JsonElement props)
    {
        var sessionId = OpenCodeHttpHelpers.ReadString(props, "sessionID"u8);
        if (!string.IsNullOrWhiteSpace(sessionId))
        {
            return sessionId;
        }

        if (props.TryGetProperty("part"u8, out var partEl) && partEl.ValueKind == JsonValueKind.Object)
        {
            sessionId = OpenCodeHttpHelpers.ReadString(partEl, "sessionID"u8);
            if (!string.IsNullOrWhiteSpace(sessionId))
            {
                return sessionId;
            }
        }

        if (props.TryGetProperty("info"u8, out var infoEl) && infoEl.ValueKind == JsonValueKind.Object)
        {
            return OpenCodeHttpHelpers.ReadString(infoEl, "sessionID"u8);
        }

        return null;
    }
}
