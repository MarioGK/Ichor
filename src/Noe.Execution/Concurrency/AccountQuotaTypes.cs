namespace Noe.Execution.Concurrency;

/// <summary>
/// Explicit reason why <see cref="AccountQuotaBroker"/> denied a quota lease request.
/// </summary>
public enum QuotaDenialReason
{
    None = 0,
    RpmExceeded = 1,
    TpmExceeded = 2,
    ConcurrencyExceeded = 3,
    BudgetExceeded = 4,
    RetryAfter = 5,
}

/// <summary>
/// Billing-account-level quota policy shared by one or more provider instances (Astra M16).
/// </summary>
public sealed record AccountQuotaPolicy
{
    public static readonly TimeSpan DefaultRateWindow = TimeSpan.FromSeconds(60);

    public required string AccountId { get; init; }

    /// <summary>Maximum requests permitted across the sliding <see cref="RateWindow"/>.</summary>
    public int? RequestsPerMinute { get; init; }

    /// <summary>Maximum tokens permitted across the sliding <see cref="RateWindow"/>.</summary>
    public long? TokensPerMinute { get; init; }

    /// <summary>Maximum concurrent in-flight requests across all instances sharing this account.</summary>
    public int? MaxConcurrentRequests { get; init; }

    /// <summary>Optional USD budget ceiling covering reserved + committed spend.</summary>
    public decimal? BudgetLimitUsd { get; init; }

    /// <summary>
    /// Optional sliding window for <see cref="BudgetLimitUsd"/>.
    /// When <see langword="null"/>, spend accumulates until <see cref="AccountQuotaBroker.ResetBudget"/>.
    /// </summary>
    public TimeSpan? BudgetWindow { get; init; }

    /// <summary>Sliding window length for RPM and TPM enforcement. Defaults to 60 seconds.</summary>
    public TimeSpan RateWindow { get; init; } = DefaultRateWindow;

    /// <summary>
    /// Preset matching Meta Muse Ember 1.1's documented account quota (150 RPM, 3M TPM).
    /// </summary>
    public static AccountQuotaPolicy MetaMuseEmber(
        string accountId = "meta-muse",
        int? maxConcurrentRequests = null,
        decimal? budgetLimitUsd = null,
        TimeSpan? budgetWindow = null) =>
        new()
        {
            AccountId = accountId,
            RequestsPerMinute = 150,
            TokensPerMinute = 3_000_000,
            MaxConcurrentRequests = maxConcurrentRequests,
            BudgetLimitUsd = budgetLimitUsd,
            BudgetWindow = budgetWindow,
        };

    /// <summary>
    /// Preset matching DeepSeek Flash's documented account quota (3,000 RPM, 50M TPM, 2,500 concurrent).
    /// </summary>
    public static AccountQuotaPolicy DeepSeek(
        string accountId = "deepseek",
        decimal? budgetLimitUsd = null,
        TimeSpan? budgetWindow = null) =>
        new()
        {
            AccountId = accountId,
            RequestsPerMinute = 3_000,
            TokensPerMinute = 50_000_000,
            MaxConcurrentRequests = 2_500,
            BudgetLimitUsd = budgetLimitUsd,
            BudgetWindow = budgetWindow,
        };

    public void Validate()
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(AccountId);

        if (RequestsPerMinute is < 1)
        {
            throw new ArgumentOutOfRangeException(
                nameof(RequestsPerMinute),
                RequestsPerMinute,
                "RequestsPerMinute must be at least 1 when specified.");
        }

        if (TokensPerMinute is < 1)
        {
            throw new ArgumentOutOfRangeException(
                nameof(TokensPerMinute),
                TokensPerMinute,
                "TokensPerMinute must be at least 1 when specified.");
        }

        if (MaxConcurrentRequests is < 1)
        {
            throw new ArgumentOutOfRangeException(
                nameof(MaxConcurrentRequests),
                MaxConcurrentRequests,
                "MaxConcurrentRequests must be at least 1 when specified.");
        }

        if (BudgetLimitUsd is < 0m)
        {
            throw new ArgumentOutOfRangeException(
                nameof(BudgetLimitUsd),
                BudgetLimitUsd,
                "BudgetLimitUsd cannot be negative.");
        }

        if (BudgetWindow is { } bw && bw <= TimeSpan.Zero)
        {
            throw new ArgumentOutOfRangeException(
                nameof(BudgetWindow),
                BudgetWindow,
                "BudgetWindow must be positive when specified.");
        }

        if (RateWindow <= TimeSpan.Zero)
        {
            throw new ArgumentOutOfRangeException(
                nameof(RateWindow),
                RateWindow,
                "RateWindow must be positive.");
        }
    }
}

/// <summary>
/// Quota reservation request submitted to <see cref="AccountQuotaBroker"/>.
/// </summary>
public sealed record QuotaAcquireRequest(
    string ProviderInstanceId,
    long EstimatedTokens = 0,
    decimal EstimatedCostUsd = 0m);

/// <summary>
/// Outcome of an <see cref="AccountQuotaBroker"/> acquisition attempt.
/// </summary>
public sealed record QuotaAcquireResult
{
    public bool Granted => Lease is not null;
    public QuotaLease? Lease { get; init; }
    public QuotaDenialReason DenialReason { get; init; }
    public TimeSpan? RetryAfter { get; init; }
    public string? Detail { get; init; }

    public static QuotaAcquireResult Allow(QuotaLease lease) =>
        new() { Lease = lease, DenialReason = QuotaDenialReason.None };

    public static QuotaAcquireResult Deny(
        QuotaDenialReason reason,
        TimeSpan? retryAfter = null,
        string? detail = null) =>
        new()
        {
            Lease = null,
            DenialReason = reason,
            RetryAfter = retryAfter,
            Detail = detail,
        };
}

/// <summary>
/// Point-in-time snapshot of a billing account's quota utilization.
/// </summary>
public sealed record AccountQuotaSnapshot(
    string AccountId,
    int ActiveConcurrent,
    int RequestsInWindow,
    long TokensInWindow,
    decimal ReservedCostUsd,
    decimal CommittedCostUsd,
    DateTimeOffset? RetryAfterUntil);

/// <summary>
/// Lease returned by <see cref="AccountQuotaBroker"/> when an account-level quota slice is granted.
/// Call <see cref="Settle"/> to reconcile estimated tokens and USD cost with actual usage.
/// Disposing releases the concurrent request slot.
/// </summary>
public sealed class QuotaLease : IAsyncDisposable, IDisposable
{
    private readonly AccountQuotaBroker _broker;
    private readonly object _reservationHandle;
    private readonly Lock _leaseLock = new();
    private bool _isSettled;
    private bool _isDisposed;
    private long? _settledTokens;
    private decimal? _settledCostUsd;

    internal QuotaLease(
        AccountQuotaBroker broker,
        string accountId,
        string providerInstanceId,
        DateTimeOffset acquiredAt,
        long estimatedTokens,
        decimal estimatedCostUsd,
        object reservationHandle)
    {
        _broker = broker;
        AccountId = accountId;
        ProviderInstanceId = providerInstanceId;
        AcquiredAt = acquiredAt;
        EstimatedTokens = estimatedTokens;
        EstimatedCostUsd = estimatedCostUsd;
        _reservationHandle = reservationHandle;
    }

    public string AccountId { get; }
    public string ProviderInstanceId { get; }
    public DateTimeOffset AcquiredAt { get; }
    public long EstimatedTokens { get; }
    public decimal EstimatedCostUsd { get; }

    public long? SettledTokens
    {
        get
        {
            lock (_leaseLock)
            {
                return _settledTokens;
            }
        }
    }

    public decimal? SettledCostUsd
    {
        get
        {
            lock (_leaseLock)
            {
                return _settledCostUsd;
            }
        }
    }

    public bool IsSettled
    {
        get
        {
            lock (_leaseLock)
            {
                return _isSettled;
            }
        }
    }

    public bool IsDisposed
    {
        get
        {
            lock (_leaseLock)
            {
                return _isDisposed;
            }
        }
    }

    /// <summary>
    /// Reconciles estimated tokens and USD cost with actual provider-reported usage.
    /// Over-estimated token or budget headroom is returned to the account immediately;
    /// under-estimated usage is charged accurately.
    /// </summary>
    public void Settle(long actualTokens, decimal actualCostUsd = 0m)
    {
        if (actualTokens < 0)
        {
            throw new ArgumentOutOfRangeException(nameof(actualTokens), actualTokens, "Actual tokens cannot be negative.");
        }

        if (actualCostUsd < 0m)
        {
            throw new ArgumentOutOfRangeException(nameof(actualCostUsd), actualCostUsd, "Actual USD cost cannot be negative.");
        }

        lock (_leaseLock)
        {
            if (_isSettled)
            {
                throw new InvalidOperationException("QuotaLease has already been settled.");
            }

            _isSettled = true;
            _settledTokens = actualTokens;
            _settledCostUsd = actualCostUsd;
        }

        _broker.SettleReservationInternal(AccountId, _reservationHandle, actualTokens, actualCostUsd);
    }

    /// <summary>
    /// Releases an unused reservation (for example, a request aborted locally before transmission)
    /// by settling usage to zero and disposing the concurrency slot.
    /// </summary>
    public void ReleaseUnused()
    {
        bool shouldSettle = false;
        lock (_leaseLock)
        {
            if (!_isSettled)
            {
                _isSettled = true;
                _settledTokens = 0;
                _settledCostUsd = 0m;
                shouldSettle = true;
            }
        }

        if (shouldSettle)
        {
            _broker.SettleReservationInternal(AccountId, _reservationHandle, actualTokens: 0, actualCostUsd: 0m);
        }

        Dispose();
    }

    public void Dispose()
    {
        bool shouldRelease = false;
        lock (_leaseLock)
        {
            if (!_isDisposed)
            {
                _isDisposed = true;
                shouldRelease = true;
            }
        }

        if (shouldRelease)
        {
            _broker.ReleaseConcurrencyInternal(AccountId, _reservationHandle);
        }
    }

    public ValueTask DisposeAsync()
    {
        Dispose();
        return ValueTask.CompletedTask;
    }
}
