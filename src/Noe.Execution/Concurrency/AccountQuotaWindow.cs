namespace Noe.Execution.Concurrency;

/// <summary>
/// Per-billing-account sliding window accounting and FIFO waiter state for <see cref="AccountQuotaBroker"/>.
/// All mutating methods expect the caller to hold <see cref="Gate"/>.
/// </summary>
internal sealed class AccountQuotaWindow(AccountQuotaBroker broker, AccountQuotaPolicy policy)
{
    public AccountQuotaBroker Broker { get; } = broker;
    public Lock Gate { get; } = new();
    public string AccountId { get; } = policy.AccountId;
    public AccountQuotaPolicy Policy { get; set; } = policy;
    public int ActiveConcurrent { get; set; }
    public Queue<DateTimeOffset> RequestExpirations { get; } = new();
    public Queue<TokenEntry> TokenEntries { get; } = new();
    public long TokensInWindow { get; set; }
    public Queue<CostEntry> WindowedCostEntries { get; } = new();
    public decimal ReservedCostUsd { get; set; }
    public decimal CommittedCostUsd { get; set; }
    public DateTimeOffset? RetryAfterUntil { get; set; }

    public IntrusiveWaiterQueue<QuotaWaiter> Waiters;
    public ITimer? WakeTimer { get; set; }
    public DateTimeOffset? WakeTimerDueAt { get; set; }

    public void PruneExpired(DateTimeOffset now)
    {
        if (RetryAfterUntil is { } retryUntil && retryUntil <= now)
        {
            RetryAfterUntil = null;
        }

        while (RequestExpirations.Count > 0 && RequestExpirations.Peek() <= now)
        {
            RequestExpirations.Dequeue();
        }

        while (TokenEntries.Count > 0 && TokenEntries.Peek().ExpiresAt <= now)
        {
            var expired = TokenEntries.Dequeue();
            expired.IsExpired = true;
            TokensInWindow = Math.Max(0L, TokensInWindow - expired.Tokens);
        }

        while (WindowedCostEntries.Count > 0
            && WindowedCostEntries.Peek().ExpiresAt is { } exp
            && exp <= now)
        {
            var expired = WindowedCostEntries.Dequeue();
            if (expired.IsExpired)
            {
                continue;
            }

            expired.IsExpired = true;
            if (expired.IsSettled)
            {
                CommittedCostUsd = Math.Max(0m, CommittedCostUsd - expired.ActualUsd);
            }
            else
            {
                ReservedCostUsd = Math.Max(0m, ReservedCostUsd - expired.EstimatedUsd);
            }
        }
    }

    public void RebuildActiveWindowedCostQueue()
    {
        if (WindowedCostEntries.Count == 0)
        {
            return;
        }

        var remaining = new Queue<CostEntry>(WindowedCostEntries.Count);
        while (WindowedCostEntries.Count > 0)
        {
            var entry = WindowedCostEntries.Dequeue();
            if (!entry.IsExpired)
            {
                remaining.Enqueue(entry);
            }
        }

        while (remaining.Count > 0)
        {
            WindowedCostEntries.Enqueue(remaining.Dequeue());
        }
    }

    public TimeSpan? ComputeTokenRetryAfter(long neededTokens, long tpmLimit, DateTimeOffset now)
    {
        long deficit = (TokensInWindow + neededTokens) - tpmLimit;
        if (deficit <= 0)
        {
            return TimeSpan.Zero;
        }

        long reclaimed = 0;
        foreach (var entry in TokenEntries)
        {
            reclaimed += entry.Tokens;
            if (reclaimed >= deficit)
            {
                return ClampPositive(entry.ExpiresAt - now);
            }
        }

        return null;
    }

    public TimeSpan? ComputeBudgetRetryAfter(decimal neededUsd, decimal budgetLimit, DateTimeOffset now)
    {
        decimal deficit = (ReservedCostUsd + CommittedCostUsd + neededUsd) - budgetLimit;
        if (deficit <= 0m)
        {
            return TimeSpan.Zero;
        }

        decimal reclaimed = 0m;
        foreach (var entry in WindowedCostEntries)
        {
            if (entry.IsExpired || entry.ExpiresAt is null)
            {
                continue;
            }

            reclaimed += entry.IsSettled ? entry.ActualUsd : entry.EstimatedUsd;
            if (reclaimed >= deficit)
            {
                return ClampPositive(entry.ExpiresAt.Value - now);
            }
        }

        return null;
    }

    public static TimeSpan ClampPositive(TimeSpan span) =>
        span > TimeSpan.Zero ? span : TimeSpan.FromMilliseconds(1);

    internal sealed class TokenEntry(DateTimeOffset expiresAt, long tokens)
    {
        public DateTimeOffset ExpiresAt { get; } = expiresAt;
        public long Tokens { get; set; } = tokens;
        public bool IsExpired { get; set; }
    }

    internal sealed class CostEntry(DateTimeOffset? expiresAt, decimal estimatedUsd)
    {
        public DateTimeOffset? ExpiresAt { get; } = expiresAt;
        public decimal EstimatedUsd { get; } = estimatedUsd;
        public decimal ActualUsd { get; set; }
        public bool IsSettled { get; set; }
        public bool IsExpired { get; set; }
    }

    internal sealed class ReservationRecord(
        TokenEntry? tokenEntry,
        CostEntry? costEntry,
        bool tracksNonWindowedBudget,
        decimal estimatedCostUsd)
    {
        public TokenEntry? TokenEntry { get; } = tokenEntry;
        public CostEntry? CostEntry { get; } = costEntry;
        public bool TracksNonWindowedBudget { get; } = tracksNonWindowedBudget;
        public decimal EstimatedCostUsd { get; } = estimatedCostUsd;
        public bool ConcurrencyReleased { get; set; }
    }

    internal sealed class QuotaWaiter : TaskCompletionSource<QuotaAcquireResult>, IIntrusiveWaiterNode<QuotaWaiter>
    {
        public QuotaWaiter(
            AccountQuotaWindow window,
            QuotaAcquireRequest request,
            DateTimeOffset? deadline,
            CancellationToken token)
            : base(TaskCreationOptions.RunContinuationsAsynchronously)
        {
            Window = window;
            Request = request;
            Deadline = deadline;
            Token = token;
        }

        public AccountQuotaWindow Window { get; }
        public QuotaAcquireRequest Request { get; }
        public DateTimeOffset? Deadline { get; }
        public CancellationToken Token { get; }
        public QuotaWaiter? Prev { get; set; }
        public QuotaWaiter? Next { get; set; }
        public bool InQueue { get; set; }
        public bool Dequeued { get; set; }
        public bool Cancelled { get; set; }
    }
}
