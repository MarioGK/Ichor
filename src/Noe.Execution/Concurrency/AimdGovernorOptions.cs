using System.Text.RegularExpressions;

namespace Noe.Execution.Concurrency;

/// <summary>
/// Configuration for <see cref="AimdConcurrencyGovernor"/>.
/// Defaults match t3code <c>DelegateLaunches.ts</c> (30 s observation window, 24 max recovery window, 2 s backoff base).
/// </summary>
public sealed record AimdGovernorOptions
{
    public static readonly TimeSpan DefaultObservationWindow = TimeSpan.FromSeconds(30);
    public const int DefaultMaxRecoveryWindow = 24;
    public static readonly TimeSpan DefaultBackoffBase = TimeSpan.FromSeconds(2);
    public static readonly TimeSpan DefaultIdleResetWindow = TimeSpan.FromMinutes(5);

    /// <summary>
    /// Window over which concurrent pressure signals coalesce into a single window reduction
    /// and recent launches are sampled. Defaults to 30 seconds.
    /// </summary>
    public TimeSpan ObservationWindow { get; init; } = DefaultObservationWindow;

    /// <summary>
    /// Upper recovery ceiling. Reaching this limit during additive recovery transitions
    /// the instance back to <see cref="AimdPressurePhase.Healthy"/>. Defaults to 24.
    /// </summary>
    public int MaxRecoveryWindow { get; init; } = DefaultMaxRecoveryWindow;

    /// <summary>
    /// Base backoff duration when a pressure signal carries no explicit retry-after or reset deadline,
    /// and numerator for recovery launch pacing (<c>ceil(BackoffBase / Limit)</c>). Defaults to 2 seconds.
    /// </summary>
    public TimeSpan BackoffBase { get; init; } = DefaultBackoffBase;

    /// <summary>
    /// Idle period after <c>BlockedUntil</c> with no active permits or recent starts after which
    /// a degraded instance lazily resets to <see cref="AimdPressurePhase.Healthy"/>. Defaults to 5 minutes.
    /// </summary>
    public TimeSpan IdleResetWindow { get; init; } = DefaultIdleResetWindow;

    /// <summary>
    /// Optional per-instance concurrency ceiling enforced even while <see cref="AimdPressurePhase.Healthy"/>.
    /// When <see langword="null"/>, healthy instances are unconstrained by the AIMD governor.
    /// </summary>
    public int? DefaultMaxConcurrency { get; init; }

    public void Validate()
    {
        if (ObservationWindow <= TimeSpan.Zero)
        {
            throw new ArgumentOutOfRangeException(
                nameof(ObservationWindow),
                ObservationWindow,
                "ObservationWindow must be positive.");
        }

        if (MaxRecoveryWindow < 1)
        {
            throw new ArgumentOutOfRangeException(
                nameof(MaxRecoveryWindow),
                MaxRecoveryWindow,
                "MaxRecoveryWindow must be at least 1.");
        }

        if (BackoffBase <= TimeSpan.Zero)
        {
            throw new ArgumentOutOfRangeException(
                nameof(BackoffBase),
                BackoffBase,
                "BackoffBase must be positive.");
        }

        if (IdleResetWindow < TimeSpan.Zero)
        {
            throw new ArgumentOutOfRangeException(
                nameof(IdleResetWindow),
                IdleResetWindow,
                "IdleResetWindow cannot be negative.");
        }

        if (DefaultMaxConcurrency is < 1)
        {
            throw new ArgumentOutOfRangeException(
                nameof(DefaultMaxConcurrency),
                DefaultMaxConcurrency,
                "DefaultMaxConcurrency must be at least 1 when specified.");
        }
    }
}

/// <summary>
/// AIMD pressure phase for a single provider instance.
/// </summary>
public enum AimdPressurePhase
{
    Healthy = 0,
    Probing = 1,
    Recovering = 2,
}

/// <summary>
/// Signals consumed by <see cref="AimdConcurrencyGovernor"/>.
/// </summary>
public enum AimdSignalKind
{
    Success = 0,
    RateLimited = 1,
    Overloaded = 2,
    ServerOverloaded = 3,
    UsageLimit = 4,
}

/// <summary>
/// Provider feedback signal fed into <see cref="AimdConcurrencyGovernor"/>.
/// </summary>
public sealed partial record AimdSignal(
    AimdSignalKind Kind,
    TimeSpan? RetryAfter = null,
    DateTimeOffset? ResetAt = null,
    DateTimeOffset? LaunchedAt = null,
    string? Reason = null)
{
    public bool IsPressure => Kind is not AimdSignalKind.Success;

    public static AimdSignal Success(DateTimeOffset? launchedAt = null) =>
        new(AimdSignalKind.Success, LaunchedAt: launchedAt);

    public static AimdSignal RateLimited(
        TimeSpan? retryAfter = null,
        DateTimeOffset? resetAt = null,
        string? reason = null) =>
        new(AimdSignalKind.RateLimited, RetryAfter: retryAfter, ResetAt: resetAt, Reason: reason);

    public static AimdSignal Overloaded(
        TimeSpan? retryAfter = null,
        DateTimeOffset? resetAt = null,
        string? reason = null) =>
        new(AimdSignalKind.Overloaded, RetryAfter: retryAfter, ResetAt: resetAt, Reason: reason);

    public static AimdSignal ServerOverloaded(
        TimeSpan? retryAfter = null,
        DateTimeOffset? resetAt = null,
        string? reason = null) =>
        new(AimdSignalKind.ServerOverloaded, RetryAfter: retryAfter, ResetAt: resetAt, Reason: reason);

    public static AimdSignal UsageLimit(
        DateTimeOffset? resetAt = null,
        TimeSpan? retryAfter = null,
        string? reason = null) =>
        new(AimdSignalKind.UsageLimit, RetryAfter: retryAfter, ResetAt: resetAt, Reason: reason);

    /// <summary>
    /// Classifies an HTTP status code into an <see cref="AimdSignal"/> if it represents provider pressure.
    /// </summary>
    public static AimdSignal? TryFromStatusCode(
        int statusCode,
        TimeSpan? retryAfter = null,
        DateTimeOffset? resetAt = null,
        string? reason = null) =>
        statusCode switch
        {
            429 => RateLimited(retryAfter, resetAt, reason),
            529 => Overloaded(retryAfter, resetAt, reason),
            _ => null,
        };

    /// <summary>
    /// Classifies provider error codes and messages (ported from t3code <c>DelegateLaunches.ts</c>).
    /// </summary>
    public static AimdSignal? TryFromProviderError(
        string? errorCode,
        string? message = null,
        TimeSpan? retryAfter = null,
        DateTimeOffset? resetAt = null)
    {
        if (!string.IsNullOrWhiteSpace(errorCode))
        {
            switch (errorCode.Trim())
            {
                case "429":
                case "rate_limit":
                case "rate_limited":
                    return RateLimited(retryAfter, resetAt, message ?? errorCode);
                case "529":
                case "api_error_529":
                case "overloaded":
                    return Overloaded(retryAfter, resetAt, message ?? errorCode);
                case "serverOverloaded":
                case "server_overloaded":
                    return ServerOverloaded(retryAfter, resetAt, message ?? errorCode);
                case "usage_limit":
                case "usageLimit":
                    return UsageLimit(resetAt, retryAfter, message ?? errorCode);
            }
        }

        if (!string.IsNullOrEmpty(message) && RateLimitMessageRegex().IsMatch(message))
        {
            return RateLimited(retryAfter, resetAt, message);
        }

        return null;
    }

    [GeneratedRegex(@"\b(?:HTTP(?: status)?[: ]+429|429 Too Many Requests|rate limit exceeded)\b", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex RateLimitMessageRegex();
}

/// <summary>
/// Immutable point-in-time snapshot of a provider instance's AIMD pressure state.
/// </summary>
public sealed record AimdInstanceState(
    string ProviderInstanceId,
    AimdPressurePhase Phase,
    int Limit,
    int ActivePermits,
    int RecentStarts,
    DateTimeOffset? BlockedUntil,
    DateTimeOffset? NextAllowedAt,
    DateTimeOffset? ReducedAt,
    long Generation);
