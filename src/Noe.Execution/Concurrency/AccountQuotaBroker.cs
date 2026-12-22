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
    private readonly ConcurrentDictionary<string, AccountQuotaWindow> _accounts = new(StringComparer.Ordinal);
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
            _ => new AccountQuotaWindow(this, policy),
            (_, existing) =>
            {
                CompletedWaiter firstCompleted = default;
                List<CompletedWaiter>? extraCompleted = null;
                lock (existing.Gate)
                {
                    existing.Policy = policy;
                    if (existing.Waiters.Count > 0)
                    {
                        DrainWaitersLocked(existing, _timeProvider.GetUtcNow(), ref firstCompleted, ref extraCompleted);
                    }
                }

                CompleteWaiters(firstCompleted, extraCompleted);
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
        QuotaAcquireResult result;
        CompletedWaiter firstCompleted = default;
        List<CompletedWaiter>? extraCompleted = null;

        lock (state.Gate)
        {
            var now = _timeProvider.GetUtcNow();
            if (state.Waiters.Count > 0)
            {
                DrainWaitersLocked(state, now, ref firstCompleted, ref extraCompleted);
            }

            result = TryAcquireCore(state, request, now);
        }

        CompleteWaiters(firstCompleted, extraCompleted);
        return result;
    }

    /// <summary>
    /// Acquires a quota lease, waiting up to <paramref name="maxWait"/> when denied by a transient
    /// condition (concurrency, sliding RPM/TPM window, active retry-after, or windowed budget).
    /// Returns immediately on non-transient denials (e.g., non-windowed budget exhaustion or single
    /// request larger than the entire TPM/budget limit).
    /// Uses targeted FIFO draining and a single account timer to avoid thundering-herd wakeups.
    /// </summary>
    public ValueTask<QuotaAcquireResult> AcquireAsync(
        QuotaAcquireRequest request,
        TimeSpan? maxWait = null,
        CancellationToken ct = default)
    {
        ValidateRequest(request);

        if (maxWait is { } mw && mw < TimeSpan.Zero)
        {
            throw new ArgumentOutOfRangeException(nameof(maxWait), maxWait, "maxWait cannot be negative.");
        }

        if (ct.IsCancellationRequested)
        {
            return ValueTask.FromCanceled<QuotaAcquireResult>(ct);
        }

        var state = GetAccountState(request.ProviderInstanceId);
        AccountQuotaWindow.QuotaWaiter? waiter = null;
        QuotaAcquireResult? immediate = null;
        CompletedWaiter firstCompleted = default;
        List<CompletedWaiter>? extraCompleted = null;

        lock (state.Gate)
        {
            var now = _timeProvider.GetUtcNow();
            if (state.Waiters.Count > 0)
            {
                DrainWaitersLocked(state, now, ref firstCompleted, ref extraCompleted);
            }

            var attempt = TryAcquireCore(state, request, now);
            if (attempt.Granted || !IsTransientDenial(attempt, state) || (maxWait is { } zero && zero == TimeSpan.Zero))
            {
                immediate = attempt;
            }
            else
            {
                DateTimeOffset? deadline = maxWait is { } limit ? now + limit : null;
                waiter = new AccountQuotaWindow.QuotaWaiter(state, request, deadline, ct);
                state.Waiters.Enqueue(waiter);

                DateTimeOffset? wakeAt = ComputeWaiterWakeAt(now, attempt.RetryAfter, deadline);
                if (wakeAt is { } target)
                {
                    EnsureWakeTimerLocked(state, now, target);
                }
            }
        }

        CompleteWaiters(firstCompleted, extraCompleted);

        if (immediate is not null)
        {
            return ValueTask.FromResult(immediate);
        }

        if (!ct.CanBeCanceled)
        {
            return new ValueTask<QuotaAcquireResult>(waiter!.Task);
        }

        return AwaitWaiterWithCancellationAsync(waiter!, ct);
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
        CompletedWaiter firstCompleted = default;
        List<CompletedWaiter>? extraCompleted = null;

        lock (state.Gate)
        {
            if (state.RetryAfterUntil is not null)
            {
                state.RetryAfterUntil = null;
                if (state.Waiters.Count > 0)
                {
                    DrainWaitersLocked(state, _timeProvider.GetUtcNow(), ref firstCompleted, ref extraCompleted);
                }
            }
        }

        CompleteWaiters(firstCompleted, extraCompleted);
    }

    /// <summary>
    /// Resets accumulated committed budget spend for a billing account (e.g., start of a new billing cycle).
    /// Active unsettled reservations remain tracked until settled or released.
    /// </summary>
    public void ResetBudget(string providerInstanceOrAccountId)
    {
        var state = GetAccountState(providerInstanceOrAccountId);
        CompletedWaiter firstCompleted = default;
        List<CompletedWaiter>? extraCompleted = null;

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

            state.RebuildActiveWindowedCostQueue();
            if (state.Waiters.Count > 0)
            {
                DrainWaitersLocked(state, _timeProvider.GetUtcNow(), ref firstCompleted, ref extraCompleted);
            }
        }

        CompleteWaiters(firstCompleted, extraCompleted);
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
            state.PruneExpired(now);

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

        var reservation = (AccountQuotaWindow.ReservationRecord)reservationHandle;
        CompletedWaiter firstCompleted = default;
        List<CompletedWaiter>? extraCompleted = null;

        lock (state.Gate)
        {
            var now = _timeProvider.GetUtcNow();
            state.PruneExpired(now);

            var freedCapacity = false;

            // Reconcile TPM entry if it was tracked and is still within the active sliding window.
            if (reservation.TokenEntry is { IsExpired: false } tokenEntry)
            {
                var tokenDelta = actualTokens - tokenEntry.Tokens;
                tokenEntry.Tokens = actualTokens;
                state.TokensInWindow = Math.Max(0L, state.TokensInWindow + tokenDelta);
                if (tokenDelta < 0)
                {
                    freedCapacity = true;
                }
            }

            // Reconcile USD budget reservation -> committed spend.
            if (reservation.CostEntry is { } costEntry)
            {
                if (!costEntry.IsExpired)
                {
                    state.ReservedCostUsd = Math.Max(0m, state.ReservedCostUsd - costEntry.EstimatedUsd);
                    costEntry.IsSettled = true;
                    costEntry.ActualUsd = actualCostUsd;
                    state.CommittedCostUsd += actualCostUsd;

                    if (actualCostUsd < costEntry.EstimatedUsd)
                    {
                        freedCapacity = true;
                    }
                }
                else if (actualCostUsd > 0m)
                {
                    // Late settlement: the reservation's original window expired before the call completed,
                    // so its estimated reserve was already released. Record the actual committed cost now
                    // so long-running calls cannot silently bypass the budget ceiling.
                    if (state.Policy.BudgetWindow is { } bw)
                    {
                        var lateEntry = new AccountQuotaWindow.CostEntry(now + bw, estimatedUsd: 0m)
                        {
                            IsSettled = true,
                            ActualUsd = actualCostUsd,
                        };
                        state.WindowedCostEntries.Enqueue(lateEntry);
                    }

                    state.CommittedCostUsd += actualCostUsd;
                }
            }
            else if (reservation.TracksNonWindowedBudget)
            {
                state.ReservedCostUsd = Math.Max(0m, state.ReservedCostUsd - reservation.EstimatedCostUsd);
                state.CommittedCostUsd += actualCostUsd;
                if (actualCostUsd < reservation.EstimatedCostUsd)
                {
                    freedCapacity = true;
                }
            }

            if (freedCapacity && state.Waiters.Count > 0)
            {
                DrainWaitersLocked(state, now, ref firstCompleted, ref extraCompleted);
            }
        }

        CompleteWaiters(firstCompleted, extraCompleted);
    }

    internal void ReleaseConcurrencyInternal(string accountId, object reservationHandle)
    {
        if (!_accounts.TryGetValue(accountId, out var state))
        {
            return;
        }

        var reservation = (AccountQuotaWindow.ReservationRecord)reservationHandle;
        CompletedWaiter firstCompleted = default;
        List<CompletedWaiter>? extraCompleted = null;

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
                if (state.Waiters.Count > 0)
                {
                    DrainWaitersLocked(state, _timeProvider.GetUtcNow(), ref firstCompleted, ref extraCompleted);
                }
            }
        }

        CompleteWaiters(firstCompleted, extraCompleted);
    }

    private QuotaAcquireResult TryAcquireCore(
        AccountQuotaWindow state,
        QuotaAcquireRequest request,
        DateTimeOffset now)
    {
        state.PruneExpired(now);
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
                ? AccountQuotaWindow.ClampPositive(state.RequestExpirations.Peek() - now)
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
                retryAfter = state.ComputeTokenRetryAfter(request.EstimatedTokens, tpm, now);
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
                    retryAfter = state.ComputeBudgetRetryAfter(request.EstimatedCostUsd, budgetLimit, now);
                }

                return QuotaAcquireResult.Deny(
                    QuotaDenialReason.BudgetExceeded,
                    retryAfter,
                    $"Account '{state.AccountId}' budget ${projected:F4}/${budgetLimit:F4} exceeded.");
            }
        }

        // All checks passed — commit the reservation atomically under lock.
        state.ActiveConcurrent++;

        DateTimeOffset? rateExpiresAt = null;
        if (policy.RequestsPerMinute is not null)
        {
            rateExpiresAt = now + policy.RateWindow;
            state.RequestExpirations.Enqueue(rateExpiresAt.Value);
        }

        AccountQuotaWindow.TokenEntry? tokenEntry = null;
        if (policy.TokensPerMinute is not null)
        {
            tokenEntry = new AccountQuotaWindow.TokenEntry(rateExpiresAt ?? (now + policy.RateWindow), request.EstimatedTokens);
            state.TokenEntries.Enqueue(tokenEntry);
            state.TokensInWindow += request.EstimatedTokens;
        }

        AccountQuotaWindow.CostEntry? costEntry = null;
        bool tracksNonWindowedBudget = false;
        if (policy.BudgetLimitUsd is not null)
        {
            if (policy.BudgetWindow is { } bw)
            {
                costEntry = new AccountQuotaWindow.CostEntry(now + bw, request.EstimatedCostUsd);
                state.WindowedCostEntries.Enqueue(costEntry);
            }
            else
            {
                tracksNonWindowedBudget = true;
            }

            state.ReservedCostUsd += request.EstimatedCostUsd;
        }

        var reservation = new AccountQuotaWindow.ReservationRecord(
            tokenEntry,
            costEntry,
            tracksNonWindowedBudget,
            request.EstimatedCostUsd);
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

    private void DrainWaitersLocked(
        AccountQuotaWindow state,
        DateTimeOffset now,
        ref CompletedWaiter firstCompleted,
        ref List<CompletedWaiter>? extraCompleted)
    {
        DateTimeOffset? earliestWakeAt = null;
        var current = state.Waiters.Peek();

        while (current is not null)
        {
            var next = current.Next;
            if (current.Cancelled)
            {
                state.Waiters.Remove(current);
                current = next;
                continue;
            }

            var attempt = TryAcquireCore(state, current.Request, now);
            if (attempt.Granted)
            {
                state.Waiters.Remove(current);
                current.Dequeued = true;
                RecordCompleted(current, attempt, ref firstCompleted, ref extraCompleted);
                current = next;
                continue;
            }

            if (!IsTransientDenial(attempt, state) || (current.Deadline is { } dl && now >= dl))
            {
                state.Waiters.Remove(current);
                current.Dequeued = true;
                RecordCompleted(current, attempt, ref firstCompleted, ref extraCompleted);
                current = next;
                continue;
            }

            DateTimeOffset? wakeAt = ComputeWaiterWakeAt(now, attempt.RetryAfter, current.Deadline);
            if (wakeAt is { } target && (earliestWakeAt is null || target < earliestWakeAt.Value))
            {
                earliestWakeAt = target;
            }

            // If account-wide concurrency, RPM, or Retry-After is saturated, later waiters with
            // no earlier deadline cannot succeed either; scan remaining waiters only for deadlines.
            if (attempt.DenialReason is QuotaDenialReason.ConcurrencyExceeded
                or QuotaDenialReason.RpmExceeded
                or QuotaDenialReason.RetryAfter)
            {
                var tail = next;
                while (tail is not null)
                {
                    var tailNext = tail.Next;
                    if (tail.Cancelled)
                    {
                        state.Waiters.Remove(tail);
                    }
                    else if (tail.Deadline is { } tailDl)
                    {
                        if (now >= tailDl)
                        {
                            state.Waiters.Remove(tail);
                            tail.Dequeued = true;
                            RecordCompleted(tail, attempt, ref firstCompleted, ref extraCompleted);
                        }
                        else if (earliestWakeAt is null || tailDl < earliestWakeAt.Value)
                        {
                            earliestWakeAt = tailDl;
                        }
                    }

                    tail = tailNext;
                }

                break;
            }

            current = next;
        }

        if (state.Waiters.Count == 0)
        {
            DisposeWakeTimerLocked(state);
        }
        else if (earliestWakeAt is { } nextWake)
        {
            EnsureWakeTimerLocked(state, now, nextWake);
        }
        else
        {
            DisarmWakeTimerLocked(state);
        }
    }

    private static DateTimeOffset? ComputeWaiterWakeAt(
        DateTimeOffset now,
        TimeSpan? retryAfter,
        DateTimeOffset? deadline)
    {
        DateTimeOffset? retryAt = retryAfter is { } ra && ra > TimeSpan.Zero ? now + ra : null;
        if (retryAt is { } r && deadline is { } d)
        {
            return r < d ? r : d;
        }

        return retryAt ?? deadline;
    }

    private void EnsureWakeTimerLocked(AccountQuotaWindow state, DateTimeOffset now, DateTimeOffset targetAt)
    {
        var delay = targetAt - now;
        if (delay <= TimeSpan.Zero)
        {
            delay = TimeSpan.FromMilliseconds(1);
        }

        var boundedDelay = delay > MaxSingleDelayChunk ? MaxSingleDelayChunk : delay;
        var boundedTarget = now + boundedDelay;

        if (state.WakeTimer is not null)
        {
            if (state.WakeTimerDueAt is { } existingDue && existingDue <= boundedTarget)
            {
                return;
            }

            state.WakeTimer.Change(boundedDelay, Timeout.InfiniteTimeSpan);
            state.WakeTimerDueAt = boundedTarget;
            return;
        }

        state.WakeTimerDueAt = boundedTarget;
        state.WakeTimer = _timeProvider.CreateTimer(
            static callbackState =>
            {
                var targetState = (AccountQuotaWindow)callbackState!;
                targetState.Broker.OnTimerTick(targetState);
            },
            state,
            boundedDelay,
            Timeout.InfiniteTimeSpan);
    }

    private static void DisarmWakeTimerLocked(AccountQuotaWindow state)
    {
        if (state.WakeTimer is not null && state.WakeTimerDueAt is not null)
        {
            state.WakeTimer.Change(Timeout.InfiniteTimeSpan, Timeout.InfiniteTimeSpan);
            state.WakeTimerDueAt = null;
        }
    }

    private static void DisposeWakeTimerLocked(AccountQuotaWindow state)
    {
        if (state.WakeTimer is { } timer)
        {
            state.WakeTimer = null;
            state.WakeTimerDueAt = null;
            timer.Dispose();
        }
    }

    private void OnTimerTick(AccountQuotaWindow state)
    {
        CompletedWaiter firstCompleted = default;
        List<CompletedWaiter>? extraCompleted = null;

        lock (state.Gate)
        {
            state.WakeTimerDueAt = null;
            if (state.Waiters.Count == 0)
            {
                DisposeWakeTimerLocked(state);
                return;
            }

            DrainWaitersLocked(state, _timeProvider.GetUtcNow(), ref firstCompleted, ref extraCompleted);
        }

        CompleteWaiters(firstCompleted, extraCompleted);
    }

    private static void CancelWaiter(AccountQuotaWindow.QuotaWaiter waiter)
    {
        var state = waiter.Window;
        bool shouldCancel;

        lock (state.Gate)
        {
            if (waiter.Dequeued)
            {
                shouldCancel = false;
            }
            else
            {
                state.Waiters.Remove(waiter);
                waiter.Cancelled = true;
                shouldCancel = true;

                if (state.Waiters.Count == 0)
                {
                    DisposeWakeTimerLocked(state);
                }
            }
        }

        if (shouldCancel)
        {
            waiter.TrySetCanceled(waiter.Token);
        }
    }

    private static async ValueTask<QuotaAcquireResult> AwaitWaiterWithCancellationAsync(
        AccountQuotaWindow.QuotaWaiter waiter,
        CancellationToken ct)
    {
        var registration = ct.Register(
            static callbackState => CancelWaiter((AccountQuotaWindow.QuotaWaiter)callbackState!),
            waiter);
        try
        {
            return await waiter.Task.ConfigureAwait(false);
        }
        finally
        {
            registration.Unregister();
        }
    }

    private static void RecordCompleted(
        AccountQuotaWindow.QuotaWaiter waiter,
        QuotaAcquireResult result,
        ref CompletedWaiter firstCompleted,
        ref List<CompletedWaiter>? extraCompleted)
    {
        var item = new CompletedWaiter(waiter, result);
        if (firstCompleted.Waiter is null)
        {
            firstCompleted = item;
        }
        else
        {
            extraCompleted ??= [];
            extraCompleted.Add(item);
        }
    }

    private static void CompleteWaiters(
        CompletedWaiter firstCompleted,
        List<CompletedWaiter>? extraCompleted)
    {
        if (firstCompleted.Waiter is not null)
        {
            firstCompleted.Waiter.TrySetResult(firstCompleted.Result);
        }

        if (extraCompleted is not null)
        {
            for (int i = 0; i < extraCompleted.Count; i++)
            {
                var item = extraCompleted[i];
                item.Waiter.TrySetResult(item.Result);
            }
        }
    }

    private static bool IsTransientDenial(QuotaAcquireResult result, AccountQuotaWindow state) =>
        result.DenialReason switch
        {
            QuotaDenialReason.ConcurrencyExceeded => true,
            QuotaDenialReason.RetryAfter => true,
            QuotaDenialReason.RpmExceeded => true,
            QuotaDenialReason.TpmExceeded => result.RetryAfter is not null,
            QuotaDenialReason.BudgetExceeded => state.Policy.BudgetWindow is not null && result.RetryAfter is not null,
            _ => false,
        };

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

    private AccountQuotaWindow GetAccountState(string providerInstanceOrAccountId)
    {
        var accountId = ResolveAccountId(providerInstanceOrAccountId);
        if (!_accounts.TryGetValue(accountId, out var state))
        {
            throw new InvalidOperationException($"Billing account '{accountId}' is not registered.");
        }

        return state;
    }

    private readonly record struct CompletedWaiter(
        AccountQuotaWindow.QuotaWaiter Waiter,
        QuotaAcquireResult Result);
}
