using System.Globalization;
using System.Text;
using Noe.Contracts.Ui;
using Noe.Web.Components.Models;
using Noe.Web.Projections;

namespace Noe.Web.Pages.Analytics;

public sealed record AnalyticsDailyChartPoint(
    string Label,
    decimal SpendUsd,
    decimal CacheSavingsUsd,
    double CacheHitPercent);

public sealed record AnalyticsChartBar(
    string Label,
    decimal SpendUsd,
    decimal CacheSavingsUsd,
    double CacheHitPercent,
    double SpendX,
    double SpendY,
    double SpendHeight,
    double SavingsX,
    double SavingsY,
    double SavingsHeight,
    double BarWidth,
    double CenterX,
    double HitY,
    bool ShowLabel);

public sealed record AnalyticsChartGridLine(
    double Y,
    string UsdLabel,
    string PercentLabel);

public sealed record AnalyticsChartGeometry(
    bool IsEmpty,
    double Width,
    double Height,
    double PlotLeft,
    double PlotRight,
    double PlotTop,
    double BaseY,
    IReadOnlyList<AnalyticsChartGridLine> GridLines,
    IReadOnlyList<AnalyticsChartBar> Bars,
    string HitRatioPolylinePoints)
{
    public static readonly AnalyticsChartGeometry Empty = new(
        true,
        760,
        220,
        52,
        714,
        18,
        186,
        [],
        [],
        string.Empty);
}

public sealed record AnalyticsModelProfileRow(
    string Model,
    string ProfileLabel,
    IReadOnlyList<string> ProfileBadges,
    string PricingTierLabel,
    bool IsPeakAware,
    double? PeakSharePercent,
    bool HasAdaptivePriming,
    string? CapBadge,
    int Runs,
    long InputTokens,
    long CachedInputTokens,
    long OutputTokens,
    long ReasoningTokens,
    double CacheHitPercent,
    decimal EstimatedCostUsd,
    double CostSharePercent,
    string AccentHex);

public sealed record AnalyticsSpecialistCardModel(
    NoeSpecialistRole Role,
    string PrimaryModelLabel,
    int Runs,
    TimeSpan MedianLatency,
    decimal AvgCostUsd,
    double RunSharePercent,
    string AccentVar);

public sealed record AuditEntryDisplayModel(
    string EntryId,
    DateTimeOffset OccurredAt,
    string TimestampLabel,
    string RelativeAgeLabel,
    string ActorUserId,
    string ActorDisplayName,
    string ActorInitials,
    bool IsSystemActor,
    string? RunAs,
    long AuthorityTermValue,
    string ProjectSlug,
    string Action,
    string Outcome,
    NoeBadgeVariant KindVariant,
    NoeBadgeVariant OutcomeVariant,
    string Summary,
    string? DeepLinkHref,
    string? DeepLinkFragUrl,
    string DeepLinkLabel,
    string DeepLinkIcon);

public static class AnalyticsDisplayDefaults
{
    public const string DefaultSpendColor = "var(--noe-accent)";
    public const string DefaultSavingsColor = "var(--noe-accent-cyan)";
    public const string DefaultCacheHitColor = "var(--noe-verified)";
    public const string DefaultCostPerPrColor = "var(--noe-swarm)";

    public static string NormalizeTab(string? tab) =>
        tab?.Trim().ToLowerInvariant() switch
        {
            "audit" or "activity" or "feed" => "audit",
            _ => "cost"
        };

    public static string FormatUsdPrecise(decimal amount)
    {
        var abs = Math.Abs(amount);
        var sign = amount < 0 ? "-" : string.Empty;
        return $"{sign}${abs.ToString("0.00", CultureInfo.InvariantCulture)}";
    }

    public static string FormatPercent(double value, int decimals = 1)
    {
        var safe = double.IsFinite(value) ? Math.Clamp(value, 0, 100) : 0;
        var format = decimals <= 0 ? "0" : $"0.{new string('0', decimals)}";
        return $"{safe.ToString(format, CultureInfo.InvariantCulture)}%";
    }

    public static string FmtSvg(double value) =>
        double.IsFinite(value) ? value.ToString("0.##", CultureInfo.InvariantCulture) : "0";

    public static double ComputeWeightedCacheHitPercent(SeededAnalyticsDetail? detail)
    {
        if (detail is not { ByModel.Count: > 0 })
        {
            return 0;
        }

        long totalInput = 0;
        long totalCached = 0;
        foreach (var model in detail.ByModel)
        {
            totalInput += Math.Max(0, model.InputTokens);
            totalCached += Math.Clamp(model.CachedInputTokens, 0, Math.Max(0, model.InputTokens));
        }

        if (totalInput <= 0)
        {
            return 0;
        }

        return Math.Clamp((double)totalCached / totalInput * 100.0, 0, 100);
    }

    public static long ComputeTotalCachedInputTokens(SeededAnalyticsDetail? detail)
    {
        if (detail is not { ByModel.Count: > 0 })
        {
            return 0;
        }

        long sum = 0;
        foreach (var model in detail.ByModel)
        {
            sum += Math.Max(0, model.CachedInputTokens);
        }

        return sum;
    }

    public static long ComputeTotalReasoningTokens(IReadOnlyList<AnalyticsModelProfileRow> models)
    {
        long sum = 0;
        foreach (var model in models)
        {
            sum += Math.Max(0, model.ReasoningTokens);
        }

        return sum;
    }

    public static IReadOnlyList<AnalyticsDailyChartPoint> BuildDailyChartPoints(
        AnalyticsPageProjection projection,
        SeededAnalyticsDetail? detail,
        IReadOnlyList<AnalyticsSeriesPoint>? cacheSavingsOverride = null)
    {
        ArgumentNullException.ThrowIfNull(projection);
        var costSeries = projection.CostSeries;
        if (costSeries.Count == 0)
        {
            return [];
        }

        var fallbackHit = ComputeWeightedCacheHitPercent(detail);
        var swaFactor = detail is { SwaPrimingSavingsPercent: > 0 }
            ? Math.Clamp((decimal)(detail.SwaPrimingSavingsPercent / 100.0), 0m, 0.90m)
            : 0m;

        var points = new List<AnalyticsDailyChartPoint>(costSeries.Count);
        for (var i = 0; i < costSeries.Count; i++)
        {
            var label = costSeries[i].Label;
            var spend = Math.Max(0m, costSeries[i].Value);

            var hitPct = detail?.CacheHitSeries is { Count: > 0 } hitSeries && i < hitSeries.Count
                ? Math.Clamp((double)hitSeries[i].Value, 0, 100)
                : fallbackHit;

            if (!double.IsFinite(hitPct))
            {
                hitPct = 0;
            }

            decimal savings;
            if (cacheSavingsOverride is { Count: > 0 } ov && i < ov.Count)
            {
                savings = Math.Max(0m, ov[i].Value);
            }
            else
            {
                var hitRatio = (decimal)(hitPct / 100.0);
                savings = Math.Round(spend * swaFactor * hitRatio, 4, MidpointRounding.AwayFromZero);
            }

            points.Add(new AnalyticsDailyChartPoint(label, spend, savings, hitPct));
        }

        return points;
    }

    public static IReadOnlyList<double> BuildCostPerPrSparkline(
        AnalyticsPageProjection projection,
        decimal fallbackCostPerPr)
    {
        ArgumentNullException.ThrowIfNull(projection);
        if (projection.CostSeries.Count == 0)
        {
            return [];
        }

        var avgPrsPerDay = projection.MergedPrCount > 0
            ? (double)projection.MergedPrCount / projection.CostSeries.Count
            : 0;

        if (avgPrsPerDay <= 0 || !double.IsFinite(avgPrsPerDay))
        {
            var val = (double)Math.Max(0m, fallbackCostPerPr);
            return projection.CostSeries.Select(_ => double.IsFinite(val) ? val : 0).ToArray();
        }

        return projection.CostSeries
            .Select(p =>
            {
                var cost = (double)Math.Max(0m, p.Value);
                var perPr = cost / avgPrsPerDay;
                return double.IsFinite(perPr) ? Math.Round(perPr, 3, MidpointRounding.AwayFromZero) : 0;
            })
            .ToArray();
    }

    public static AnalyticsChartGeometry BuildSpendChartGeometry(
        IReadOnlyList<AnalyticsDailyChartPoint> points,
        double width = 760,
        double height = 220)
    {
        if (points.Count == 0)
        {
            return AnalyticsChartGeometry.Empty;
        }

        var safeW = double.IsFinite(width) && width >= 240 ? width : 760;
        var safeH = double.IsFinite(height) && height >= 140 ? height : 220;

        const double padLeft = 52;
        const double padRight = 46;
        const double padTop = 18;
        const double padBottom = 34;

        var plotW = Math.Max(40.0, safeW - padLeft - padRight);
        var plotH = Math.Max(40.0, safeH - padTop - padBottom);
        var baseY = padTop + plotH;

        decimal rawMaxUsd = 0m;
        foreach (var p in points)
        {
            if (p.SpendUsd > rawMaxUsd) rawMaxUsd = p.SpendUsd;
            if (p.CacheSavingsUsd > rawMaxUsd) rawMaxUsd = p.CacheSavingsUsd;
        }

        var axisMaxUsd = Math.Max(0.5, (double)rawMaxUsd * 1.15);
        if (!double.IsFinite(axisMaxUsd) || axisMaxUsd <= 0)
        {
            axisMaxUsd = 1.0;
        }

        var gridLines = new List<AnalyticsChartGridLine>(5);
        for (var step = 0; step <= 4; step++)
        {
            var fraction = step / 4.0;
            var y = baseY - (fraction * plotH);
            var usdValue = axisMaxUsd * fraction;
            var pctValue = fraction * 100.0;
            gridLines.Add(new AnalyticsChartGridLine(
                y,
                $"${usdValue.ToString("0.00", CultureInfo.InvariantCulture)}",
                $"{Math.Round(pctValue).ToString("0", CultureInfo.InvariantCulture)}%"));
        }

        var count = points.Count;
        var slotW = plotW / count;
        var barGap = Math.Min(3.0, slotW * 0.1);
        var barW = Math.Clamp(((slotW * 0.68) - barGap) / 2.0, 4.0, 18.0);
        var labelStep = count > 16 ? Math.Max(1, (int)Math.Ceiling(count / 12.0)) : 1;

        var bars = new List<AnalyticsChartBar>(count);
        var polyline = new StringBuilder(count * 12);

        for (var i = 0; i < count; i++)
        {
            var pt = points[i];
            var centerX = padLeft + (slotW * (i + 0.5));
            var spendVal = Math.Max(0.0, (double)pt.SpendUsd);
            var saveVal = Math.Max(0.0, (double)pt.CacheSavingsUsd);

            var spendH = Math.Clamp((spendVal / axisMaxUsd) * plotH, 0, plotH);
            if (spendVal > 0 && spendH < 2.0) spendH = 2.0;

            var saveH = Math.Clamp((saveVal / axisMaxUsd) * plotH, 0, plotH);
            if (saveVal > 0 && saveH < 2.0) saveH = 2.0;

            var spendX = centerX - (barGap / 2.0) - barW;
            var saveX = centerX + (barGap / 2.0);
            var spendY = baseY - spendH;
            var saveY = baseY - saveH;

            var hitClamped = double.IsFinite(pt.CacheHitPercent) ? Math.Clamp(pt.CacheHitPercent, 0, 100) : 0;
            var hitY = padTop + ((1.0 - (hitClamped / 100.0)) * plotH);
            if (!double.IsFinite(hitY)) hitY = baseY;

            if (i > 0)
            {
                polyline.Append(' ');
            }

            polyline.Append(FmtSvg(centerX)).Append(',').Append(FmtSvg(hitY));

            var showLabel = (i % labelStep == 0) || (i == count - 1);
            bars.Add(new AnalyticsChartBar(
                pt.Label,
                pt.SpendUsd,
                pt.CacheSavingsUsd,
                hitClamped,
                spendX,
                spendY,
                spendH,
                saveX,
                saveY,
                saveH,
                barW,
                centerX,
                hitY,
                showLabel));
        }

        return new AnalyticsChartGeometry(
            false,
            safeW,
            safeH,
            padLeft,
            safeW - padRight,
            padTop,
            baseY,
            gridLines,
            bars,
            polyline.ToString());
    }

    public static IReadOnlyList<AnalyticsModelProfileRow> BuildModelProfileRows(
        AnalyticsPageProjection projection,
        SeededAnalyticsDetail? detail)
    {
        ArgumentNullException.ThrowIfNull(projection);
        if (detail is not { ByModel.Count: > 0 })
        {
            return [];
        }

        var totalCost = detail.ByModel.Sum(static m => Math.Max(0m, m.EstimatedCostUsd));
        var totalRuns = Math.Max(0, projection.TotalRuns);
        var defaultRunsByModel = AllocateModelRuns(detail.ByModel, totalRuns);

        var rows = new List<AnalyticsModelProfileRow>(detail.ByModel.Count);
        for (var i = 0; i < detail.ByModel.Count; i++)
        {
            var m = detail.ByModel[i];
            var share = totalCost > 0m
                ? Math.Clamp((double)(Math.Max(0m, m.EstimatedCostUsd) / totalCost * 100m), 0, 100)
                : 0;
            var hitPct = double.IsFinite(m.CacheHitPercent) ? Math.Clamp(m.CacheHitPercent, 0, 100) : 0;
            var runs = defaultRunsByModel[i];

            var lower = m.Model.ToLowerInvariant();
            if (lower.Contains("deepseek", StringComparison.Ordinal))
            {
                rows.Add(new AnalyticsModelProfileRow(
                    Model: m.Model,
                    ProfileLabel: "flash-code",
                    ProfileBadges: ["flash-code", "adaptive priming"],
                    PricingTierLabel: "Peak vs off-peak",
                    IsPeakAware: true,
                    PeakSharePercent: 29.0,
                    HasAdaptivePriming: true,
                    CapBadge: null,
                    Runs: runs,
                    InputTokens: Math.Max(0, m.InputTokens),
                    CachedInputTokens: Math.Max(0, m.CachedInputTokens),
                    OutputTokens: Math.Max(0, m.OutputTokens),
                    ReasoningTokens: 164_000,
                    CacheHitPercent: hitPct,
                    EstimatedCostUsd: Math.Max(0m, m.EstimatedCostUsd),
                    CostSharePercent: share,
                    AccentHex: DefaultSpendColor));
            }
            else if (lower.Contains("ember", StringComparison.Ordinal))
            {
                rows.Add(new AnalyticsModelProfileRow(
                    Model: m.Model,
                    ProfileLabel: "flash-default",
                    ProfileBadges: ["flash-default"],
                    PricingTierLabel: "Flat · 150 RPM / 3M TPM",
                    IsPeakAware: false,
                    PeakSharePercent: null,
                    HasAdaptivePriming: false,
                    CapBadge: "16k/32k cap",
                    Runs: runs,
                    InputTokens: Math.Max(0, m.InputTokens),
                    CachedInputTokens: Math.Max(0, m.CachedInputTokens),
                    OutputTokens: Math.Max(0, m.OutputTokens),
                    ReasoningTokens: 82_000,
                    CacheHitPercent: hitPct,
                    EstimatedCostUsd: Math.Max(0m, m.EstimatedCostUsd),
                    CostSharePercent: share,
                    AccentHex: DefaultSavingsColor));
            }
            else if (lower.Contains("claude", StringComparison.Ordinal) || lower.Contains("opus", StringComparison.Ordinal))
            {
                rows.Add(new AnalyticsModelProfileRow(
                    Model: m.Model,
                    ProfileLabel: "frontier-plan",
                    ProfileBadges: ["frontier-plan", "frontier-escalate"],
                    PricingTierLabel: "Frontier escalation",
                    IsPeakAware: false,
                    PeakSharePercent: null,
                    HasAdaptivePriming: false,
                    CapBadge: null,
                    Runs: runs,
                    InputTokens: Math.Max(0, m.InputTokens),
                    CachedInputTokens: Math.Max(0, m.CachedInputTokens),
                    OutputTokens: Math.Max(0, m.OutputTokens),
                    ReasoningTokens: 112_000,
                    CacheHitPercent: hitPct,
                    EstimatedCostUsd: Math.Max(0m, m.EstimatedCostUsd),
                    CostSharePercent: share,
                    AccentHex: "var(--noe-role-pm)"));
            }
            else if (lower.Contains("astra", StringComparison.Ordinal) || lower.Contains("gpt", StringComparison.Ordinal))
            {
                rows.Add(new AnalyticsModelProfileRow(
                    Model: m.Model,
                    ProfileLabel: "frontier-review",
                    ProfileBadges: ["frontier-review"],
                    PricingTierLabel: "Frontier escalation",
                    IsPeakAware: false,
                    PeakSharePercent: null,
                    HasAdaptivePriming: false,
                    CapBadge: null,
                    Runs: runs,
                    InputTokens: Math.Max(0, m.InputTokens),
                    CachedInputTokens: Math.Max(0, m.CachedInputTokens),
                    OutputTokens: Math.Max(0, m.OutputTokens),
                    ReasoningTokens: 54_000,
                    CacheHitPercent: hitPct,
                    EstimatedCostUsd: Math.Max(0m, m.EstimatedCostUsd),
                    CostSharePercent: share,
                    AccentHex: "var(--noe-role-review)"));
            }
            else
            {
                rows.Add(new AnalyticsModelProfileRow(
                    Model: m.Model,
                    ProfileLabel: "standard",
                    ProfileBadges: ["standard"],
                    PricingTierLabel: "Metered",
                    IsPeakAware: false,
                    PeakSharePercent: null,
                    HasAdaptivePriming: false,
                    CapBadge: null,
                    Runs: runs,
                    InputTokens: Math.Max(0, m.InputTokens),
                    CachedInputTokens: Math.Max(0, m.CachedInputTokens),
                    OutputTokens: Math.Max(0, m.OutputTokens),
                    ReasoningTokens: 0,
                    CacheHitPercent: hitPct,
                    EstimatedCostUsd: Math.Max(0m, m.EstimatedCostUsd),
                    CostSharePercent: share,
                    AccentHex: DefaultCacheHitColor));
            }
        }

        return rows;
    }

    private static int[] AllocateModelRuns(IReadOnlyList<SeededModelCostBreakdown> models, int totalRuns)
    {
        var result = new int[models.Count];
        if (models.Count == 0 || totalRuns <= 0)
        {
            return result;
        }

        // Default seeded proportions when TotalRuns matches the canonical 148-run demo window.
        if (models.Count == 4 &&
            totalRuns == 148 &&
            models[0].Model.Contains("DeepSeek", StringComparison.OrdinalIgnoreCase) &&
            models[1].Model.Contains("Ember", StringComparison.OrdinalIgnoreCase) &&
            models[2].Model.Contains("claude", StringComparison.OrdinalIgnoreCase) &&
            models[3].Model.Contains("astra", StringComparison.OrdinalIgnoreCase))
        {
            return [68, 52, 16, 12];
        }

        var totalInput = models.Sum(static m => Math.Max(0L, m.InputTokens));
        var assigned = 0;
        for (var i = 0; i < models.Count; i++)
        {
            if (i == models.Count - 1)
            {
                result[i] = Math.Max(0, totalRuns - assigned);
            }
            else if (totalInput > 0)
            {
                var share = (double)Math.Max(0L, models[i].InputTokens) / totalInput;
                result[i] = (int)Math.Round(totalRuns * share, MidpointRounding.AwayFromZero);
                assigned += result[i];
            }
            else
            {
                result[i] = totalRuns / models.Count;
                assigned += result[i];
            }
        }

        return result;
    }

    public static IReadOnlyList<AnalyticsSpecialistCardModel> DefaultSpecialistBreakdown(int totalRuns)
    {
        var safeRuns = Math.Max(0, totalRuns);
        int pm, coding, qa, review;
        if (safeRuns == 148)
        {
            pm = 22;
            coding = 68;
            qa = 34;
            review = 24;
        }
        else if (safeRuns > 0)
        {
            pm = (int)Math.Round(safeRuns * 0.15, MidpointRounding.AwayFromZero);
            coding = (int)Math.Round(safeRuns * 0.46, MidpointRounding.AwayFromZero);
            qa = (int)Math.Round(safeRuns * 0.23, MidpointRounding.AwayFromZero);
            review = Math.Max(0, safeRuns - pm - coding - qa);
        }
        else
        {
            pm = coding = qa = review = 0;
        }

        double Share(int count) => safeRuns > 0 ? Math.Clamp((double)count / safeRuns * 100.0, 0, 100) : 0;

        return
        [
            new(NoeSpecialistRole.Pm, "claude-opus-5-5 · frontier-plan", pm, TimeSpan.FromSeconds(18.4), 0.34m, Share(pm), "var(--noe-role-pm)"),
            new(NoeSpecialistRole.Coding, "DeepSeek-V4.1-Flash-1214", coding, TimeSpan.FromSeconds(26.8), 0.06m, Share(coding), "var(--noe-role-coding)"),
            new(NoeSpecialistRole.Qa, "Meta Muse Ember 1.1", qa, TimeSpan.FromSeconds(14.2), 0.05m, Share(qa), "var(--noe-role-qa)"),
            new(NoeSpecialistRole.Review, "gpt-6.3-astra · frontier-review", review, TimeSpan.FromSeconds(21.5), 0.35m, Share(review), "var(--noe-role-review)")
        ];
    }

    public static IReadOnlyList<AuditEntryDisplayModel> MapAuditEntries(
        IReadOnlyList<AuditEntryProjection> entries,
        DateTimeOffset referenceTime,
        IReadOnlyDictionary<string, string>? actorNames = null,
        IReadOnlyDictionary<string, string>? projectByEntryId = null)
    {
        ArgumentNullException.ThrowIfNull(entries);
        return entries
            .OrderByDescending(static e => e.OccurredAt)
            .Select(e => MapAuditEntry(e, referenceTime, actorNames, projectByEntryId))
            .ToArray();
    }

    private static AuditEntryDisplayModel MapAuditEntry(
        AuditEntryProjection entry,
        DateTimeOffset referenceTime,
        IReadOnlyDictionary<string, string>? actorNames,
        IReadOnlyDictionary<string, string>? projectByEntryId)
    {
        var actorId = entry.ActorUserId?.Value ?? "system";
        var isSystem = entry.ActorUserId is null;
        var displayName = ResolveActorDisplayName(actorId, actorNames);
        var initials = NoeDisplayHelpers.GetInitials(displayName);
        var project = (projectByEntryId is not null && projectByEntryId.TryGetValue(entry.EntryId, out var explicitProj) && !string.IsNullOrWhiteSpace(explicitProj))
            ? explicitProj
            : InferProjectSlug(entry.TargetRef);

        var (href, fragUrl, linkLabel, linkIcon) = ResolveDeepLink(entry.Action, entry.TargetRef, project);
        var summary = BuildAuditSummary(entry.Action, entry.TargetRef, entry.Outcome);

        return new AuditEntryDisplayModel(
            EntryId: entry.EntryId,
            OccurredAt: entry.OccurredAt,
            TimestampLabel: entry.OccurredAt.ToUniversalTime().ToString("yyyy-MM-dd HH:mm", CultureInfo.InvariantCulture),
            RelativeAgeLabel: FormatRelativeAge(entry.OccurredAt, referenceTime),
            ActorUserId: actorId,
            ActorDisplayName: displayName,
            ActorInitials: initials,
            IsSystemActor: isSystem,
            RunAs: string.IsNullOrWhiteSpace(entry.RunAs) ? null : entry.RunAs,
            AuthorityTermValue: entry.AuthorityTerm.Value,
            ProjectSlug: project,
            Action: entry.Action,
            Outcome: entry.Outcome,
            KindVariant: ResolveActionBadgeVariant(entry.Action),
            OutcomeVariant: ResolveOutcomeBadgeVariant(entry.Outcome),
            Summary: summary,
            DeepLinkHref: href,
            DeepLinkFragUrl: fragUrl,
            DeepLinkLabel: linkLabel,
            DeepLinkIcon: linkIcon);
    }

    public static string InferProjectSlug(string? targetRef)
    {
        if (string.IsNullOrWhiteSpace(targetRef))
        {
            return "workspace";
        }

        var trimmed = targetRef.Trim();
        var lower = trimmed.ToLowerInvariant();
        if (lower.Contains("/noe#", StringComparison.Ordinal) ||
            lower.StartsWith("req-noe-", StringComparison.Ordinal) ||
            lower.StartsWith("shr-noe-", StringComparison.Ordinal) ||
            lower.StartsWith("thr-noe-", StringComparison.Ordinal) ||
            lower.StartsWith("prj-noe", StringComparison.Ordinal))
        {
            return "noe";
        }

        if (lower.Contains("terrascale", StringComparison.Ordinal) ||
            lower.StartsWith("req-terra-", StringComparison.Ordinal) ||
            lower.StartsWith("thr-ts-", StringComparison.Ordinal))
        {
            return "terrascale-core";
        }

        if (lower.Contains("edge-proxy", StringComparison.Ordinal) ||
            lower.StartsWith("thr-ep-", StringComparison.Ordinal))
        {
            return "edge-proxy";
        }

        return "workspace";
    }

    private static string ResolveActorDisplayName(string actorUserId, IReadOnlyDictionary<string, string>? actorNames)
    {
        if (actorNames is not null && actorNames.TryGetValue(actorUserId, out var custom) && !string.IsNullOrWhiteSpace(custom))
        {
            return custom;
        }

        return actorUserId.ToLowerInvariant() switch
        {
            "usr-mario" => "Mario Karaziaki",
            "usr-elena" => "Elena Vance",
            "usr-kai" => "Kai Tanaka",
            "system" => "System",
            _ => actorUserId.StartsWith("usr-", StringComparison.OrdinalIgnoreCase)
                ? actorUserId[4..]
                : actorUserId
        };
    }

    private static (string? Href, string? FragUrl, string Label, string Icon) ResolveDeepLink(
        string action,
        string targetRef,
        string projectSlug)
    {
        if (string.IsNullOrWhiteSpace(targetRef))
        {
            return (null, null, string.Empty, "external-link");
        }

        var target = targetRef.Trim();
        var lower = target.ToLowerInvariant();
        var actLower = action.Trim().ToLowerInvariant();

        if (lower.StartsWith("pr:", StringComparison.Ordinal))
        {
            var hashIdx = target.IndexOf('#');
            var prNum = hashIdx >= 0 ? target[(hashIdx + 1)..] : target;
            var slug = string.Equals(projectSlug, "workspace", StringComparison.OrdinalIgnoreCase) ? "noe" : projectSlug;
            return ($"/p/{slug}?pr={Uri.EscapeDataString(prNum)}", $"/frag/p/{slug}", $"PR #{prNum}", "git-pull-request");
        }

        if (lower.StartsWith("thr-", StringComparison.Ordinal))
        {
            var slug = string.Equals(projectSlug, "workspace", StringComparison.OrdinalIgnoreCase) ? "noe" : projectSlug;
            return ($"/p/{slug}/t/{Uri.EscapeDataString(target)}", $"/frag/p/{slug}/t/{Uri.EscapeDataString(target)}", "Thread", "bot");
        }

        if (lower.StartsWith("req-", StringComparison.Ordinal))
        {
            return ($"/needs-you#{Uri.EscapeDataString(target)}", "/frag/needs-you", "Request", "bell");
        }

        if (lower.StartsWith("sbx-", StringComparison.Ordinal))
        {
            return ($"/sandboxes#sbx-{Uri.EscapeDataString(target)}", "/frag/sandboxes?tab=sandboxes", "Sandbox", "server");
        }

        if (lower.StartsWith("shr-", StringComparison.Ordinal) || actLower.StartsWith("share.", StringComparison.Ordinal))
        {
            return ($"/s/{Uri.EscapeDataString(target)}", null, "Snapshot", "share-2");
        }

        if (lower.StartsWith("policy:", StringComparison.Ordinal) || actLower.StartsWith("policy.", StringComparison.Ordinal))
        {
            return ("/settings#policy", "/frag/settings", "Policy", "shield");
        }

        if (actLower.StartsWith("secret.", StringComparison.Ordinal))
        {
            return ("/settings#vault", "/frag/settings", "Vault", "key");
        }

        if (actLower.StartsWith("authority.", StringComparison.Ordinal))
        {
            return ("/settings/general#authority", "/frag/settings/general", "Authority", "lock");
        }

        if (actLower.StartsWith("effects.", StringComparison.Ordinal))
        {
            return ("/sandboxes?tab=recoverability", "/frag/sandboxes?tab=recoverability", "Recoverability", "refresh-cw");
        }

        return (null, null, target, "external-link");
    }

    private static string BuildAuditSummary(string action, string targetRef, string outcome) =>
        action.Trim().ToLowerInvariant() switch
        {
            "pow.verify" => $"Verified proof-of-work round for {targetRef}",
            "needs_you.claim" => $"Claimed Needs-you request {targetRef}",
            "needs_you.release" => $"Released claim on Needs-you request {targetRef}",
            "needs_you.answer" => $"Answered Needs-you request {targetRef}",
            "sandbox.sleep" => $"Put sandbox {targetRef} to sleep after idle threshold",
            "sandbox.wake" => $"Woke sandbox {targetRef} for execution",
            "sandbox.create" => $"Provisioned sandbox {targetRef}",
            "sandbox.delete" => $"Deleted evacuated sandbox {targetRef}",
            "share.create" => $"Issued read-only snapshot link {targetRef}",
            "share.revoke" => $"Revoked read-only snapshot link {targetRef}",
            "policy.activate" => $"Activated trusted policy revision {targetRef}",
            "secret.rotate" => $"Rotated vault secret metadata {targetRef}",
            "effects.reconcile" => $"Reconciled uncertain external effects ({targetRef})",
            "finding.triage" => $"Triaged review finding {targetRef} → {outcome}",
            _ => $"{action} on {targetRef} ({outcome})"
        };

    public static NoeBadgeVariant ResolveActionBadgeVariant(string action)
    {
        var lower = action.Trim().ToLowerInvariant();
        if (lower.StartsWith("pow.", StringComparison.Ordinal) || lower.StartsWith("merge.", StringComparison.Ordinal))
            return NoeBadgeVariant.Verified;
        if (lower.StartsWith("needs_you.", StringComparison.Ordinal))
            return NoeBadgeVariant.NeedsYou;
        if (lower.StartsWith("sandbox.", StringComparison.Ordinal))
            return NoeBadgeVariant.Working;
        if (lower.StartsWith("share.", StringComparison.Ordinal))
            return NoeBadgeVariant.Accent;
        if (lower.StartsWith("policy.", StringComparison.Ordinal) || lower.StartsWith("handler.", StringComparison.Ordinal))
            return NoeBadgeVariant.Pm;
        if (lower.StartsWith("secret.", StringComparison.Ordinal))
            return NoeBadgeVariant.Waiting;
        if (lower.StartsWith("authority.", StringComparison.Ordinal) || lower.StartsWith("rollback.", StringComparison.Ordinal))
            return NoeBadgeVariant.Review;
        if (lower.StartsWith("effects.", StringComparison.Ordinal))
            return NoeBadgeVariant.Coding;
        return NoeBadgeVariant.Outline;
    }

    public static NoeBadgeVariant ResolveOutcomeBadgeVariant(string outcome) =>
        outcome.Trim().ToLowerInvariant() switch
        {
            "verified" or "activated" or "reconciled" or "answered" or "resolved" or "issued" => NoeBadgeVariant.Verified,
            "claimed" or "sleeping" or "open" or "rotated" => NoeBadgeVariant.Outline,
            "revoked" or "failed" or "denied" => NoeBadgeVariant.Failed,
            _ => NoeBadgeVariant.Idle
        };

    public static string BuildAuditQueryUrl(
        string basePath,
        string? actor = null,
        string? project = null,
        string? kind = null,
        bool includeTabAudit = true)
    {
        var parts = new List<string>(4);
        if (includeTabAudit)
        {
            parts.Add("tab=audit");
        }

        if (!string.IsNullOrWhiteSpace(actor))
        {
            parts.Add($"actor={Uri.EscapeDataString(actor.Trim())}");
        }

        if (!string.IsNullOrWhiteSpace(project))
        {
            parts.Add($"project={Uri.EscapeDataString(project.Trim())}");
        }

        if (!string.IsNullOrWhiteSpace(kind))
        {
            parts.Add($"kind={Uri.EscapeDataString(kind.Trim())}");
        }

        return parts.Count == 0 ? basePath : $"{basePath}?{string.Join('&', parts)}";
    }

    public static string FormatRelativeAge(DateTimeOffset timestamp, DateTimeOffset referenceTime)
    {
        var delta = referenceTime - timestamp;
        if (delta < TimeSpan.Zero)
        {
            delta = TimeSpan.Zero;
        }

        if (delta.TotalSeconds < 60)
        {
            return $"{Math.Max(1, (int)Math.Round(delta.TotalSeconds)).ToString(CultureInfo.InvariantCulture)}s ago";
        }

        if (delta.TotalMinutes < 60)
        {
            return $"{((int)delta.TotalMinutes).ToString(CultureInfo.InvariantCulture)}m ago";
        }

        if (delta.TotalHours < 24)
        {
            return $"{((int)delta.TotalHours).ToString(CultureInfo.InvariantCulture)}h ago";
        }

        return $"{((int)delta.TotalDays).ToString(CultureInfo.InvariantCulture)}d ago";
    }
}
