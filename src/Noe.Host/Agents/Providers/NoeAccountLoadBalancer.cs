using System.Collections.Concurrent;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Projections.Live;

namespace Noe.Host.Agents.Providers;

/// <summary>
/// CLIProxy-style multi-account load balancer and failover coordinator across all workspace subscriptions
/// (Codex CLI, Claude Code CLI, Antigravity CLI, OpenCode CLI, API keys, and OpenAI-compatible endpoints).
/// Tracks live in-flight concurrency, per-account failure cooldowns, quota headroom, and prompt-cache session affinity.
/// </summary>
public sealed class NoeAccountLoadBalancer : IAccountPoolStatusProvider
{
    private static readonly TimeSpan QuotaFreshness = TimeSpan.FromMinutes(30);
    private static readonly TimeSpan BackgroundRefreshInterval = TimeSpan.FromMinutes(2);
    private static readonly TimeSpan MinRateLimitCooldown = TimeSpan.FromSeconds(5);
    private static readonly TimeSpan MaxCooldown = TimeSpan.FromHours(6);
    private const int MaxAffinityEntries = 4096;

    private readonly TimeProvider _clock;
    private readonly ConcurrentDictionary<(WorkspaceId Workspace, string SubscriptionId), AccountState> _states = new();
    private readonly ConcurrentDictionary<(WorkspaceId Workspace, AccountPoolKey Pool), RoundRobinCursor> _cursors = new();
    private readonly ConcurrentDictionary<(WorkspaceId Workspace, AccountPoolKey Pool, string AffinityKey), string> _affinity = new();
    private readonly ConcurrentDictionary<WorkspaceId, long> _lastBackgroundRefreshMs = new();

    /// <summary>Optional non-blocking quota refresh callback triggered when QuotaAware runs on stale multi-account pools.</summary>
    internal Func<WorkspaceId, CancellationToken, Task>? RefreshQuotaAsync { get; set; }

    public NoeAccountLoadBalancer(TimeProvider? clock = null)
    {
        _clock = clock ?? TimeProvider.System;
    }

    private sealed class RoundRobinCursor
    {
        public long Value;
    }

    internal sealed class AccountState(string subscriptionId, string providerKey)
    {
        public readonly object Gate = new();
        public string SubscriptionId { get; } = subscriptionId;
        public string ProviderKey { get; set; } = providerKey;
        public int InFlight;
        public long TotalRequests;
        public long TotalSuccesses;
        public long TotalFailures;
        public int ConsecutiveFailures;
        public DateTimeOffset LastSelectedAt;
        public DateTimeOffset? LastSuccessAt;
        public DateTimeOffset? CooldownUntil;
        public NoeModelErrorKind? CooldownReason;
        public double? QuotaRemainingPct;
        public DateTimeOffset? QuotaResetAt;
        public double PaceBonus;
        public DateTimeOffset? QuotaObservedAt;

        public bool HasFreshQuota(DateTimeOffset now) =>
            QuotaObservedAt is { } observed && QuotaRemainingPct is not null &&
            now - observed <= QuotaFreshness &&
            (QuotaResetAt is null || QuotaResetAt > now);

        public double? EffectiveQuotaRemaining(DateTimeOffset now) =>
            HasFreshQuota(now) ? QuotaRemainingPct : null;
    }

    /// <summary>An active in-flight lease on a chosen account. Disposing decrements concurrency.</summary>
    public sealed class AccountLease : IDisposable
    {
        private readonly AccountState _state;
        private int _released;

        internal AccountLease(NoeTeamModelProvider provider, AccountState state)
        {
            Provider = provider;
            _state = state;
        }

        public NoeTeamModelProvider Provider { get; }

        public void Dispose()
        {
            if (Interlocked.Exchange(ref _released, 1) != 0) return;
            lock (_state.Gate)
            {
                if (_state.InFlight > 0) _state.InFlight--;
            }
        }
    }

    /// <summary>Returns all enabled, supported accounts in the same pool as <paramref name="primary"/> that allow <paramref name="modelId"/>.</summary>
    public static IReadOnlyList<NoeTeamModelProvider> ResolvePool(
        IReadOnlyList<NoeTeamModelProvider> allProviders,
        NoeTeamModelProvider primary,
        string modelId)
    {
        var poolKey = AccountPoolKey.From(primary.Kind, primary.ProviderType, primary.ApiBaseUrl);
        var list = new List<NoeTeamModelProvider>();
        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var candidate in allProviders)
        {
            if (!candidate.Supported || !candidate.Allows(modelId)) continue;
            if (AccountPoolKey.From(candidate.Kind, candidate.ProviderType, candidate.ApiBaseUrl) != poolKey) continue;
            var id = candidate.EffectiveSubscriptionId;
            if (seen.Add(id)) list.Add(candidate);
        }
        if (seen.Add(primary.EffectiveSubscriptionId))
            list.Insert(0, primary);
        return list;
    }

    /// <summary>Whether a failure kind indicates an account-specific issue that should immediately fail over to a sibling account.</summary>
    public static bool IsFailoverEligible(NoeModelErrorKind kind) => kind is
        NoeModelErrorKind.RateLimited or
        NoeModelErrorKind.QuotaExhausted or
        NoeModelErrorKind.Auth or
        NoeModelErrorKind.Transient or
        NoeModelErrorKind.ModelUnavailable;

    /// <summary>
    /// Selects the best available account from <paramref name="candidates"/> according to <paramref name="strategy"/>
    /// and acquires an in-flight lease. Returns <see langword="null"/> when all candidates are excluded.
    /// </summary>
    public AccountLease? Acquire(
        WorkspaceId workspace,
        IReadOnlyList<NoeTeamModelProvider> candidates,
        TeamLoadBalanceStrategy strategy = TeamLoadBalanceStrategy.QuotaAware,
        string? affinityKey = null,
        IReadOnlySet<string>? excludedSubscriptionIds = null)
    {
        if (candidates.Count == 0) return null;
        var now = _clock.GetUtcNow();
        var poolKey = AccountPoolKey.From(candidates[0].Kind, candidates[0].ProviderType, candidates[0].ApiBaseUrl);

        var eligible = new List<(NoeTeamModelProvider Provider, AccountState State, int Index,
            int InFlight, DateTimeOffset LastSelected, DateTimeOffset? CooldownUntil,
            double? QuotaRemaining, double PaceBonus)>(candidates.Count);

        var hasAnyFreshQuota = false;
        for (int i = 0; i < candidates.Count; i++)
        {
            var candidate = candidates[i];
            var subId = candidate.EffectiveSubscriptionId;
            if (excludedSubscriptionIds is not null && excludedSubscriptionIds.Contains(subId))
                continue;
            var state = GetOrCreateState(workspace, subId, candidate.ProviderKey);
            int inFlight;
            DateTimeOffset lastSelected;
            DateTimeOffset? cooldownUntil;
            double? quotaRemaining;
            double paceBonus;
            lock (state.Gate)
            {
                state.ProviderKey = candidate.ProviderKey;
                if (state.CooldownUntil is { } until && until <= now)
                {
                    state.CooldownUntil = null;
                    state.CooldownReason = null;
                }
                inFlight = state.InFlight;
                lastSelected = state.LastSelectedAt;
                cooldownUntil = state.CooldownUntil;
                quotaRemaining = state.EffectiveQuotaRemaining(now);
                paceBonus = state.HasFreshQuota(now) ? state.PaceBonus : 0;
            }
            if (quotaRemaining is not null) hasAnyFreshQuota = true;
            eligible.Add((candidate, state, i, inFlight, lastSelected, cooldownUntil, quotaRemaining, paceBonus));
        }

        if (eligible.Count == 0) return null;

        if (strategy == TeamLoadBalanceStrategy.QuotaAware && candidates.Count > 1 && !hasAnyFreshQuota)
            MaybeTriggerBackgroundRefresh(workspace, now);

        // Tier 1: Ready (not cooling down and not reporting exhausted quota).
        // Tier 2: Reported exhausted quota (<= 1%), not explicitly cooling down.
        // Tier 3: Cooling down (only used if every candidate is cooling down; picks earliest recovery).
        var ready = eligible.Where(e => e.CooldownUntil is null && (e.QuotaRemaining is null || e.QuotaRemaining > 1.0)).ToList();
        var pool = ready.Count > 0 ? ready
            : eligible.Where(e => e.CooldownUntil is null).ToList();

        (NoeTeamModelProvider Provider, AccountState State, int Index, int InFlight, DateTimeOffset LastSelected,
            DateTimeOffset? CooldownUntil, double? QuotaRemaining, double PaceBonus) chosen;

        if (pool.Count == 0)
        {
            // All candidates are cooling down; pick the one whose cooldown expires soonest.
            chosen = eligible
                .OrderBy(e => e.CooldownUntil ?? DateTimeOffset.MinValue)
                .ThenBy(e => e.InFlight)
                .ThenBy(e => e.Provider.Priority)
                .ThenBy(e => e.Index)
                .First();
        }
        else if (pool.Count == 1)
        {
            chosen = pool[0];
        }
        else
        {
            string? preferredSubId = null;
            if (!string.IsNullOrEmpty(affinityKey))
                _affinity.TryGetValue((workspace, poolKey, affinityKey), out preferredSubId);

            chosen = strategy switch
            {
                TeamLoadBalanceStrategy.FillFirst => SelectFillFirst(pool),
                TeamLoadBalanceStrategy.RoundRobin => SelectRoundRobin(workspace, poolKey, pool),
                _ => SelectQuotaAware(pool, preferredSubId, now),
            };
        }

        lock (chosen.State.Gate)
        {
            chosen.State.InFlight++;
            chosen.State.TotalRequests++;
            chosen.State.LastSelectedAt = now;
        }
        return new AccountLease(chosen.Provider, chosen.State);
    }

    private static (NoeTeamModelProvider Provider, AccountState State, int Index, int InFlight, DateTimeOffset LastSelected,
        DateTimeOffset? CooldownUntil, double? QuotaRemaining, double PaceBonus) SelectFillFirst(
        List<(NoeTeamModelProvider Provider, AccountState State, int Index, int InFlight, DateTimeOffset LastSelected,
            DateTimeOffset? CooldownUntil, double? QuotaRemaining, double PaceBonus)> pool) =>
        pool.OrderBy(e => e.Provider.Priority)
            .ThenBy(e => e.Index)
            .First();

    private (NoeTeamModelProvider Provider, AccountState State, int Index, int InFlight, DateTimeOffset LastSelected,
        DateTimeOffset? CooldownUntil, double? QuotaRemaining, double PaceBonus) SelectRoundRobin(
        WorkspaceId workspace,
        AccountPoolKey poolKey,
        List<(NoeTeamModelProvider Provider, AccountState State, int Index, int InFlight, DateTimeOffset LastSelected,
            DateTimeOffset? CooldownUntil, double? QuotaRemaining, double PaceBonus)> pool)
    {
        // Spread concurrent requests across least-busy accounts first, then apply weighted round-robin.
        var minInFlight = pool.Min(e => e.InFlight);
        var leastBusy = pool.Where(e => e.InFlight == minInFlight)
            .OrderBy(e => e.Provider.Priority)
            .ThenBy(e => e.Index)
            .ToList();
        if (leastBusy.Count == 1) return leastBusy[0];

        var totalWeight = 0;
        foreach (var item in leastBusy)
            totalWeight += Math.Clamp(item.Provider.Weight, 1, 20);
        var cursor = _cursors.GetOrAdd((workspace, poolKey), static _ => new());
        var tick = (int)((ulong)(Interlocked.Increment(ref cursor.Value) - 1) % (ulong)totalWeight);
        var acc = 0;
        foreach (var item in leastBusy)
        {
            acc += Math.Clamp(item.Provider.Weight, 1, 20);
            if (tick < acc) return item;
        }
        return leastBusy[0];
    }

    private static (NoeTeamModelProvider Provider, AccountState State, int Index, int InFlight, DateTimeOffset LastSelected,
        DateTimeOffset? CooldownUntil, double? QuotaRemaining, double PaceBonus) SelectQuotaAware(
        List<(NoeTeamModelProvider Provider, AccountState State, int Index, int InFlight, DateTimeOffset LastSelected,
            DateTimeOffset? CooldownUntil, double? QuotaRemaining, double PaceBonus)> pool,
        string? preferredSubId,
        DateTimeOffset now)
    {
        var best = pool[0];
        var bestScore = double.NegativeInfinity;
        foreach (var item in pool)
        {
            var weight = Math.Max(1, item.Provider.Weight);
            var loadPenalty = item.InFlight * (30.0 / weight);
            var quotaScore = item.QuotaRemaining is { } remaining
                ? remaining + item.PaceBonus
                : 65.0 + Math.Min(15.0, item.LastSelected == default ? 15.0 : Math.Max(0, (now - item.LastSelected).TotalSeconds / 4.0));
            var weightBonus = Math.Log2(weight) * 8.0;
            var priorityBonus = -item.Provider.Priority * 5.0;
            var affinityBonus = preferredSubId is not null &&
                string.Equals(item.Provider.EffectiveSubscriptionId, preferredSubId, StringComparison.Ordinal) &&
                item.InFlight == 0 &&
                (item.QuotaRemaining is null || item.QuotaRemaining >= 20.0)
                ? 12.0 : 0.0;

            var score = quotaScore + weightBonus + priorityBonus + affinityBonus - loadPenalty;
            if (score > bestScore + 0.0001 ||
                (Math.Abs(score - bestScore) <= 0.0001 && CompareTieBreak(item, best) < 0))
            {
                best = item;
                bestScore = score;
            }
        }
        return best;
    }

    private static int CompareTieBreak(
        (NoeTeamModelProvider Provider, AccountState State, int Index, int InFlight, DateTimeOffset LastSelected,
            DateTimeOffset? CooldownUntil, double? QuotaRemaining, double PaceBonus) a,
        (NoeTeamModelProvider Provider, AccountState State, int Index, int InFlight, DateTimeOffset LastSelected,
            DateTimeOffset? CooldownUntil, double? QuotaRemaining, double PaceBonus) b)
    {
        var cmp = a.InFlight.CompareTo(b.InFlight);
        if (cmp != 0) return cmp;
        cmp = a.LastSelected.CompareTo(b.LastSelected);
        if (cmp != 0) return cmp;
        cmp = a.Provider.Priority.CompareTo(b.Provider.Priority);
        if (cmp != 0) return cmp;
        return a.Index.CompareTo(b.Index);
    }

    public void RecordSuccess(WorkspaceId workspace, NoeTeamModelProvider provider, string? affinityKey = null)
    {
        var now = _clock.GetUtcNow();
        var subId = provider.EffectiveSubscriptionId;
        var state = GetOrCreateState(workspace, subId, provider.ProviderKey);
        lock (state.Gate)
        {
            state.TotalSuccesses++;
            state.ConsecutiveFailures = 0;
            state.CooldownUntil = null;
            state.CooldownReason = null;
            state.LastSuccessAt = now;
        }
        if (!string.IsNullOrEmpty(affinityKey))
        {
            if (_affinity.Count >= MaxAffinityEntries) _affinity.Clear();
            var poolKey = AccountPoolKey.From(provider.Kind, provider.ProviderType, provider.ApiBaseUrl);
            _affinity[(workspace, poolKey, affinityKey)] = subId;
        }
    }

    public void RecordFailure(WorkspaceId workspace, NoeTeamModelProvider provider, NoeModelException error)
    {
        var now = _clock.GetUtcNow();
        var subId = provider.EffectiveSubscriptionId;
        var state = GetOrCreateState(workspace, subId, provider.ProviderKey);
        lock (state.Gate)
        {
            state.TotalFailures++;
            if (error.Kind is NoeModelErrorKind.ContextOverflow or NoeModelErrorKind.InvalidRequest)
                return;

            state.ConsecutiveFailures++;
            var cooldown = ComputeCooldown(error, state.ConsecutiveFailures, state.QuotaResetAt, now);
            if (cooldown > TimeSpan.Zero)
            {
                var until = now + cooldown;
                if (state.CooldownUntil is null || until > state.CooldownUntil)
                {
                    state.CooldownUntil = until;
                    state.CooldownReason = error.Kind;
                }
            }
        }
    }

    private static TimeSpan ComputeCooldown(NoeModelException error, int failures, DateTimeOffset? quotaResetAt, DateTimeOffset now)
    {
        var factor = Math.Pow(2, Math.Clamp(failures - 1, 0, 5));
        return error.Kind switch
        {
            NoeModelErrorKind.RateLimited => error.RetryAfter is { } retry && retry > TimeSpan.Zero
                ? Clamp(retry, MinRateLimitCooldown, MaxCooldown)
                : Clamp(TimeSpan.FromSeconds(30 * factor), MinRateLimitCooldown, TimeSpan.FromMinutes(15)),
            NoeModelErrorKind.QuotaExhausted => error.RetryAfter is { } retry && retry > TimeSpan.Zero
                ? Clamp(retry, TimeSpan.FromSeconds(30), MaxCooldown)
                : quotaResetAt is { } reset && reset > now
                    ? Clamp(reset - now, TimeSpan.FromSeconds(30), MaxCooldown)
                    : Clamp(TimeSpan.FromMinutes(15 * factor), TimeSpan.FromMinutes(15), TimeSpan.FromHours(1)),
            NoeModelErrorKind.Auth => Clamp(TimeSpan.FromMinutes(10 * factor), TimeSpan.FromMinutes(10), TimeSpan.FromHours(1)),
            NoeModelErrorKind.Transient => Clamp(TimeSpan.FromSeconds(10 * factor), TimeSpan.FromSeconds(10), TimeSpan.FromMinutes(2)),
            NoeModelErrorKind.ModelUnavailable => TimeSpan.FromMinutes(2),
            _ => TimeSpan.FromSeconds(5),
        };
    }

    private static TimeSpan Clamp(TimeSpan value, TimeSpan min, TimeSpan max) =>
        value < min ? min : value > max ? max : value;

    /// <summary>Updates cached quota headroom for an account from any <see cref="IWorkspaceRateLimits"/> reader.</summary>
    public void UpdateQuota(WorkspaceId workspace, string subscriptionId, string providerKey, IReadOnlyList<WorkspaceRateWindow> windows)
    {
        if (string.IsNullOrWhiteSpace(subscriptionId) || windows.Count == 0) return;
        var now = _clock.GetUtcNow();
        var active = windows.Where(w => w.ResetsAt is null || w.ResetsAt > now).ToArray();
        if (active.Length == 0) return;

        var relevant = active.Where(w => !w.Pool.Equals("Extra usage", StringComparison.OrdinalIgnoreCase)).ToArray();
        if (relevant.Length == 0) relevant = active;

        var fiveHour = relevant.Where(w => w.Period == QuotaPacing.SessionPeriod).ToArray();
        var weekly = relevant.Where(w => w.Period == QuotaPacing.WeeklyPeriod).ToArray();
        var fiveRem = fiveHour.Length > 0 ? fiveHour.Min(w => Math.Clamp(100 - w.UsedPercent, 0, 100)) : (double?)null;
        var weekRem = weekly.Length > 0 ? weekly.Min(w => Math.Clamp(100 - w.UsedPercent, 0, 100)) : (double?)null;
        var effectiveRem = (fiveRem, weekRem) switch
        {
            ({ } f, { } w) => Math.Min(f, w),
            ({ } f, null) => f,
            (null, { } w) => w,
            _ => relevant.Min(w => Math.Clamp(100 - w.UsedPercent, 0, 100))
        };

        var bindingWindow = relevant.OrderBy(w => 100 - w.UsedPercent).First();
        var pacing = QuotaPacing.Compute(bindingWindow, now);
        var paceBonus = pacing?.Status switch
        {
            PaceStatus.Under => 12.0,
            PaceStatus.Over => -15.0,
            PaceStatus.Exhausted => -100.0,
            _ => 0.0
        };
        var soonestReset = relevant.Where(w => w.ResetsAt > now).Select(w => w.ResetsAt!.Value).Order().Cast<DateTimeOffset?>().FirstOrDefault();

        var state = GetOrCreateState(workspace, subscriptionId, providerKey);
        lock (state.Gate)
        {
            state.QuotaRemainingPct = effectiveRem;
            state.QuotaResetAt = soonestReset;
            state.PaceBonus = paceBonus;
            state.QuotaObservedAt = now;
            if (effectiveRem > 5.0 && state.CooldownReason == NoeModelErrorKind.QuotaExhausted)
            {
                state.CooldownUntil = null;
                state.CooldownReason = null;
                state.ConsecutiveFailures = 0;
            }
        }
    }

    /// <summary>Resets cooldowns and session affinities for a workspace after subscriptions or credentials change.</summary>
    public void ClearWorkspace(WorkspaceId workspace)
    {
        foreach (var key in _states.Keys)
        {
            if (key.Workspace != workspace) continue;
            if (_states.TryGetValue(key, out var state))
            {
                lock (state.Gate)
                {
                    state.CooldownUntil = null;
                    state.CooldownReason = null;
                    state.ConsecutiveFailures = 0;
                }
            }
        }
        foreach (var key in _affinity.Keys)
        {
            if (key.Workspace == workspace)
                _affinity.TryRemove(key, out _);
        }
    }

    public IReadOnlyList<TeamAccountHealthDto> GetStatus(WorkspaceId workspace)
    {
        var now = _clock.GetUtcNow();
        var result = new List<TeamAccountHealthDto>();
        foreach (var (key, state) in _states)
        {
            if (key.Workspace != workspace) continue;
            lock (state.Gate)
            {
                var cooling = state.CooldownUntil is { } until && until > now;
                var status = cooling ? "cooling_down"
                    : state.InFlight > 0 ? "active"
                    : "ready";
                result.Add(new TeamAccountHealthDto(
                    state.SubscriptionId,
                    state.ProviderKey,
                    status,
                    state.InFlight,
                    state.TotalRequests,
                    state.TotalSuccesses,
                    state.TotalFailures,
                    cooling ? state.CooldownUntil : null,
                    cooling ? state.CooldownReason?.ToString() : null,
                    state.EffectiveQuotaRemaining(now),
                    state.LastSuccessAt));
            }
        }
        return result.OrderBy(r => r.ProviderKey, StringComparer.OrdinalIgnoreCase).ToArray();
    }

    private AccountState GetOrCreateState(WorkspaceId workspace, string subscriptionId, string providerKey) =>
        _states.GetOrAdd((workspace, subscriptionId), static (k, pk) => new AccountState(k.SubscriptionId, pk), providerKey);

    private void MaybeTriggerBackgroundRefresh(WorkspaceId workspace, DateTimeOffset now)
    {
        if (RefreshQuotaAsync is not { } refresh) return;
        var nowMs = now.ToUnixTimeMilliseconds();
        var minGapMs = (long)BackgroundRefreshInterval.TotalMilliseconds;
        while (true)
        {
            var prev = _lastBackgroundRefreshMs.GetOrAdd(workspace, 0);
            if (prev != 0 && nowMs - prev < minGapMs) return;
            if (_lastBackgroundRefreshMs.TryUpdate(workspace, nowMs, prev)) break;
        }
        _ = Task.Run(async () =>
        {
            try
            {
                using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(25));
                await refresh(workspace, cts.Token).ConfigureAwait(false);
            }
            catch (Exception ex) when (ex is not OutOfMemoryException) { }
        });
    }
}
