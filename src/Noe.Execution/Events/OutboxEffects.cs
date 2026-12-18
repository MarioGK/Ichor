using System.Collections.Concurrent;
using System.Collections.Frozen;
using System.Diagnostics.CodeAnalysis;
using System.Net;
using System.Text.Json;
using Noe.Contracts.Providers;
using Noe.Contracts.Queues;
using Noe.Primitives;

namespace Noe.Execution.Events;

/// <summary>A request to enqueue one owner-local effect on the <c>effects</c> outbox.</summary>
public sealed record OutboxEffectRequest
{
    /// <summary>Handler registry key, for example <c>turn.run</c>, <c>control.interrupt</c>, <c>title.generate</c>.</summary>
    public required string EffectType { get; init; }

    /// <summary>One of <c>Control</c>, <c>Turns</c>, <c>Titles</c>, <c>Housekeeping</c>.</summary>
    public required QueueLane Lane { get; init; }

    public required ThreadId ThreadId { get; init; }

    /// <summary>The owner epoch the producing process held when it planned the effect.</summary>
    public required OwnerEpoch OwnerEpoch { get; init; }

    /// <summary>Handler payload (a JSON value). Never logged or copied into telemetry.</summary>
    public string PayloadJson { get; init; } = "{}";

    /// <summary>Stable effect identity; generated when omitted.</summary>
    public EffectId? EffectId { get; init; }

    public RunId? RunId { get; init; }

    /// <summary>Typed attempt identity bound to this effect, persisted in envelope metadata for safe retirement.</summary>
    public RunAttemptId? AttemptId { get; init; }

    /// <summary>Foreground human work: may take the reserved <c>turns</c> permit and dequeues ahead of background work.</summary>
    public bool Foreground { get; init; }

    /// <summary>Queue idempotency key; defaults to <c>effect:{EffectId}</c>.</summary>
    public string? IdempotencyKey { get; init; }

    public DateTimeOffset? NotBefore { get; init; }
    public int? MaxAttempts { get; init; }
    public AuthorityTerm AuthorityTerm { get; init; }
    public string? CorrelationId { get; init; }
}

/// <summary>Result of a successful enqueue.</summary>
public sealed record OutboxEnqueueReceipt(EffectId EffectId, string IdempotencyKey, QueueLane Lane, string OrderingKey, EnqueueResult? Queue);

/// <summary>
/// The JSON envelope stored as <c>payload_json</c> of an <c>effects</c> queue item. It binds the item to the producing
/// process incarnation and to <c>(threadId, ownerEpoch)</c>.
/// </summary>
public sealed record OutboxEnvelope(
    EffectId EffectId,
    string EffectType,
    QueueLane Lane,
    ThreadId ThreadId,
    OwnerEpoch OwnerEpoch,
    Guid ProcessIncarnation,
    bool Foreground,
    RunId? RunId,
    DateTimeOffset EnqueuedAt,
    string PayloadJson,
    RunAttemptId? AttemptId = null)
{
    public const int CurrentVersion = 1;

    public string Serialize()
    {
        using var buffer = new JsonBuffer();
        var writer = buffer.Writer;
        writer.WriteStartObject();
        writer.WriteNumber("v", CurrentVersion);
        writer.WriteString("effectId", EffectId.Value);
        writer.WriteString("effectType", EffectType);
        writer.WriteString("lane", LaneName(Lane));
        writer.WriteString("threadId", ThreadId.Value);
        writer.WriteNumber("ownerEpoch", OwnerEpoch.Value);
        writer.WriteString("incarnation", ProcessIncarnation.ToString("D"));
        writer.WriteBoolean("foreground", Foreground);
        if (RunId is { } runId)
            writer.WriteString("runId", runId.Value);
        if (AttemptId is { } attemptId)
            writer.WriteString("attemptId", attemptId.Value);
        writer.WriteNumber("enqueuedAtMs", EnqueuedAt.ToUnixTimeMilliseconds());
        writer.WritePropertyName("payload");
        writer.WriteRawValue(PayloadJson);
        writer.WriteEndObject();
        return buffer.ToUtf8String();
    }

    public static bool TryParse(string? json, [NotNullWhen(true)] out OutboxEnvelope? envelope)
    {
        envelope = null;
        if (string.IsNullOrWhiteSpace(json))
            return false;
        try
        {
            using var document = JsonDocument.Parse(json);
            var root = document.RootElement;
            if (root.ValueKind != JsonValueKind.Object
                || !root.TryGetProperty("v", out var version) || version.GetInt32() != CurrentVersion
                || !TryGetString(root, "effectId", out var effectId) || !Primitives.EffectId.TryParse(effectId, out var parsedEffectId)
                || !TryGetString(root, "effectType", out var effectType) || string.IsNullOrWhiteSpace(effectType)
                || !TryGetString(root, "lane", out var laneText) || !TryParseLane(laneText, out var lane)
                || !TryGetString(root, "threadId", out var threadText) || !ThreadId.TryParse(threadText, out var threadId)
                || !root.TryGetProperty("ownerEpoch", out var epochElement) || !epochElement.TryGetInt64(out long epoch) || epoch < 0
                || !TryGetString(root, "incarnation", out var incarnationText) || !Guid.TryParse(incarnationText, out var incarnation)
                || !root.TryGetProperty("enqueuedAtMs", out var enqueuedElement) || !enqueuedElement.TryGetInt64(out long enqueuedAtMs)
                || !root.TryGetProperty("payload", out var payload))
            {
                return false;
            }

            RunId? runId = null;
            if (TryGetString(root, "runId", out var runText))
            {
                if (!Primitives.RunId.TryParse(runText, out var parsedRun))
                    return false;
                runId = parsedRun;
            }

            RunAttemptId? attemptId = null;
            if (TryGetString(root, "attemptId", out var attemptText))
            {
                if (!RunAttemptId.TryParse(attemptText, out var parsedAttempt))
                    return false;
                attemptId = parsedAttempt;
            }

            bool foreground = root.TryGetProperty("foreground", out var fg) && fg.ValueKind == JsonValueKind.True;
            envelope = new OutboxEnvelope(parsedEffectId, effectType, lane, threadId, new OwnerEpoch(epoch), incarnation, foreground,
                runId, DateTimeOffset.FromUnixTimeMilliseconds(enqueuedAtMs), payload.GetRawText(), attemptId);
            return true;
        }
        catch (Exception ex) when (ex is JsonException or FormatException or InvalidOperationException or ArgumentException)
        {
            return false;
        }
    }

    public static string LaneName(QueueLane lane) => lane switch
    {
        QueueLane.Control => "control",
        QueueLane.Turns => "turns",
        QueueLane.Titles => "titles",
        QueueLane.Housekeeping => "housekeeping",
        _ => "default",
    };

    public static bool TryParseLane(string? text, out QueueLane lane)
    {
        switch (text)
        {
            case "control": lane = QueueLane.Control; return true;
            case "turns": lane = QueueLane.Turns; return true;
            case "titles": lane = QueueLane.Titles; return true;
            case "housekeeping": lane = QueueLane.Housekeeping; return true;
            default: lane = QueueLane.Default; return false;
        }
    }

    private static bool TryGetString(JsonElement root, string name, [NotNullWhen(true)] out string? value)
    {
        value = root.TryGetProperty(name, out var element) && element.ValueKind == JsonValueKind.String ? element.GetString() : null;
        return value is not null;
    }
}

/// <summary>What a handler sees when an effect is dispatched.</summary>
public sealed record OutboxEffectContext(
    OutboxEnvelope Envelope,
    int Attempt,
    int MaxAttempts,
    Guid ProcessIncarnation,
    QueueLease Lease)
{
    public EffectId EffectId => Envelope.EffectId;
    public string EffectType => Envelope.EffectType;
    public QueueLane Lane => Envelope.Lane;
    public ThreadId ThreadId => Envelope.ThreadId;
    public OwnerEpoch OwnerEpoch => Envelope.OwnerEpoch;
    public RunId? RunId => Envelope.RunId;
    public RunAttemptId? AttemptId => Envelope.AttemptId;
    public bool Foreground => Envelope.Foreground;
    public string PayloadJson => Envelope.PayloadJson;
}

public enum OutboxEffectStatus { Succeeded, Retry, Failed }

/// <summary>Failure classification used for nack (retryable) versus dead-letter (non-retryable) decisions.</summary>
public enum OutboxFailureClass
{
    Transient,
    RateLimited,
    Timeout,
    Conflict,
    InvalidPayload,
    UnknownEffectType,
    StaleOwnership,
    Permanent,
}

/// <summary>Outcome a handler returns. Exceptions are classified by <see cref="OutboxFailureClassifier"/>.</summary>
public readonly record struct OutboxEffectResult(OutboxEffectStatus Status, OutboxFailureClass? Failure, string? Reason, TimeSpan? RetryAfter)
{
    public static OutboxEffectResult Success { get; } = new(OutboxEffectStatus.Succeeded, null, null, null);

    public static OutboxEffectResult Retry(OutboxFailureClass failure, string reason, TimeSpan? retryAfter = null) =>
        OutboxFailureClassifier.IsRetryable(failure)
            ? new(OutboxEffectStatus.Retry, failure, reason, retryAfter)
            : throw new ArgumentException($"{failure} is not a retryable failure class.", nameof(failure));

    public static OutboxEffectResult Fail(OutboxFailureClass failure, string reason) =>
        new(OutboxEffectStatus.Failed, failure, reason, null);
}

/// <summary>An exception that carries an explicit failure classification.</summary>
public sealed class OutboxEffectException : Exception
{
    public OutboxEffectException(OutboxFailureClass failure, string message, TimeSpan? retryAfter = null, Exception? innerException = null)
        : base(message, innerException)
    {
        Failure = failure;
        RetryAfter = retryAfter;
    }

    public OutboxFailureClass Failure { get; }
    public TimeSpan? RetryAfter { get; }
}

public static class OutboxFailureClassifier
{
    public static bool IsRetryable(OutboxFailureClass failure) =>
        failure is OutboxFailureClass.Transient or OutboxFailureClass.RateLimited or OutboxFailureClass.Timeout or OutboxFailureClass.Conflict;

    public static OutboxFailureClass Classify(Exception exception)
    {
        ArgumentNullException.ThrowIfNull(exception);
        return exception switch
        {
            OutboxEffectException effect => effect.Failure,
            TimeoutException => OutboxFailureClass.Timeout,
            HttpRequestException { StatusCode: HttpStatusCode.TooManyRequests } => OutboxFailureClass.RateLimited,
            HttpRequestException { StatusCode: HttpStatusCode.Conflict } => OutboxFailureClass.Conflict,
            HttpRequestException { StatusCode: HttpStatusCode.RequestTimeout } => OutboxFailureClass.Timeout,
            HttpRequestException { StatusCode: { } status } when (int)status is >= 400 and < 500 => OutboxFailureClass.Permanent,
            HttpRequestException => OutboxFailureClass.Transient,
            IOException => OutboxFailureClass.Transient,
            JsonException or FormatException or ArgumentException => OutboxFailureClass.InvalidPayload,
            NotSupportedException or NotImplementedException => OutboxFailureClass.Permanent,
            _ => OutboxFailureClass.Transient,
        };
    }

    /// <summary>Stable, PII-free queue failure code.</summary>
    public static string Code(OutboxFailureClass failure) => failure switch
    {
        OutboxFailureClass.Transient => "transient",
        OutboxFailureClass.RateLimited => "rate_limited",
        OutboxFailureClass.Timeout => "timeout",
        OutboxFailureClass.Conflict => "conflict",
        OutboxFailureClass.InvalidPayload => "invalid_payload",
        OutboxFailureClass.UnknownEffectType => "unknown_effect_type",
        OutboxFailureClass.StaleOwnership => "stale_ownership",
        _ => "permanent",
    };
}

/// <summary>Dispatches one effect type. Handlers must be idempotent per <see cref="OutboxEffectContext.EffectId"/>.</summary>
public interface IOutboxEffectHandler
{
    string EffectType { get; }
    ValueTask<OutboxEffectResult> HandleAsync(OutboxEffectContext context, CancellationToken ct);
}

/// <summary>The <c>EffectType</c> → handler registry.</summary>
public sealed class OutboxEffectHandlerRegistry
{
    private readonly ConcurrentDictionary<string, IOutboxEffectHandler> _handlers = new(StringComparer.Ordinal);

    public OutboxEffectHandlerRegistry(IEnumerable<IOutboxEffectHandler>? handlers = null)
    {
        foreach (var handler in handlers ?? [])
            Register(handler);
    }

    public IReadOnlyCollection<string> EffectTypes => _handlers.Keys.ToFrozenSet(StringComparer.Ordinal);

    public void Register(IOutboxEffectHandler handler)
    {
        ArgumentNullException.ThrowIfNull(handler);
        ArgumentException.ThrowIfNullOrWhiteSpace(handler.EffectType);
        if (!_handlers.TryAdd(handler.EffectType, handler))
            throw new InvalidOperationException($"An outbox handler for effect type '{handler.EffectType}' is already registered.");
    }

    public bool TryGet(string effectType, [NotNullWhen(true)] out IOutboxEffectHandler? handler) =>
        _handlers.TryGetValue(effectType, out handler);

    public bool Contains(string effectType) => _handlers.ContainsKey(effectType);
}

public enum OutboxRetirementReason
{
    /// <summary>Produced by an earlier process boot; process-bound effects are never replayed across a restart.</summary>
    StaleIncarnation,

    /// <summary>Produced under an owner epoch that has since been superseded (ownership moved or was lost).</summary>
    StaleEpoch,
}

/// <summary>Record of an effect that was retired instead of dispatched.</summary>
public sealed record OutboxRetirement(
    EffectId EffectId,
    string EffectType,
    QueueLane Lane,
    ThreadId ThreadId,
    OwnerEpoch OwnerEpoch,
    Guid ProcessIncarnation,
    RunId? RunId,
    OutboxRetirementReason Reason,
    bool WasInFlight,
    long? QueueItemId,
    DateTimeOffset RetiredAt);

/// <summary>Sink of retirement records (metrics, audit, recoverability dashboard).</summary>
public interface IOutboxRetirementLog
{
    void Record(OutboxRetirement retirement);
    IReadOnlyList<OutboxRetirement> Snapshot();
}

/// <summary>Bounded, thread-safe in-memory retirement log.</summary>
public sealed class InMemoryOutboxRetirementLog(int capacity = 4096) : IOutboxRetirementLog
{
    private readonly Lock _gate = new();
    private readonly Queue<OutboxRetirement> _entries = new();
    private readonly int _capacity = capacity > 0 ? capacity : throw new ArgumentOutOfRangeException(nameof(capacity));

    public void Record(OutboxRetirement retirement)
    {
        ArgumentNullException.ThrowIfNull(retirement);
        lock (_gate)
        {
            if (_entries.Count == _capacity)
                _entries.Dequeue();
            _entries.Enqueue(retirement);
        }
    }

    public IReadOnlyList<OutboxRetirement> Snapshot()
    {
        lock (_gate)
            return [.. _entries];
    }
}

/// <summary>Summary of a retirement pass.</summary>
public sealed record OutboxRetirementReport(int Retired, int InFlightCancelled, int Released, int DeadLettered, int Deferred)
{
    public static OutboxRetirementReport Empty { get; } = new(0, 0, 0, 0, 0);
}

/// <summary>Terminal disposition of one processed lease.</summary>
public enum OutboxDispatchOutcome { Acked, Requeued, DeadLettered, Retired, Released, LeaseLost, Abandoned }

/// <summary>
/// Optional producer hook: the execution event sink asks it which effects to enqueue for an ingested provider event
/// (for example a <c>title.generate</c> effect after the first completed turn).
/// </summary>
public interface IOutboxEffectPlanner
{
    IReadOnlyList<OutboxEffectRequest> Plan(ProviderSession session, ProviderEvent providerEvent);
}

/// <summary>Enqueue side of the outbox, used by producers that must not depend on the full worker surface.</summary>
public interface IOutboxEffectEnqueuer
{
    ValueTask<NoeResult<OutboxEnqueueReceipt>> EnqueueAsync(OutboxEffectRequest request, CancellationToken ct);
}
