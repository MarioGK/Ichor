using System.Collections.Concurrent;

namespace Noe.Events.Breakers;

/// <summary>
/// Per-handler rate and consecutive-failure breaker settings (§16.2).
/// </summary>
public sealed class HandlerCircuitBreakerOptions
{
    public const int DefaultMaxRunsPerHour = 60;
    public const int DefaultMaxRunsPerDay = 500;
    public const int DefaultConsecutiveFailureThreshold = 10;
    public const int DefaultMaxSkippedHistory = 10_000;

    public int MaxRunsPerHour { get; init; } = DefaultMaxRunsPerHour;

    public int MaxRunsPerDay { get; init; } = DefaultMaxRunsPerDay;

    public int ConsecutiveFailureThreshold { get; init; } = DefaultConsecutiveFailureThreshold;

    public int MaxSkippedHistory { get; init; } = DefaultMaxSkippedHistory;

    internal void Validate()
    {
        if (MaxRunsPerHour < 1)
        {
            throw new ArgumentOutOfRangeException(nameof(MaxRunsPerHour), MaxRunsPerHour, "MaxRunsPerHour must be at least 1.");
        }

        if (MaxRunsPerDay < 1)
        {
            throw new ArgumentOutOfRangeException(nameof(MaxRunsPerDay), MaxRunsPerDay, "MaxRunsPerDay must be at least 1.");
        }

        if (ConsecutiveFailureThreshold < 1)
        {
            throw new ArgumentOutOfRangeException(
                nameof(ConsecutiveFailureThreshold),
                ConsecutiveFailureThreshold,
                "ConsecutiveFailureThreshold must be at least 1.");
        }

        if (MaxSkippedHistory < 1)
        {
            throw new ArgumentOutOfRangeException(
                nameof(MaxSkippedHistory),
                MaxSkippedHistory,
                "MaxSkippedHistory must be at least 1.");
        }
    }
}

/// <summary>
/// Explicit admission decision returned by <see cref="HandlerCircuitBreaker"/>.
/// </summary>
public sealed record HandlerExecutionDecision(
    bool Allowed,
    SkipReason SkipReason,
    string HandlerId,
    DateTimeOffset DecidedAt,
    int RunsInLastHour,
    int RunsInLastDay,
    int ConsecutiveFailures,
    bool RaisesNeedsYou = false,
    DateTimeOffset? RetryAfter = null,
    string? Detail = null);

/// <summary>
/// Result of recording a handler failure, indicating whether the failure crossed the auto-disable threshold.
/// </summary>
public sealed record HandlerFailureOutcome(
    string HandlerId,
    int ConsecutiveFailures,
    bool AutoDisabled,
    bool JustAutoDisabled,
    bool RaisesNeedsYou,
    DateTimeOffset RecordedAt,
    string? LastFailureReason);

/// <summary>
/// Visible audit record emitted whenever a handler run is skipped by a breaker or feedback suppressor.
/// </summary>
public sealed record SkippedRunRecord(
    string HandlerId,
    SkipReason Reason,
    DateTimeOffset OccurredAt,
    string? EventId = null,
    string? Detail = null);

/// <summary>
/// Read-only snapshot of a handler's current breaker state.
/// </summary>
public sealed record HandlerBreakerState(
    string HandlerId,
    bool IsAutoDisabled,
    int ConsecutiveFailures,
    int RunsInLastHour,
    int RunsInLastDay,
    long TotalSkippedRuns,
    DateTimeOffset? AutoDisabledAt,
    string? LastFailureReason);

/// <summary>
/// Per-handler rate limiter and consecutive-failure circuit breaker (§16.2).
/// Enforces rolling hourly (default 60) and daily (default 500) run caps, auto-disables handlers after
/// 10 consecutive failures (resets streak on any success), and records every skipped run visibly with an explicit <see cref="SkipReason"/>.
/// </summary>
public sealed class HandlerCircuitBreaker
{
    private static readonly TimeSpan HourWindow = TimeSpan.FromHours(1);
    private static readonly TimeSpan DayWindow = TimeSpan.FromDays(1);

    private readonly HandlerCircuitBreakerOptions _defaultOptions;
    private readonly TimeProvider _timeProvider;
    private readonly Action<SkippedRunRecord>? _onSkipped;
    private readonly ConcurrentDictionary<string, HandlerState> _handlers = new(StringComparer.Ordinal);
    private readonly Lock _skippedSync = new();
    private readonly Queue<SkippedRunRecord> _skippedHistory = new();

    public HandlerCircuitBreaker(
        HandlerCircuitBreakerOptions? defaultOptions = null,
        TimeProvider? timeProvider = null,
        Action<SkippedRunRecord>? onSkipped = null)
    {
        _defaultOptions = defaultOptions ?? new HandlerCircuitBreakerOptions();
        _defaultOptions.Validate();
        _timeProvider = timeProvider ?? TimeProvider.System;
        _onSkipped = onSkipped;
    }

    /// <summary>
    /// Overrides breaker thresholds for a specific handler.
    /// </summary>
    public void ConfigureHandler(string handlerId, HandlerCircuitBreakerOptions options)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(handlerId);
        ArgumentNullException.ThrowIfNull(options);
        options.Validate();

        var state = GetOrCreateState(handlerId);
        lock (state.Sync)
        {
            state.Options = options;
        }
    }

    /// <summary>
    /// Evaluates self-feedback / causation depth via <paramref name="suppressor"/> and then checks handler circuit breaker caps.
    /// Guarantees every refusal returns an explicit <see cref="SkipReason"/> and records a visible <see cref="SkippedRunRecord"/>.
    /// </summary>
    public HandlerExecutionDecision TryAcquireRun(
        string handlerId,
        SelfFeedbackSuppressor suppressor,
        FeedbackCheckRequest feedbackRequest,
        string? eventId = null)
    {
        ArgumentNullException.ThrowIfNull(suppressor);
        ArgumentNullException.ThrowIfNull(feedbackRequest);

        var feedback = suppressor.Evaluate(feedbackRequest);
        return TryAcquireRun(handlerId, feedback, eventId);
    }

    /// <summary>
    /// Attempts to acquire an execution slot for <paramref name="handlerId"/>, optionally incorporating a prior <see cref="FeedbackEvaluation"/>.
    /// Never silently drops runs; returns explicit <see cref="SkipReason"/> and logs every skip visibly.
    /// </summary>
    public HandlerExecutionDecision TryAcquireRun(
        string handlerId,
        FeedbackEvaluation? feedback = null,
        string? eventId = null)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(handlerId);

        var now = _timeProvider.GetUtcNow();
        var state = GetOrCreateState(handlerId);

        SkippedRunRecord? skippedRecord = null;
        HandlerExecutionDecision decision;

        lock (state.Sync)
        {
            PruneExpiredRunsLocked(state, now);
            var (runsInHour, oldestInHour) = CountRunsInLastHourLocked(state, now);
            var runsInDay = state.RunTimestamps.Count;
            var opts = state.Options;

            if (feedback is { ShouldSuppress: true })
            {
                state.TotalSkippedRuns++;
                var detail = feedback.Detail ?? $"Suppressed due to {feedback.SkipReason}.";
                skippedRecord = new SkippedRunRecord(handlerId, feedback.SkipReason, now, eventId, detail);
                decision = new HandlerExecutionDecision(
                    Allowed: false,
                    SkipReason: feedback.SkipReason,
                    HandlerId: handlerId,
                    DecidedAt: now,
                    RunsInLastHour: runsInHour,
                    RunsInLastDay: runsInDay,
                    ConsecutiveFailures: state.ConsecutiveFailures,
                    RaisesNeedsYou: false,
                    RetryAfter: null,
                    Detail: detail);
            }
            else if (state.IsAutoDisabled)
            {
                state.TotalSkippedRuns++;
                var detail = $"Handler '{handlerId}' is auto-disabled after {state.ConsecutiveFailures} consecutive failures.";
                skippedRecord = new SkippedRunRecord(handlerId, SkipReason.AutoDisabled, now, eventId, detail);
                decision = new HandlerExecutionDecision(
                    Allowed: false,
                    SkipReason: SkipReason.AutoDisabled,
                    HandlerId: handlerId,
                    DecidedAt: now,
                    RunsInLastHour: runsInHour,
                    RunsInLastDay: runsInDay,
                    ConsecutiveFailures: state.ConsecutiveFailures,
                    RaisesNeedsYou: true,
                    RetryAfter: null,
                    Detail: detail);
            }
            else if (runsInHour >= opts.MaxRunsPerHour)
            {
                state.TotalSkippedRuns++;
                var retryAfter = oldestInHour.HasValue ? oldestInHour.Value + HourWindow : now + HourWindow;
                var detail = $"Handler '{handlerId}' reached hourly cap ({runsInHour}/{opts.MaxRunsPerHour}).";
                skippedRecord = new SkippedRunRecord(handlerId, SkipReason.HourlyCapExceeded, now, eventId, detail);
                decision = new HandlerExecutionDecision(
                    Allowed: false,
                    SkipReason: SkipReason.HourlyCapExceeded,
                    HandlerId: handlerId,
                    DecidedAt: now,
                    RunsInLastHour: runsInHour,
                    RunsInLastDay: runsInDay,
                    ConsecutiveFailures: state.ConsecutiveFailures,
                    RaisesNeedsYou: false,
                    RetryAfter: retryAfter,
                    Detail: detail);
            }
            else if (runsInDay >= opts.MaxRunsPerDay)
            {
                state.TotalSkippedRuns++;
                var oldestInDay = state.RunTimestamps.Peek();
                var retryAfter = oldestInDay + DayWindow;
                var detail = $"Handler '{handlerId}' reached daily cap ({runsInDay}/{opts.MaxRunsPerDay}).";
                skippedRecord = new SkippedRunRecord(handlerId, SkipReason.DailyCapExceeded, now, eventId, detail);
                decision = new HandlerExecutionDecision(
                    Allowed: false,
                    SkipReason: SkipReason.DailyCapExceeded,
                    HandlerId: handlerId,
                    DecidedAt: now,
                    RunsInLastHour: runsInHour,
                    RunsInLastDay: runsInDay,
                    ConsecutiveFailures: state.ConsecutiveFailures,
                    RaisesNeedsYou: false,
                    RetryAfter: retryAfter,
                    Detail: detail);
            }
            else
            {
                state.RunTimestamps.Enqueue(now);
                decision = new HandlerExecutionDecision(
                    Allowed: true,
                    SkipReason: SkipReason.None,
                    HandlerId: handlerId,
                    DecidedAt: now,
                    RunsInLastHour: runsInHour + 1,
                    RunsInLastDay: runsInDay + 1,
                    ConsecutiveFailures: state.ConsecutiveFailures);
            }
        }

        if (skippedRecord is not null)
        {
            RecordSkippedRun(skippedRecord);
        }

        return decision;
    }

    /// <summary>
    /// Records a successful handler run and resets its consecutive failure streak to zero.
    /// </summary>
    public void RecordSuccess(string handlerId)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(handlerId);

        var state = GetOrCreateState(handlerId);
        lock (state.Sync)
        {
            if (state.IsAutoDisabled)
            {
                return;
            }

            state.ConsecutiveFailures = 0;
            state.LastFailureReason = null;
        }
    }

    /// <summary>
    /// Records a failed handler run. Auto-disables the handler once it reaches
    /// <see cref="HandlerCircuitBreakerOptions.ConsecutiveFailureThreshold"/> (default 10) consecutive failures.
    /// </summary>
    public HandlerFailureOutcome RecordFailure(string handlerId, string? reason = null)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(handlerId);

        var now = _timeProvider.GetUtcNow();
        var state = GetOrCreateState(handlerId);

        lock (state.Sync)
        {
            state.ConsecutiveFailures++;
            state.LastFailureReason = reason;

            var justDisabled = false;
            if (!state.IsAutoDisabled && state.ConsecutiveFailures >= state.Options.ConsecutiveFailureThreshold)
            {
                state.IsAutoDisabled = true;
                state.AutoDisabledAt = now;
                justDisabled = true;
            }

            return new HandlerFailureOutcome(
                HandlerId: handlerId,
                ConsecutiveFailures: state.ConsecutiveFailures,
                AutoDisabled: state.IsAutoDisabled,
                JustAutoDisabled: justDisabled,
                RaisesNeedsYou: justDisabled,
                RecordedAt: now,
                LastFailureReason: state.LastFailureReason);
        }
    }

    /// <summary>
    /// Explicitly re-enables an auto-disabled handler and clears its consecutive failure streak.
    /// </summary>
    public void ReEnable(string handlerId)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(handlerId);

        var state = GetOrCreateState(handlerId);
        lock (state.Sync)
        {
            state.IsAutoDisabled = false;
            state.AutoDisabledAt = null;
            state.ConsecutiveFailures = 0;
            state.LastFailureReason = null;
        }
    }

    /// <summary>
    /// Returns a point-in-time snapshot of a handler's breaker counters and auto-disable state.
    /// </summary>
    public HandlerBreakerState GetState(string handlerId)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(handlerId);

        var now = _timeProvider.GetUtcNow();
        if (!_handlers.TryGetValue(handlerId, out var state))
        {
            return new HandlerBreakerState(handlerId, false, 0, 0, 0, 0, null, null);
        }

        lock (state.Sync)
        {
            PruneExpiredRunsLocked(state, now);
            var (runsInHour, _) = CountRunsInLastHourLocked(state, now);
            return new HandlerBreakerState(
                HandlerId: handlerId,
                IsAutoDisabled: state.IsAutoDisabled,
                ConsecutiveFailures: state.ConsecutiveFailures,
                RunsInLastHour: runsInHour,
                RunsInLastDay: state.RunTimestamps.Count,
                TotalSkippedRuns: state.TotalSkippedRuns,
                AutoDisabledAt: state.AutoDisabledAt,
                LastFailureReason: state.LastFailureReason);
        }
    }

    /// <summary>
    /// Returns visibly recorded skipped runs, optionally filtered to a single handler.
    /// </summary>
    public IReadOnlyList<SkippedRunRecord> GetSkippedRuns(string? handlerId = null)
    {
        lock (_skippedSync)
        {
            if (handlerId is null)
            {
                return _skippedHistory.ToArray();
            }

            var filtered = new List<SkippedRunRecord>();
            foreach (var record in _skippedHistory)
            {
                if (string.Equals(record.HandlerId, handlerId, StringComparison.Ordinal))
                {
                    filtered.Add(record);
                }
            }

            return filtered;
        }
    }

    private HandlerState GetOrCreateState(string handlerId) =>
        _handlers.GetOrAdd(handlerId, _ => new HandlerState(_defaultOptions));

    private void RecordSkippedRun(SkippedRunRecord record)
    {
        lock (_skippedSync)
        {
            while (_skippedHistory.Count >= _defaultOptions.MaxSkippedHistory)
            {
                _skippedHistory.Dequeue();
            }

            _skippedHistory.Enqueue(record);
        }

        _onSkipped?.Invoke(record);
    }

    private static void PruneExpiredRunsLocked(HandlerState state, DateTimeOffset now)
    {
        var dayCutoff = now - DayWindow;
        while (state.RunTimestamps.Count > 0 && state.RunTimestamps.Peek() <= dayCutoff)
        {
            state.RunTimestamps.Dequeue();
        }
    }

    private static (int Count, DateTimeOffset? Oldest) CountRunsInLastHourLocked(HandlerState state, DateTimeOffset now)
    {
        var hourCutoff = now - HourWindow;
        var count = 0;
        DateTimeOffset? oldest = null;

        foreach (var ts in state.RunTimestamps)
        {
            if (ts > hourCutoff)
            {
                oldest ??= ts;
                count++;
            }
        }

        return (count, oldest);
    }

    private sealed class HandlerState(HandlerCircuitBreakerOptions options)
    {
        public Lock Sync { get; } = new();

        public HandlerCircuitBreakerOptions Options { get; set; } = options;

        public Queue<DateTimeOffset> RunTimestamps { get; } = new();

        public int ConsecutiveFailures { get; set; }

        public bool IsAutoDisabled { get; set; }

        public DateTimeOffset? AutoDisabledAt { get; set; }

        public string? LastFailureReason { get; set; }

        public long TotalSkippedRuns { get; set; }
    }
}
