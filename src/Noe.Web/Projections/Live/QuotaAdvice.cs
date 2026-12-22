namespace Noe.Web.Projections.Live;

/// <summary>One provider pool: windows that draw from the same allowance, such as Claude's all-model limits.</summary>
public sealed record QuotaAccount(string ProviderKey, string Pool, IReadOnlyList<WorkspaceRateWindow> Windows,
    string? AccountId = null, string? AccountLabel = null)
{
    public string Key => string.IsNullOrEmpty(AccountId)
        ? ProviderKey + "::" + Pool
        : $"{ProviderKey}::{AccountId}::{Pool}";
    public string ProviderLabel => QuotaAdvice.ProviderLabel(ProviderKey);

    private string BasePoolLabel => string.Equals(Pool, ProviderKey, StringComparison.OrdinalIgnoreCase) ? "All models" : Pool;

    /// <summary>The provider's main limit id repeats the provider key. With multiple accounts, includes the account label.</summary>
    public string PoolLabel => string.IsNullOrWhiteSpace(AccountLabel)
        ? BasePoolLabel
        : BasePoolLabel == "All models"
            ? AccountLabel
            : $"{AccountLabel} · {BasePoolLabel}";

    public string DisplayName => ProviderLabel + " · " + PoolLabel;
    public string ShortName => string.IsNullOrWhiteSpace(AccountLabel) ? ProviderLabel + " " + BasePoolLabel : PoolLabel;

    public WorkspaceRateWindow? FiveHour => Windows.FirstOrDefault(w => w.Period == QuotaPacing.SessionPeriod);
    public WorkspaceRateWindow? Weekly => Windows.FirstOrDefault(w => w.Period == QuotaPacing.WeeklyPeriod);

    /// <summary>Windows not shown in the 5-hour or 7-day columns, such as extra usage.</summary>
    public IEnumerable<WorkspaceRateWindow> OtherWindows =>
        Windows.Where(w => w.Period != QuotaPacing.SessionPeriod && w.Period != QuotaPacing.WeeklyPeriod);

    public double? LowestRemaining => Windows.Count == 0 ? null : Windows.Min(w => QuotaPacing.Clamp(100 - w.UsedPercent));

    public string? Plan => Windows.Select(w => w.Plan).FirstOrDefault(p => !string.IsNullOrWhiteSpace(p));

    public DateTimeOffset ObservedAt => Windows.Count == 0 ? default : Windows.Max(w => w.ObservedAt);

    /// <summary>The window that drives pacing in <paramref name="mode"/>, when it has a reset time.</summary>
    public WorkspaceRateWindow? PacingWindow(QuotaPaceMode mode) =>
        (mode == QuotaPaceMode.Session ? FiveHour : Weekly) is { ResetsAt: not null } window ? window : null;
}

public sealed record QuotaHealth(int Active, int Healthy, int Warning, int Critical);

public sealed record QuotaUseNext(QuotaAccount Account, double Remaining, WindowPacing? Pacing, double Score);

public sealed record QuotaAdviceItem(QuotaAccount Account, string WindowLabel, WindowPacing Pacing)
{
    public string Key => Account.Key;
    public string Provider => Account.ProviderKey;
}

public sealed record QuotaShift(
    QuotaAdviceItem From,
    QuotaAdviceItem To,
    bool SameProvider,
    PaceUnit Unit,
    string UnitLabel,
    double FromBudgetPerUnit,
    double ToBudgetPerUnit,
    double BudgetDeltaPerUnit,
    string DeltaText,
    string FromCue,
    string ToCue)
{
    public string SummaryText => From.Account.ShortName + " -> " + To.Account.ShortName + " (" + DeltaText + ")";
}

public sealed record QuotaPacingAdvice(
    QuotaPaceMode Mode,
    IReadOnlyList<QuotaAdviceItem> UseMore,
    IReadOnlyList<QuotaAdviceItem> UseLess,
    IReadOnlyList<QuotaAdviceItem> Exhausted,
    IReadOnlyList<QuotaAdviceItem> OnPace,
    IReadOnlyList<QuotaAdviceItem> Early,
    IReadOnlyList<QuotaShift> Shifts)
{
    public int TotalEvaluated => UseMore.Count + UseLess.Count + Exhausted.Count + OnPace.Count + Early.Count;
}

/// <summary>Recommendations ported from the Quota Overview: health counts, Use Next picks and shift suggestions.</summary>
public static class QuotaAdvice
{
    private static readonly string[] ProviderOrder = ["claude", "codex", "antigravity", "xai", "zai"];

    public static string ProviderLabel(string key) => key switch
    {
        "claude" => "Claude",
        "codex" => "Codex",
        "antigravity" => "Antigravity",
        "xai" => "xAI",
        "zai" => "GLM",
        _ => key
    };

    public static int ProviderRank(string key)
    {
        var index = Array.IndexOf(ProviderOrder, key);
        return index < 0 ? ProviderOrder.Length : index;
    }

    /// <summary>Groups windows into pools, in provider order, then by account and pool with the main pool first.</summary>
    public static IReadOnlyList<QuotaAccount> Accounts(IEnumerable<WorkspaceRateWindow> windows) =>
        windows.GroupBy(w => (w.ProviderKey, AccountId: w.AccountId ?? "", w.Pool))
            .Select(g =>
            {
                var ordered = g.OrderBy(w => w.Period ?? TimeSpan.MaxValue).ThenBy(w => w.Window, StringComparer.Ordinal).ToArray();
                var label = ordered.Select(w => w.AccountLabel).FirstOrDefault(l => !string.IsNullOrWhiteSpace(l));
                return new QuotaAccount(g.Key.ProviderKey, g.Key.Pool, ordered,
                    string.IsNullOrEmpty(g.Key.AccountId) ? null : g.Key.AccountId, label);
            })
            .OrderBy(a => ProviderRank(a.ProviderKey))
            .ThenBy(a => a.ProviderKey, StringComparer.OrdinalIgnoreCase)
            .ThenBy(a => a.AccountLabel ?? "", StringComparer.OrdinalIgnoreCase)
            .ThenBy(a => a.FiveHour is null ? 1 : 0)
            .ThenBy(a => a.PoolLabel == "All models" ? 0 : 1)
            .ThenBy(a => a.Pool, StringComparer.OrdinalIgnoreCase)
            .ToArray();

    public static QuotaHealth Health(IEnumerable<QuotaAccount> accounts)
    {
        int active = 0, healthy = 0, warning = 0, critical = 0;
        foreach (var account in accounts)
        {
            active++;
            switch (QuotaPacing.Tone(account.LowestRemaining))
            {
                case QuotaTone.Crit: critical++; break;
                case QuotaTone.Warn: warning++; break;
                default: healthy++; break;
            }
        }
        return new(active, healthy, warning, critical);
    }

    /// <summary>Per provider, the pool with usable 5-hour and 7-day room and the most safe headroom.</summary>
    public static IReadOnlyDictionary<string, QuotaUseNext> UseNext(
        IEnumerable<QuotaAccount> accounts, QuotaPaceMode mode, DateTimeOffset now)
    {
        var picks = new Dictionary<string, QuotaUseNext>(StringComparer.Ordinal);
        foreach (var account in accounts)
        {
            var active = mode == QuotaPaceMode.Session ? account.FiveHour ?? account.Weekly : account.Weekly ?? account.FiveHour;
            var fiveRem = account.FiveHour is { } five ? 100 - five.UsedPercent : 100;
            var weekRem = account.Weekly is { } week ? 100 - week.UsedPercent : 100;
            double? headline = active is not null ? QuotaPacing.Round(100 - active.UsedPercent) : account.LowestRemaining;
            if (headline is not { } remaining) continue;

            var pacing = active is null ? null : QuotaPacing.Compute(active, now);
            var usable = fiveRem > 0 && weekRem > 0 ? 1 : 0;
            var score = usable * 10000 + Math.Min(fiveRem, weekRem) * 10 +
                (pacing?.SafeBudgetPerUnit * 4 ?? 0) + (pacing?.Status == PaceStatus.Under ? 200 : 0);

            if (!picks.TryGetValue(account.ProviderKey, out var best) || score > best.Score)
                picks[account.ProviderKey] = new(account, remaining, pacing, score);
        }
        return picks;
    }

    public static QuotaPacingAdvice Build(IEnumerable<QuotaAccount> accounts, QuotaPaceMode mode, DateTimeOffset now)
    {
        var useMore = new List<QuotaAdviceItem>();
        var useLess = new List<QuotaAdviceItem>();
        var exhausted = new List<QuotaAdviceItem>();
        var onPace = new List<QuotaAdviceItem>();
        var early = new List<QuotaAdviceItem>();

        foreach (var account in accounts)
        {
            if (account.PacingWindow(mode) is not { } window) continue;
            var pacing = QuotaPacing.Compute(window, now);
            if (pacing is null || pacing.RemainingSec <= 0) continue;
            var item = new QuotaAdviceItem(account, window.Window, pacing);
            (pacing.Status switch
            {
                PaceStatus.Under => useMore,
                PaceStatus.Over => useLess,
                PaceStatus.Exhausted => exhausted,
                PaceStatus.Early => early,
                _ => onPace
            }).Add(item);
        }

        StableSort(useMore, (a, b) =>
        {
            var waste = (b.Pacing.UnusedAtResetPct ?? 0) - (a.Pacing.UnusedAtResetPct ?? 0);
            if (waste != 0) return Math.Sign(waste);
            var spare = (b.Pacing.SafeBudgetPerUnit - b.Pacing.TargetRatePerUnit) -
                (a.Pacing.SafeBudgetPerUnit - a.Pacing.TargetRatePerUnit);
            if (Math.Abs(spare) > 0.05) return Math.Sign(spare);
            return Math.Sign(a.Pacing.PaceDeltaPct - b.Pacing.PaceDeltaPct);
        });

        StableSort(useLess, (a, b) =>
        {
            var aEx = a.Pacing.ExhaustsAt is not null ? 1 : 0;
            var bEx = b.Pacing.ExhaustsAt is not null ? 1 : 0;
            if (aEx != bEx) return bEx - aEx;
            if (aEx == 1 && a.Pacing.ExhaustsAt != b.Pacing.ExhaustsAt)
                return a.Pacing.ExhaustsAt!.Value.CompareTo(b.Pacing.ExhaustsAt!.Value);
            if (Math.Abs(b.Pacing.EarlyBySec - a.Pacing.EarlyBySec) > 60)
                return Math.Sign(b.Pacing.EarlyBySec - a.Pacing.EarlyBySec);
            return Math.Sign(b.Pacing.PaceDeltaPct - a.Pacing.PaceDeltaPct);
        });

        StableSort(exhausted, (a, b) => Math.Sign(b.Pacing.RemainingSec - a.Pacing.RemainingSec));

        return new(mode, useMore, useLess, exhausted, onPace, early, Shifts([.. exhausted, .. useLess], useMore));
    }

    private static void StableSort(List<QuotaAdviceItem> list, Comparison<QuotaAdviceItem> comparison)
    {
        var sorted = list.Order(Comparer<QuotaAdviceItem>.Create(comparison)).ToArray();
        list.Clear();
        list.AddRange(sorted);
    }

    private static List<QuotaShift> Shifts(List<QuotaAdviceItem> fromPool, List<QuotaAdviceItem> toPool)
    {
        var shifts = new List<QuotaShift>();
        if (fromPool.Count == 0 || toPool.Count == 0) return shifts;
        var matchedFrom = new HashSet<string>(StringComparer.Ordinal);
        var matchedTo = new HashSet<string>(StringComparer.Ordinal);

        // 1. Same provider first. 2. Any unused under-paced pool. 3. Reuse the best spare pool.
        foreach (var src in fromPool)
        {
            if (matchedFrom.Contains(src.Key)) continue;
            if (toPool.FirstOrDefault(t => !matchedTo.Contains(t.Key) && t.Provider == src.Provider) is { } dst)
                Pair(src, dst, true);
        }
        foreach (var src in fromPool)
        {
            if (matchedFrom.Contains(src.Key)) continue;
            if (toPool.FirstOrDefault(t => !matchedTo.Contains(t.Key)) is { } dst)
                Pair(src, dst, true);
        }
        foreach (var src in fromPool)
        {
            if (matchedFrom.Contains(src.Key)) continue;
            Pair(src, toPool.FirstOrDefault(t => t.Provider == src.Provider) ?? toPool[0], false);
        }
        return shifts;

        void Pair(QuotaAdviceItem src, QuotaAdviceItem dst, bool claimTarget)
        {
            shifts.Add(MakeShift(src, dst));
            matchedFrom.Add(src.Key);
            if (claimTarget) matchedTo.Add(dst.Key);
        }
    }

    private static QuotaShift MakeShift(QuotaAdviceItem src, QuotaAdviceItem dst)
    {
        var unit = dst.Pacing.Unit;
        var unitLabel = dst.Pacing.UnitLabel;
        var fromBudget = src.Pacing.Unit == unit ? src.Pacing.SafeBudgetPerUnit : 0;
        var toBudget = dst.Pacing.SafeBudgetPerUnit;
        var delta = Math.Max(0, toBudget - fromBudget);
        var deltaText = dst.Pacing.RemainingUnits < 1
            ? QuotaPacing.RoundText(dst.Pacing.RemainingPct) + "% spare left"
            : "+" + QuotaPacing.RateCompact(delta, unitLabel) + " headroom";
        var fromCue = src.Pacing.Status == PaceStatus.Exhausted ? "Limit hit" : src.Pacing.ProjectionText;
        return new(src, dst, src.Provider == dst.Provider, unit, unitLabel, fromBudget, toBudget, delta, deltaText,
            fromCue, dst.Pacing.ProjectionText);
    }
}
