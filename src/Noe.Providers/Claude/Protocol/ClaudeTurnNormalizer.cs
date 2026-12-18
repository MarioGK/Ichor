using System.Globalization;
using System.Text;
using System.Text.Json;
using Noe.Contracts.Providers;
using Noe.Primitives;

namespace Noe.Providers.Claude.Protocol;

/// <summary>Stamps normalized events with the run's identity and a strictly increasing per-run sequence.</summary>
internal sealed class ClaudeEventStamp(
    ProviderInstanceId instanceId,
    ThreadId threadId,
    OwnerEpoch ownerEpoch,
    RunId runId,
    TimeProvider timeProvider)
{
    private long _sequence;

    private long Next() => ++_sequence;
    private DateTimeOffset Now => timeProvider.GetUtcNow();

    public ProviderEvent Text(string text, string? messageId) => new ProviderEvent.TextDelta(text, messageId)
    { InstanceId = instanceId, ThreadId = threadId, OwnerEpoch = ownerEpoch, RunId = runId, Sequence = Next(), OccurredAt = Now };

    public ProviderEvent Reasoning(string text) => new ProviderEvent.ReasoningDelta(text)
    { InstanceId = instanceId, ThreadId = threadId, OwnerEpoch = ownerEpoch, RunId = runId, Sequence = Next(), OccurredAt = Now };

    public ProviderEvent ToolStarted(string id, string name, string? argumentsJson, string? parentId) =>
        new ProviderEvent.ToolCallStarted(id, name, argumentsJson, parentId)
        { InstanceId = instanceId, ThreadId = threadId, OwnerEpoch = ownerEpoch, RunId = runId, Sequence = Next(), OccurredAt = Now };

    public ProviderEvent ToolCompleted(string id, ToolCallOutcome outcome, string? summary) =>
        new ProviderEvent.ToolCallCompleted(id, outcome, summary)
        { InstanceId = instanceId, ThreadId = threadId, OwnerEpoch = ownerEpoch, RunId = runId, Sequence = Next(), OccurredAt = Now };

    public ProviderEvent Usage(TokenUsage usage, long? used, long? window) => new ProviderEvent.UsageUpdated(usage, used, window)
    { InstanceId = instanceId, ThreadId = threadId, OwnerEpoch = ownerEpoch, RunId = runId, Sequence = Next(), OccurredAt = Now };

    public ProviderEvent Compaction(CompactionMode mode, CompactionTrigger trigger, long? tokensBefore) =>
        new ProviderEvent.CompactionTriggered(mode, trigger, tokensBefore)
        { InstanceId = instanceId, ThreadId = threadId, OwnerEpoch = ownerEpoch, RunId = runId, Sequence = Next(), OccurredAt = Now };

    public ProviderEvent Completed(TokenUsage usage, TurnStopReason stopReason) => new ProviderEvent.TurnCompleted(usage, stopReason)
    { InstanceId = instanceId, ThreadId = threadId, OwnerEpoch = ownerEpoch, RunId = runId, Sequence = Next(), OccurredAt = Now };

    public ProviderEvent Failed(ProviderFailureKind failure, string message, bool retryable) =>
        new ProviderEvent.TurnFailed(failure, message, retryable)
        { InstanceId = instanceId, ThreadId = threadId, OwnerEpoch = ownerEpoch, RunId = runId, Sequence = Next(), OccurredAt = Now };

    public ProviderEvent Heartbeat() => new ProviderEvent.Heartbeat
    { InstanceId = instanceId, ThreadId = threadId, OwnerEpoch = ownerEpoch, RunId = runId, Sequence = Next(), OccurredAt = Now };

    public ProviderEvent Raw(string source, string payload) => new ProviderEvent.RawDiagnostic(source, payload)
    { InstanceId = instanceId, ThreadId = threadId, OwnerEpoch = ownerEpoch, RunId = runId, Sequence = Next(), OccurredAt = Now };
}

/// <summary>A <c>system/compact_boundary</c> observed during a turn.</summary>
internal sealed record ClaudeCompactBoundary(string? Trigger, long? PreTokens, long? PostTokens, long Ordinal);

/// <summary>
/// Turns the frames of one user turn into normalized <see cref="ProviderEvent"/>s, preserving wire order. Incremental
/// <c>stream_event</c> deltas win over the duplicate text in later <c>assistant</c> frames; usage is accounted once per
/// API message (the CLI repeats it on every content-block frame); unknown types become bounded diagnostics, never
/// failures. A <c>result</c> frame ends the turn.
/// </summary>
internal sealed class ClaudeTurnNormalizer
{
    private const int MaxToolSummaryChars = 2048;

    /// <summary>
    /// Ceiling for one wire token count (2^53). Larger counts are bogus; clamping keeps every <see cref="TokenUsage"/>
    /// total, and sums of many of them downstream, far from <see cref="long"/> overflow.
    /// </summary>
    internal const long MaxWireTokens = 1L << 53;

    /// <summary>Ceiling for a reported turn cost, so downstream decimal sums cannot overflow.</summary>
    internal const decimal MaxWireCostUsd = 1_000_000_000m;

    private readonly ClaudeEventStamp _stamp;
    private readonly ClaudeLiveSession _live;
    private readonly Func<string, bool> _wasDenied;
    private readonly TimeProvider _timeProvider;
    private readonly int _maxDiagnostics;
    private readonly string? _probedCliVersion;
    private readonly Dictionary<string, MessageUsage> _usage = new(StringComparer.Ordinal);
    private readonly HashSet<string> _streamedMessages = new(StringComparer.Ordinal);
    private readonly HashSet<string> _startedTools = new(StringComparer.Ordinal);
    private readonly HashSet<string> _completedTools = new(StringComparer.Ordinal);
    private DateTimeOffset _requestAnchor;
    private string? _currentMessageId;
    private string? _streamMessageId;
    private string? _lastStopReason;
    private TokenUsage _accumulated;
    private int _diagnostics;
    private bool _sessionDriftReported;

    public ClaudeTurnNormalizer(
        ClaudeEventStamp stamp,
        ClaudeLiveSession live,
        Func<string, bool> wasDenied,
        TimeProvider timeProvider,
        int maxDiagnostics,
        string? probedCliVersion)
    {
        _stamp = stamp;
        _live = live;
        _wasDenied = wasDenied;
        _timeProvider = timeProvider;
        _maxDiagnostics = maxDiagnostics;
        _probedCliVersion = probedCliVersion;
        _requestAnchor = timeProvider.GetUtcNow();
    }

    public ClaudeEventStamp Stamp => _stamp;

    /// <summary>The <c>TurnCompleted</c> or <c>TurnFailed</c> that ended the turn, once known.</summary>
    public ProviderEvent? Terminal { get; private set; }

    public bool IsTerminal => Terminal is not null;

    public ClaudeCompactBoundary? LastCompactBoundary { get; private set; }

    /// <summary>True once the CLI's <c>result</c> frame for this request arrived (the CLI settled the request).</summary>
    public bool HasResult { get; private set; }

    public string? ResultSubtype { get; private set; }
    public string? ResultText { get; private set; }
    public bool ResultIsError { get; private set; }
    public long? ResultDurationMs { get; private set; }

    /// <summary>Marks the moment the user message was written: the first API request starts no earlier than this.</summary>
    public void BeginRequest(DateTimeOffset sentAt) => _requestAnchor = sentAt;

    public void Process(ClaudeStreamFrame frame, List<ProviderEvent> output)
    {
        ArgumentNullException.ThrowIfNull(frame);
        if (IsTerminal)
        {
            Diagnostic(output, "claude.stream-json.after-result", frame.Preview);
            return;
        }

        switch (frame.Kind)
        {
            case ClaudeFrameKind.Oversized:
                Diagnostic(output, "claude.stream-json.oversized", frame.Error ?? "oversized frame");
                return;
            case ClaudeFrameKind.Malformed:
                Diagnostic(output, "claude.stream-json.malformed", $"{frame.Error} {frame.Preview}");
                return;
        }

        if (frame.IsMainChain && (frame.Type is "system" or "result" or "assistant" or "user") &&
            !_live.ObserveSessionId(frame.SessionId) && !_sessionDriftReported)
        {
            // The bound native ID is kept: rebinding would desync the session map, resume token and adoption checks.
            _sessionDriftReported = true;
            Diagnostic(output, "claude.session_id.drift",
                $"The CLI reported session '{frame.SessionId}' on session '{_live.NativeSessionId}'; the bound session ID is kept.");
        }

        switch (frame.Type)
        {
            case "system":
                OnSystem(frame, output);
                break;
            case "stream_event":
                OnStreamEvent(frame, output);
                break;
            case "assistant":
                OnAssistant(frame, output);
                break;
            case "user":
                OnUser(frame, output);
                break;
            case "result":
                OnResult(frame, output);
                break;
            case "keep_alive":
                output.Add(_stamp.Heartbeat());
                break;
            case "control_response":
                Diagnostic(output, "claude.control_response.unmatched", frame.Preview);
                break;
            default:
                Diagnostic(output, "claude.unknown." + Label(frame.Type), frame.Preview);
                break;
        }
    }

    /// <summary>Ends the turn because stdout closed before a <c>result</c>.</summary>
    public ProviderEvent TransportClosed(int? exitCode, string stderr)
    {
        FlushCurrent(null);
        string code = exitCode?.ToString(CultureInfo.InvariantCulture) ?? "unknown";
        string detail = FirstLine(stderr);
        string message = detail.Length == 0
            ? $"Claude CLI stream ended before a result (exit code {code})."
            : $"Claude CLI stream ended before a result (exit code {code}): {ClaudeSecretRedactor.Scrub(detail, 300)}";
        Terminal = _stamp.Failed(ProviderFailureKind.Transport, message, retryable: true);
        return Terminal;
    }

    /// <summary>Ends an interrupted turn whose <c>result</c> never arrived.</summary>
    public ProviderEvent InterruptedWithoutResult()
    {
        FlushCurrent(null);
        Terminal = _stamp.Completed(_accumulated, TurnStopReason.Interrupted);
        return Terminal;
    }

    private void OnSystem(ClaudeStreamFrame frame, List<ProviderEvent> output)
    {
        switch (frame.Subtype)
        {
            case "init":
                string? version = ClaudeJson.GetString(frame.Root, "claude_code_version");
                _live.ObserveInit(version, ClaudeJson.GetString(frame.Root, "model"));
                if (version is not null && _probedCliVersion is not null && !string.Equals(version, _probedCliVersion, StringComparison.Ordinal))
                    Diagnostic(output, "claude.init.version-mismatch",
                        $"Probed Claude Code {_probedCliVersion}, but the session reports {version}; transcript compaction is disabled for it.");
                break;

            case "compact_boundary":
                FlushCurrent(output);
                ClaudeJson.TryGetObject(frame.Root, "compact_metadata", out var metadata);
                string? trigger = ClaudeJson.GetString(metadata, "trigger");
                long? pre = ClaudeJson.GetInt64(metadata, "pre_tokens");
                long? post = ClaudeJson.GetInt64(metadata, "post_tokens");
                long ordinal = _live.ObserveCompaction();
                LastCompactBoundary = new ClaudeCompactBoundary(trigger, pre, post, ordinal);
                output.Add(_stamp.Compaction(CompactionMode.Native,
                    trigger == "auto" ? CompactionTrigger.Threshold : CompactionTrigger.Manual, pre));
                break;

            case "status":
                _live.SetCompacting(ClaudeJson.GetString(frame.Root, "status") == "compacting");
                break;

            default:
                Diagnostic(output, "claude.system." + Label(frame.Subtype ?? "none"), frame.Preview);
                break;
        }
    }

    private void OnStreamEvent(ClaudeStreamFrame frame, List<ProviderEvent> output)
    {
        // Sub-agent partial output is not the turn's text; its tool calls arrive on assistant frames.
        if (!frame.IsMainChain)
            return;
        if (!ClaudeJson.TryGetObject(frame.Root, "event", out var ev))
        {
            Diagnostic(output, "claude.stream_event.malformed", frame.Preview);
            return;
        }

        switch (ClaudeJson.GetString(ev, "type"))
        {
            case "message_start":
                if (ClaudeJson.TryGetObject(ev, "message", out var message) && ClaudeJson.GetString(message, "id") is { } id)
                {
                    BeginMessage(id, output);
                    _streamMessageId = id;
                    if (ClaudeJson.TryGetObject(message, "usage", out var startUsage))
                        MergeUsage(id, startUsage);
                }
                break;

            case "content_block_delta":
                if (!ClaudeJson.TryGetObject(ev, "delta", out var delta))
                    break;
                switch (ClaudeJson.GetString(delta, "type"))
                {
                    case "text_delta" when ClaudeJson.GetString(delta, "text") is { Length: > 0 } text:
                        MarkStreamed();
                        output.Add(_stamp.Text(text, _streamMessageId));
                        break;
                    case "thinking_delta" when ClaudeJson.GetString(delta, "thinking") is { Length: > 0 } thinking:
                        MarkStreamed();
                        output.Add(_stamp.Reasoning(thinking));
                        break;
                }
                break;

            case "message_delta":
                if (ClaudeJson.TryGetObject(ev, "delta", out var messageDelta) &&
                    ClaudeJson.GetString(messageDelta, "stop_reason") is { } stop)
                    _lastStopReason = stop;
                if (_streamMessageId is not null && ClaudeJson.TryGetObject(ev, "usage", out var deltaUsage))
                    MergeUsage(_streamMessageId, deltaUsage);
                break;

            case "message_stop":
                if (_streamMessageId is not null)
                    Flush(_streamMessageId, output);
                break;

            case "content_block_start" or "content_block_stop" or "ping":
                break;

            case "error":
                Diagnostic(output, "claude.stream_event.error", frame.Preview);
                break;

            default:
                Diagnostic(output, "claude.stream_event." + Label(ClaudeJson.GetString(ev, "type") ?? "none"), frame.Preview);
                break;
        }
    }

    private void MarkStreamed()
    {
        if (_streamMessageId is not null)
            _streamedMessages.Add(_streamMessageId);
    }

    private void OnAssistant(ClaudeStreamFrame frame, List<ProviderEvent> output)
    {
        if (!ClaudeJson.TryGetObject(frame.Root, "message", out var message))
        {
            Diagnostic(output, "claude.assistant.malformed", frame.Preview);
            return;
        }

        bool main = frame.IsMainChain;
        string? id = ClaudeJson.GetString(message, "id");
        if (main)
        {
            if (frame.Uuid is { Length: > 0 } uuid)
                _live.ObserveTranscriptRow(uuid);
            if (id is not null)
            {
                BeginMessage(id, output);
                if (ClaudeJson.TryGetObject(message, "usage", out var usage))
                    MergeUsage(id, usage);
            }
            if (ClaudeJson.GetString(message, "stop_reason") is { } stop)
                _lastStopReason = stop;
        }

        if (!ClaudeJson.TryGetArray(message, "content", out var blocks))
            return;
        bool streamed = id is not null && _streamedMessages.Contains(id);
        foreach (var block in blocks.EnumerateArray())
        {
            switch (ClaudeJson.GetString(block, "type"))
            {
                case "text":
                    if (main && !streamed && ClaudeJson.GetString(block, "text") is { Length: > 0 } text)
                        output.Add(_stamp.Text(text, id));
                    break;
                case "thinking":
                    if (main && !streamed && ClaudeJson.GetString(block, "thinking") is { Length: > 0 } thinking)
                        output.Add(_stamp.Reasoning(thinking));
                    break;
                case "redacted_thinking":
                    break;
                case "tool_use":
                    if (ClaudeJson.GetString(block, "id") is { Length: > 0 } toolId && _startedTools.Add(toolId))
                    {
                        string? input = block.TryGetProperty("input", out var inputElement) && inputElement.ValueKind != JsonValueKind.Null
                            ? inputElement.GetRawText()
                            : null;
                        output.Add(_stamp.ToolStarted(toolId, ClaudeJson.GetString(block, "name") ?? string.Empty, input,
                            frame.ParentToolUseId));
                    }
                    break;
                default:
                    Diagnostic(output, "claude.assistant.block." + Label(ClaudeJson.GetString(block, "type") ?? "none"), frame.Preview);
                    break;
            }
        }
    }

    private void OnUser(ClaudeStreamFrame frame, List<ProviderEvent> output)
    {
        if (frame.IsMainChain)
        {
            FlushCurrent(output);
            if (frame.Uuid is { Length: > 0 } uuid)
                _live.ObserveTranscriptRow(uuid);
            // Tool results are written before the next API call is sent, so their arrival precedes that request's start
            // (up to pipe latency, which the compaction safety margin absorbs). Never the processing time: it lags.
            _requestAnchor = frame.ReceivedAt == default ? _timeProvider.GetUtcNow() : frame.ReceivedAt;
        }

        if (!ClaudeJson.TryGetObject(frame.Root, "message", out var message) || !ClaudeJson.TryGetArray(message, "content", out var blocks))
            return;
        foreach (var block in blocks.EnumerateArray())
        {
            if (ClaudeJson.GetString(block, "type") != "tool_result" ||
                ClaudeJson.GetString(block, "tool_use_id") is not { Length: > 0 } toolId ||
                !_completedTools.Add(toolId))
                continue;
            string summary = Summarize(block);
            bool isError = ClaudeJson.GetBool(block, "is_error") ?? false;
            var outcome = !isError ? ToolCallOutcome.Succeeded
                : _wasDenied(toolId) || LooksDenied(summary) ? ToolCallOutcome.Denied
                : ToolCallOutcome.Failed;
            output.Add(_stamp.ToolCompleted(toolId, outcome, summary.Length == 0 ? null : summary));
        }
    }

    private void OnResult(ClaudeStreamFrame frame, List<ProviderEvent> output)
    {
        FlushCurrent(output);
        HasResult = true;
        var root = frame.Root;
        ResultSubtype = frame.Subtype;
        ResultIsError = ClaudeJson.GetBool(root, "is_error") ?? false;
        ResultText = ClaudeJson.GetString(root, "result");
        ResultDurationMs = ClaudeJson.GetInt64(root, "duration_ms");

        decimal cost = Math.Min(ClaudeJson.GetDecimal(root, "total_cost_usd") ?? 0m, MaxWireCostUsd);
        var usage = ClaudeJson.TryGetObject(root, "usage", out var usageElement)
            ? ReadUsage(usageElement) with { CostUsd = cost }
            : _accumulated with { CostUsd = cost };

        if (ClaudeJson.TryGetObject(root, "modelUsage", out var models))
        {
            long window = 0;
            foreach (var model in models.EnumerateObject())
                if (ClaudeJson.GetInt64(model.Value, "contextWindow") is { } w && w > window)
                    window = w;
            _live.ObserveContextWindow(window);
        }

        if (_live.InterruptRequested)
        {
            Terminal = _stamp.Completed(usage, TurnStopReason.Interrupted);
        }
        else
        {
            Terminal = (frame.Subtype, ResultIsError) switch
            {
                ("success", false) => _stamp.Completed(usage, MapStopReason(_lastStopReason)),
                ("error_max_turns", _) => _stamp.Completed(usage, TurnStopReason.ToolLimit),
                ("error_max_budget_usd", _) => _stamp.Completed(usage, TurnStopReason.BudgetExhausted),
                _ => Failure(root, frame.Subtype),
            };
        }
        output.Add(Terminal);
    }

    private ProviderEvent Failure(JsonElement root, string? subtype)
    {
        var sb = new StringBuilder();
        if (ClaudeJson.TryGetArray(root, "errors", out var errors))
            foreach (var error in errors.EnumerateArray())
                if (error.ValueKind == JsonValueKind.String && error.GetString() is { Length: > 0 } text)
                    sb.Append(sb.Length == 0 ? "" : "; ").Append(text);
        if (sb.Length == 0 && ResultText is { Length: > 0 } result)
            sb.Append(result);
        if (sb.Length == 0)
            sb.Append("Claude CLI reported ").Append(subtype ?? "an unknown result").Append('.');
        string message = ClaudeSecretRedactor.Scrub(sb.ToString(), 1024);
        var (kind, retryable) = Classify(message);
        return _stamp.Failed(kind, message, retryable);
    }

    private void BeginMessage(string id, List<ProviderEvent> output)
    {
        if (_currentMessageId is not null && !string.Equals(_currentMessageId, id, StringComparison.Ordinal))
            Flush(_currentMessageId, output);
        _currentMessageId = id;
        if (!_usage.ContainsKey(id))
            _usage[id] = new MessageUsage { Anchor = _requestAnchor };
    }

    private void MergeUsage(string id, JsonElement usage)
    {
        if (!_usage.TryGetValue(id, out var entry) || entry.Flushed)
            return;
        var read = ReadUsage(usage);
        entry.Input = Math.Max(entry.Input, read.Input);
        entry.Output = Math.Max(entry.Output, read.Output);
        entry.CacheRead = Math.Max(entry.CacheRead, read.CacheRead);
        entry.CacheWrite = Math.Max(entry.CacheWrite, read.CacheWrite);
        entry.Seen = true;
    }

    private void FlushCurrent(List<ProviderEvent>? output)
    {
        if (_currentMessageId is not null)
            Flush(_currentMessageId, output);
    }

    private void Flush(string id, List<ProviderEvent>? output)
    {
        if (string.Equals(_currentMessageId, id, StringComparison.Ordinal))
            _currentMessageId = null;
        if (!_usage.TryGetValue(id, out var entry) || entry.Flushed)
            return;
        entry.Flushed = true;
        if (!entry.Seen)
            return;
        var usage = Clamp(new TokenUsage(entry.Input, entry.Output, entry.CacheRead, entry.CacheWrite, 0, 0m));
        _accumulated = SaturatingAdd(_accumulated, usage);
        _live.Cache.RecordCacheActivity(entry.Anchor, usage.CacheRead, usage.CacheWrite);
        output?.Add(_stamp.Usage(usage, usage.Total, _live.ContextWindowTokens));
    }

    private void Diagnostic(List<ProviderEvent> output, string source, string payload)
    {
        if (_diagnostics >= _maxDiagnostics)
            return;
        _diagnostics++;
        output.Add(_stamp.Raw(source, ClaudeSecretRedactor.Scrub(payload, 512)));
    }

    private static TokenUsage ReadUsage(JsonElement usage) => Clamp(new(
        ClaudeJson.GetInt64(usage, "input_tokens") ?? 0,
        ClaudeJson.GetInt64(usage, "output_tokens") ?? 0,
        ClaudeJson.GetInt64(usage, "cache_read_input_tokens") ?? 0,
        ClaudeJson.GetInt64(usage, "cache_creation_input_tokens") ?? 0,
        0,
        0m));

    /// <summary>Clamps every count to [0, <see cref="MaxWireTokens"/>] and the cost to [0, <see cref="MaxWireCostUsd"/>].</summary>
    internal static TokenUsage Clamp(TokenUsage usage) => new(
        ClampTokens(usage.Input),
        ClampTokens(usage.Output),
        ClampTokens(usage.CacheRead),
        ClampTokens(usage.CacheWrite),
        ClampTokens(usage.Reasoning),
        Math.Clamp(usage.CostUsd, 0m, MaxWireCostUsd));

    /// <summary>Adds two usages without ever throwing: each count saturates at <see cref="MaxWireTokens"/>.</summary>
    internal static TokenUsage SaturatingAdd(TokenUsage left, TokenUsage right)
    {
        left = Clamp(left);
        right = Clamp(right);
        // Both operands are at most 2^53, so neither sum can overflow before it is clamped.
        return Clamp(new TokenUsage(left.Input + right.Input, left.Output + right.Output, left.CacheRead + right.CacheRead,
            left.CacheWrite + right.CacheWrite, left.Reasoning + right.Reasoning, left.CostUsd + right.CostUsd));
    }

    private static long ClampTokens(long tokens) => Math.Clamp(tokens, 0L, MaxWireTokens);

    private static string Summarize(JsonElement block)
    {
        if (!block.TryGetProperty("content", out var content))
            return string.Empty;
        string text;
        if (content.ValueKind == JsonValueKind.String)
        {
            text = content.GetString() ?? string.Empty;
        }
        else if (content.ValueKind == JsonValueKind.Array)
        {
            var sb = new StringBuilder();
            foreach (var item in content.EnumerateArray())
            {
                if (ClaudeJson.GetString(item, "type") == "text" && ClaudeJson.GetString(item, "text") is { } part)
                {
                    if (sb.Length > 0)
                        sb.Append('\n');
                    sb.Append(part);
                }
                if (sb.Length > MaxToolSummaryChars)
                    break;
            }
            text = sb.ToString();
        }
        else
        {
            return string.Empty;
        }
        return ClaudeSecretRedactor.Scrub(text, MaxToolSummaryChars);
    }

    private static bool LooksDenied(string summary) =>
        summary.Contains("requested permissions", StringComparison.OrdinalIgnoreCase)
        || summary.Contains("haven't granted", StringComparison.OrdinalIgnoreCase)
        || summary.Contains("doesn't want to proceed", StringComparison.OrdinalIgnoreCase)
        || summary.Contains("permission denied by", StringComparison.OrdinalIgnoreCase);

    internal static TurnStopReason MapStopReason(string? stopReason) => stopReason switch
    {
        "max_tokens" => TurnStopReason.MaxTokens,
        _ => TurnStopReason.EndTurn,
    };

    internal static (ProviderFailureKind Kind, bool Retryable) Classify(string message)
    {
        if (Contains(message, "rate limit") || Contains(message, "rate_limit") || Contains(message, "429"))
            return (ProviderFailureKind.RateLimited, true);
        if (Contains(message, "overloaded") || Contains(message, "529"))
            return (ProviderFailureKind.Overloaded, true);
        if (Contains(message, "invalid api key") || Contains(message, "/login") || Contains(message, "authentication") ||
            Contains(message, "unauthorized") || Contains(message, "401") || Contains(message, "oauth token"))
            return (ProviderFailureKind.Authentication, false);
        if (Contains(message, "prompt is too long") || Contains(message, "context window") || Contains(message, "context length"))
            return (ProviderFailureKind.ContextOverflow, false);
        return (ProviderFailureKind.Unknown, false);

        static bool Contains(string text, string needle) => text.Contains(needle, StringComparison.OrdinalIgnoreCase);
    }

    private static string Label(string value)
    {
        var sb = new StringBuilder(Math.Min(value.Length, 40));
        foreach (char ch in value)
        {
            if (sb.Length >= 40)
                break;
            sb.Append(char.IsAsciiLetterOrDigit(ch) || ch is '_' or '-' or '.' ? char.ToLowerInvariant(ch) : '_');
        }
        return sb.Length == 0 ? "none" : sb.ToString();
    }

    private static string FirstLine(string text)
    {
        var span = text.AsSpan().Trim();
        int newline = span.IndexOfAny('\r', '\n');
        return (newline >= 0 ? span[..newline] : span).ToString();
    }

    private sealed class MessageUsage
    {
        public required DateTimeOffset Anchor { get; init; }
        public long Input { get; set; }
        public long Output { get; set; }
        public long CacheRead { get; set; }
        public long CacheWrite { get; set; }
        public bool Seen { get; set; }
        public bool Flushed { get; set; }
    }
}
