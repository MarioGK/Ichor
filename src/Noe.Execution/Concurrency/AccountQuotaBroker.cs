using System.Collections.Concurrent;

namespace Noe.Execution.Concurrency;

/// <summary>
/// Enforces billing-account-level RPM (sliding window), TPM (sliding window),
/// max concurrent requests, optional USD cost reservation, and server Retry-After deadlines
/// across multiple <c>ProviderInstanceId</c>s sharing a single billing account (Astra M16).
/// </summary>
public sealed class AccountQuotaBroker
{
    private static readonly TimeSpan MaxSingleDelayChunk = TimeSpan.FromDays(1);

    private readonly TimeProvider _timeProvider;
    private readonly ConcurrentDictionary<string, AccountState> _accounts = new(StringComparer.Ordinal);
    private readonly ConcurrentDictionary<string, string> _instanceToAccount = new(StringComparer.Ordinal);

    public AccountQuotaBroker(TimeProvider? timeProvider = null)
    {
        _timeProvider = timeProvider ?? TimeProvider.System;
    }

    /// <summary>
    /// Registers or updates a billing account quota policy and optionally binds provider instances to it.
    /// </summary>
    public void RegisterAccount(AccountQuotaPolicy policy, params string[] providerInstanceIds)
    {
        ArgumentNullException.ThrowIfNull(policy);
        policy.Validate();

        var state = _accounts.AddOrUpdate(
            policy.AccountId,
            _ => new AccountState(policy),
            (_, existing) =>
            {
                TaskCompletionSource? toWake;
                lock (existing.Gate)
                {
                    existing.Policy = policy;
                    toWake = SwapWakeSignal(existing);
                }

                toWake?.TrySetResult();
                return existing;
            });

        foreach (var instanceId in providerInstanceIds)
        {
            BindInstance(instanceId, state.AccountId);
        }
    }

    /// <summary>
    /// Binds a <paramref name="providerInstanceId"/> to a registered billing <paramref name="accountId"/>
    /// so all instances bound to that account share the same aggregate quota limits.
    /// </summary>
    public void BindInstance(string providerInstanceId, string accountId)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(providerInstanceId);
        ArgumentException.ThrowIfNullOrWhiteSpace(accountId);

        if (!_accounts.ContainsKey(accountId))
        {
            throw new InvalidOperationException(
                $"Billing account '{accountId}' must be registered before binding instance '{providerInstanceId}'.");
        }

        _instanceToAccount[providerInstanceId] = accountId;
    }

    /// <summary>
    /// Resolves the billing account ID for a provider instance ID (or returns the ID itself if directly registered).
    /// </summary>
    public string ResolveAccountId(string providerInstanceOrAccountId)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(providerInstanceOrAccountId);

        if (_instanceToAccount.TryGetValue(providerInstanceOrAccountId, out var boundAccountId))
        {
            return boundAccountId;
        }

        if (_accounts.ContainsKey(providerInstanceOrAccountId))
        {
            return providerInstanceOrAccountId;
        }

        throw new InvalidOperationException(
            $"No billing account is registered or bound for '{providerInstanceOrAccountId}'.");
    }

    /// <summary>
    /// Atomically checks all quota dimensions and reserves a <see cref="QuotaLease"/> if permitted.
    /// On denial, returns an explicit <see cref="QuotaDenialReason"/> and optional <c>RetryAfter</c> hint.
    /// </summary>
    public QuotaAcquireResult TryAcquire(
        string providerInstanceId,
        long estimatedTokens = 0,
        decimal estimatedCostUsd = 0m) =>
        TryAcquire(new QuotaAcquireRequest(providerInstanceId, estimatedTokens, estimatedCostUsd));

    /// <summary>
    /// Atomically checks all quota dimensions and reserves a <see cref="QuotaLease"/> if permitted.
    /// </summary>
    public QuotaAcquireResult TryAcquire(QuotaAcquireRequest request)
    {
        ValidateRequest(request);
        var state = GetAccountState(request.ProviderInstanceId);

        lock (state.Gate)
        {
            var now = _timeProvider.GetUtcNow();
            return TryAcquireCore(state, request, now);
        }
    }

    /// <summary>
    /// Acquires a quota lease, waiting up to <paramref name="maxWait"/> when denied by a transient
    /// condition (concurrency, sliding RPM/TPM window, active retry-after, or windowed budget).
    /// Returns immediately on non-transient denials (e.g., non-windowed budget exhaustion or single
    /// request larger than the entire TPM/budget limit).
    /// </summary>
    public async ValueTask<QuotaAcquireResult> AcquireAsync(
        QuotaAcquireRequest request,
        TimeSpan? maxWait = null,
        CancellationToken ct = default)
    {
        ValidateRequest(request);

        if (maxWait is { } mw && mw < TimeSpan.Zero)
        {
            throw new ArgumentOutOfRangeException(nameof(maxWait), maxWait, "maxWait cannot be negative.");
        }

        var state = GetAccountState(request.ProviderInstanceId);
        DateTimeOffset? deadline = maxWait is { } limit ? _timeProvider.GetUtcNow() + limit : null;

        while (true)
        {
            ct.ThrowIfCancellationRequested();

            QuotaAcquireResult attempt;
            Task wakeTask;
            DateTimeOffset now;

            lock (state.Gate)
            {
                now = _timeProvider.GetUtcNow();
                attempt = TryAcquireCore(state, request, now);
                if (attempt.Granted)
                {
                    return attempt;
                }

                wakeTask = state.WakeSignal.Task;
            }

            // Non-recoverable denials (e.g. non-windowed budget exceeded or single request > limit) fail fast.
            if (!IsTransientDenial(attempt, state))
            {
                return attempt;
            }

            if (deadline is { } dl && now >= dl)
            {
                return attempt;
            }

            TimeSpan? waitDelay = attempt.RetryAfter;
            if (deadline is { } remainingDeadline)
            {
                var remaining = remainingDeadline - now;
                if (remaining <= TimeSpan.Zero)
                {
                    return attempt;
                }

                waitDelay = waitDelay is { } ra && ra < remaining ? ra : remaining;
            }

            if (waitDelay is { } delay && delay > TimeSpan.Zero)
            {
                var boundedDelay = delay > MaxSingleDelayChunk ? MaxSingleDelayChunk : delay;
                using var delayCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
                var delayTask = Task.Delay(boundedDelay, _timeProvider, delayCts.Token);
                var completed = await Task.WhenAny(wakeTask, delayTask).ConfigureAwait(false);
                if (completed == wakeTask)
                {
                    await delayCts.CancelAsync().ConfigureAwait(false);
                    try
                    {
                        await delayTask.ConfigureAwait(false);
                    }
                    catch (OperationCanceledException)
                    {
                        // Expected when wakeTask won the race.
                    }
                }
            }
            else
            {
                await wakeTask.WaitAsync(ct).ConfigureAwait(false);
            }
        }
    }

    /// <summary>
    /// Records an upstream Retry-After cooldown on the billing account associated with
    /// <paramref name="providerInstanceOrAccountId"/>, blocking all instances sharing that account.
    /// </summary>
    public void RecordRetryAfter(string providerInstanceOrAccountId, TimeSpan retryAfter)
    {
        if (retryAfter <= TimeSpan.Zero)
        {
            return;
        }

        RecordRetryAfter(providerInstanceOrAccountId, _timeProvider.GetUtcNow() + retryAfter);
    }

    /// <summary>
    /// Records an upstream Retry-After cooldown deadline on the billing account associated with
    /// <paramref name="providerInstanceOrAccountId"/>.
    /// </summary>
    public void RecordRetryAfter(string providerInstanceOrAccountId, DateTimeOffset retryAfterUntil)
    {
        var state = GetAccountState(providerInstanceOrAccountId);
        lock (state.Gate)
        {
            if (state.RetryAfterUntil is null || retryAfterUntil > state.RetryAfterUntil.Value)
            {
                state.RetryAfterUntil = retryAfterUntil;
            }
        }
    }

    /// <summary>
    /// Clears an active Retry-After cooldown (for example, on credential rotation or manual override).
    /// </summary>
    public void ClearRetryAfter(string providerInstanceOrAccountId)
    {
        var state = GetAccountState(providerInstanceOrAccountId);
        TaskCompletionSource? toWake = null;

        lock (state.Gate)
        {
            if (state.RetryAfterUntil is not null)
            {
                state.RetryAfterUntil = null;
                toWake = SwapWakeSignal(state);
            }
        }

        toWake?.TrySetResult();
    }

    /// <summary>
    /// Resets accumulated committed budget spend for a billing account (e.g., start of a new billing cycle).
    /// Active unsettled reservations remain tracked until settled or released.
    /// </summary>
    public void ResetBudget(string providerInstanceOrAccountId)
    {
        var state = GetAccountState(providerInstanceOrAccountId);
        TaskCompletionSource? toWake;

        lock (state.Gate)
        {
            state.CommittedCostUsd = 0m;
            foreach (var costEntry in state.WindowedCostEntries)
            {
                if (costEntry.IsSettled)
                {
                    costEntry.IsExpired = true;
                }
            }

            RebuildActiveWindowedCostQueue(state);
            toWake = SwapWakeSignal(state);
        }

        toWake?.TrySetResult();
    }

    /// <summary>
    /// Returns a point-in-time snapshot of the billing account's quota usage.
    /// </summary>
    public AccountQuotaSnapshot GetSnapshot(string providerInstanceOrAccountId)
    {
        var state = GetAccountState(providerInstanceOrAccountId);

        lock (state.Gate)
        {
            var now = _timeProvider.GetUtcNow();
            PruneExpired(state, now);

            return new AccountQuotaSnapshot(
                AccountId: state.AccountId,
                ActiveConcurrent: state.ActiveConcurrent,
                RequestsInWindow: state.RequestExpirations.Count,
                TokensInWindow: state.TokensInWindow,
                ReservedCostUsd: state.ReservedCostUsd,
                CommittedCostUsd: state.CommittedCostUsd,
                RetryAfterUntil: state.RetryAfterUntil);
        }
    }

    internal void SettleReservationInternal(
        string accountId,
        object reservationHandle,
        long actualTokens,
        decimal actualCostUsd)
    {
        if (!_accounts.TryGetValue(accountId, out var state))
        {
            return;
        }

        var reservation = (ReservationRecord)reservationHandle;
        TaskCompletionSource? toWake = null;

        lock (state.Gate)
        {
            var now = _timeProvider.GetUtcNow();
            PruneExpired(state, now);

            var freedCapacity = false;

            // Reconcile TPM entry if it is still within the active sliding window.
            if (!reservation.TokenEntry.IsExpired)
            {
                var tokenDelta = actualTokens - reservation.TokenEntry.Tokens;
                reservation.TokenEntry.Tokens = actualTokens;
                state.TokensInWindow = Math.Max(0L, state.TokensInWindow + tokenDelta);
                if (tokenDelta < 0)
                {
                    freedCapacity = true;
                }
            }

            // Reconcile USD budget reservation -> committed spend.
            if (!reservation.CostEntry.IsExpired)
            {
                state.ReservedCostUsd = Math.Max(0m, state.ReservedCostUsd - reservation.CostEntry.EstimatedUsd);
                reservation.CostEntry.IsSettled = true;
                reservation.CostEntry.ActualUsd = actualCostUsd;
                state.CommittedCostUsd += actualCostUsd;

                if (actualCostUsd < reservation.CostEntry.EstimatedUsd)
                {
                    freedCapacity = true;
                }
            }
            else if (state.Policy.BudgetWindow is null)
            {
                // Non-windowed entries never expire, so this path is defensive only.
                state.ReservedCostUsd = Math.Max(0m, state.ReservedCostUsd - reservation.CostEntry.EstimatedUsd);
                state.CommittedCostUsd += actualCostUsd;
                freedCapacity = actualCostUsd < reservation.CostEntry.EstimatedUsd;
            }

            if (freedCapacity)
            {
                toWake = SwapWakeSignal(state);
            }
        }

        toWake?.TrySetResult();
    }

    internal void ReleaseConcurrencyInternal(string accountId, object reservationHandle)
    {
        if (!_accounts.TryGetValue(accountId, out var state))
        {
            return;
        }

        var reservation = (ReservationRecord)reservationHandle;
        TaskCompletionSource? toWake = null;

        lock (state.Gate)
        {
            if (reservation.ConcurrencyReleased)
            {
                return;
            }

            reservation.ConcurrencyReleased = true;
            if (state.ActiveConcurrent > 0)
            {
                state.ActiveConcurrent--;
                toWake = SwapWakeSignal(state);
            }
        }

        toWake?.TrySetResult();
    }

    private QuotaAcquireResult TryAcquireCore(
        AccountState state,
        QuotaAcquireRequest request,
        DateTimeOffset now)
    {
        PruneExpired(state, now);
        var policy = state.Policy;

        // 1. Explicit upstream Retry-After cooldown.
        if (state.RetryAfterUntil is { } retryAfterUntil && now < retryAfterUntil)
        {
            var remaining = retryAfterUntil - now;
            return QuotaAcquireResult.Deny(
                QuotaDenialReason.RetryAfter,
                remaining,
                $"Account '{state.AccountId}' is in Retry-After cooldown until {retryAfterUntil:O}.");
        }

        // 2. Account-wide max concurrent requests.
        if (policy.MaxConcurrentRequests is { } maxConcurrent && state.ActiveConcurrent + 1 > maxConcurrent)
        {
            return QuotaAcquireResult.Deny(
                QuotaDenialReason.ConcurrencyExceeded,
                retryAfter: null,
                detail: $"Account '{state.AccountId}' concurrency {state.ActiveConcurrent}/{maxConcurrent} reached.");
        }

        // 3. Sliding-window RPM limit.
        if (policy.RequestsPerMinute is { } rpm && state.RequestExpirations.Count + 1 > rpm)
        {
            var retryAfter = state.RequestExpirations.Count > 0
                ? ClampPositive(state.RequestExpirations.Peek() - now)
                : policy.RateWindow;

            return QuotaAcquireResult.Deny(
                QuotaDenialReason.RpmExceeded,
                retryAfter,
                $"Account '{state.AccountId}' RPM {state.RequestExpirations.Count}/{rpm} exceeded.");
        }

        // 4. Sliding-window TPM limit.
        if (policy.TokensPerMinute is { } tpm && state.TokensInWindow + request.EstimatedTokens > tpm)
        {
            TimeSpan? retryAfter = null;
            if (request.EstimatedTokens <= tpm)
            {
                retryAfter = ComputeTokenRetryAfter(state, request.EstimatedTokens, tpm, now);
            }

            return QuotaAcquireResult.Deny(
                QuotaDenialReason.TpmExceeded,
                retryAfter,
                $"Account '{state.AccountId}' TPM {state.TokensInWindow + request.EstimatedTokens}/{tpm} exceeded.");
        }

        // 5. Optional USD budget reservation ceiling.
        if (policy.BudgetLimitUsd is { } budgetLimit)
        {
            var projected = state.ReservedCostUsd + state.CommittedCostUsd + request.EstimatedCostUsd;
            if (projected > budgetLimit)
            {
                TimeSpan? retryAfter = null;
                if (policy.BudgetWindow is not null && request.EstimatedCostUsd <= budgetLimit)
                {
                    retryAfter = ComputeBudgetRetryAfter(state, request.EstimatedCostUsd, budgetLimit, now);
                }

                return QuotaAcquireResult.Deny(
                    QuotaDenialReason.BudgetExceeded,
                    retryAfter,
                    $"Account '{state.AccountId}' budget ${projected:F4}/${budgetLimit:F4} exceeded.");
            }
        }

        // All checks passed — commit the reservation atomically under lock.
        var rateExpiresAt = now + policy.RateWindow;
        state.ActiveConcurrent++;
        state.RequestExpirations.Enqueue(rateExpiresAt);

        var tokenEntry = new TokenEntry(rateExpiresAt, request.EstimatedTokens);
        state.TokenEntries.Enqueue(tokenEntry);
        state.TokensInWindow += request.EstimatedTokens;

        DateTimeOffset? costExpiresAt = policy.BudgetWindow is { } bw ? now + bw : null;
        var costEntry = new CostEntry(costExpiresAt, request.EstimatedCostUsd);
        if (costExpiresAt is not null)
        {
            state.WindowedCostEntries.Enqueue(costEntry);
        }

        state.ReservedCostUsd += request.EstimatedCostUsd;

        var reservation = new ReservationRecord(tokenEntry, costEntry);
        var lease = new QuotaLease(
            broker: this,
            accountId: state.AccountId,
            providerInstanceId: request.ProviderInstanceId,
            acquiredAt: now,
            estimatedTokens: request.EstimatedTokens,
            estimatedCostUsd: request.EstimatedCostUsd,
            reservationHandle: reservation);

        return QuotaAcquireResult.Allow(lease);
    }

    private static bool IsTransientDenial(QuotaAcquireResult result, AccountState state) =>
        result.DenialReason switch
        {
            QuotaDenialReason.ConcurrencyExceeded => true,
            QuotaDenialReason.RetryAfter => true,
            QuotaDenialReason.RpmExceeded => true,
            QuotaDenialReason.TpmExceeded => result.RetryAfter is not null,
            QuotaDenialReason.BudgetExceeded => state.Policy.BudgetWindow is not null && result.RetryAfter is not null,
            _ => false,
        };

    private static void PruneExpired(AccountState state, DateTimeOffset now)
    {
        if (state.RetryAfterUntil is { } retryUntil && retryUntil <= now)
        {
            state.RetryAfterUntil = null;
        }

        while (state.RequestExpirations.Count > 0 && state.RequestExpirations.Peek() <= now)
        {
            state.RequestExpirations.Dequeue();
        }

        while (state.TokenEntries.Count > 0 && state.TokenEntries.Peek().ExpiresAt <= now)
        {
            var expired = state.TokenEntries.Dequeue();
            expired.IsExpired = true;
            state.TokensInWindow = Math.Max(0L, state.TokensInWindow - expired.Tokens);
        }

        while (state.WindowedCostEntries.Count > 0
            && state.WindowedCostEntries.Peek().ExpiresAt is { } exp
            && exp <= now)
        {
            var expired = state.WindowedCostEntries.Dequeue();
            if (expired.IsExpired)
            {
                continue;
            }

            expired.IsExpired = true;
            if (expired.IsSettled)
            {
                state.CommittedCostUsd = Math.Max(0m, state.CommittedCostUsd - expired.ActualUsd);
            }
            else
            {
                state.ReservedCostUsd = Math.Max(0m, state.ReservedCostUsd - expired.EstimatedUsd);
            }
        }
    }

    private static void RebuildActiveWindowedCostQueue(AccountState state)
    {
        if (state.WindowedCostEntries.Count == 0)
        {
            return;
        }

        var remaining = new Queue<CostEntry>(state.WindowedCostEntries.Count);
        while (state.WindowedCostEntries.Count > 0)
        {
            var entry = state.WindowedCostEntries.Dequeue();
            if (!entry.IsExpired)
            {
                remaining.Enqueue(entry);
            }
        }

        while (remaining.Count > 0)
        {
            state.WindowedCostEntries.Enqueue(remaining.Dequeue());
        }
    }

    private static TimeSpan? ComputeTokenRetryAfter(
        AccountState state,
        long neededTokens,
        long tpmLimit,
        DateTimeOffset now)
    {
        long deficit = (state.TokensInWindow + neededTokens) - tpmLimit;
        if (deficit <= 0)
        {
            return TimeSpan.Zero;
        }

        long reclaimed = 0;
        foreach (var entry in state.TokenEntries)
        {
            reclaimed += entry.Tokens;
            if (reclaimed >= deficit)
            {
                return ClampPositive(entry.ExpiresAt - now);
            }
        }

        return null;
    }

    private static TimeSpan? ComputeBudgetRetryAfter(
        AccountState state,
        decimal neededUsd,
        decimal budgetLimit,
        DateTimeOffset now)
    {
        decimal deficit = (state.ReservedCostUsd + state.CommittedCostUsd + neededUsd) - budgetLimit;
        if (deficit <= 0m)
        {
            return TimeSpan.Zero;
        }

        decimal reclaimed = 0m;
        foreach (var entry in state.WindowedCostEntries)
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

    private static TimeSpan ClampPositive(TimeSpan span) =>
        span > TimeSpan.Zero ? span : TimeSpan.FromMilliseconds(1);

    private static void ValidateRequest(QuotaAcquireRequest request)
    {
        ArgumentNullException.ThrowIfNull(request);
        ArgumentException.ThrowIfNullOrWhiteSpace(request.ProviderInstanceId);

        if (request.EstimatedTokens < 0)
        {
            throw new ArgumentOutOfRangeException(
                nameof(request),
                request.EstimatedTokens,
                "EstimatedTokens cannot be negative.");
        }

        if (request.EstimatedCostUsd < 0m)
        {
            throw new ArgumentOutOfRangeException(
                nameof(request),
                request.EstimatedCostUsd,
                "EstimatedCostUsd cannot be negative.");
        }
    }

    private AccountState GetAccountState(string providerInstanceOrAccountId)
    {
        var accountId = ResolveAccountId(providerInstanceOrAccountId);
        if (!_accounts.TryGetValue(accountId, out var state))
        {
            throw new InvalidOperationException($"Billing account '{accountId}' is not registered.");
        }

        return state;
    }

    private static TaskCompletionSource SwapWakeSignal(AccountState state)
    {
        var previous = state.WakeSignal;
        state.WakeSignal = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        return previous;
    }

    private sealed class AccountState(AccountQuotaPolicy policy)
    {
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
        public TaskCompletionSource WakeSignal { get; set; } =
            new(TaskCreationOptions.RunContinuationsAsynchronously);
    }

    private sealed class TokenEntry(DateTimeOffset expiresAt, long tokens)
    {
        public DateTimeOffset ExpiresAt { get; } = expiresAt;
        public long Tokens { get; set; } = tokens;
        public bool IsExpired { get; set; }
    }

    private sealed class CostEntry(DateTimeOffset? expiresAt, decimal estimatedUsd)
    {
        public DateTimeOffset? ExpiresAt { get; } = expiresAt;
        public decimal EstimatedUsd { get; } = estimatedUsd;
        public decimal ActualUsd { get; set; }
        public bool IsSettled { get; set; }
        public bool IsExpired { get; set; }
    }

    private sealed class ReservationRecord(TokenEntry tokenEntry, CostEntry costEntry)
    {
        public TokenEntry TokenEntry { get; } = tokenEntry;
        public CostEntry CostEntry { get; } = costEntry;
        public bool ConcurrencyReleased { get; set; }
    }
}
