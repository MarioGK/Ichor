using System.Collections.Immutable;
using System.Diagnostics.CodeAnalysis;
using Noe.Providers.Routing;

namespace Noe.Providers.Profiles;

/// <summary>
/// One versioned price for a model, in USD per million tokens. <see cref="PeakMultiplier"/> applies to
/// every component while <see cref="PeakWindow"/> reports peak (1 = flat pricing).
/// </summary>
public sealed record PriceEntry
{
    public required ModelRef Model { get; init; }

    /// <summary>The dated model snapshot this price covers, e.g. <c>DeepSeek-V4.1-Flash-1214</c>.</summary>
    public required string Snapshot { get; init; }

    public required DateOnly EffectiveFrom { get; init; }

    /// <summary>Uncached (cache-miss) input price per million tokens.</summary>
    public required decimal InputPerMillion { get; init; }

    public required decimal CachedInputPerMillion { get; init; }

    public required decimal OutputPerMillion { get; init; }

    public decimal PeakMultiplier { get; init; } = 1m;

    public PeakWindowKind PeakWindow { get; init; } = PeakWindowKind.None;
}

/// <summary>Which peak schedule (if any) a price follows.</summary>
public enum PeakWindowKind
{
    None,
    DeepSeek,
}

/// <summary>Token counts for one request, split by billing class.</summary>
public readonly record struct TokenUsage(long CacheMissInputTokens, long CacheHitInputTokens, long OutputTokens);

/// <summary>
/// Data-driven, versioned pricing (Astra M14). Routing logic never hardcodes prices; it asks this catalog.
/// </summary>
public sealed class VersionedPricingCatalog
{
    private const decimal PerMillion = 1_000_000m;
    private readonly ImmutableArray<PriceEntry> _entries;

    public VersionedPricingCatalog(IEnumerable<PriceEntry> entries, DeepSeekPeakSchedule peakSchedule)
    {
        ArgumentNullException.ThrowIfNull(entries);
        ArgumentNullException.ThrowIfNull(peakSchedule);
        _entries = [.. entries];
        PeakSchedule = peakSchedule;
        foreach (var e in _entries)
        {
            if (e.InputPerMillion < 0 || e.CachedInputPerMillion < 0 || e.OutputPerMillion < 0 || e.PeakMultiplier <= 0)
            {
                throw new ArgumentException($"Invalid price entry for '{e.Model}' ({e.Snapshot}).", nameof(entries));
            }
        }
    }

    public DeepSeekPeakSchedule PeakSchedule { get; }

    public ImmutableArray<PriceEntry> Entries => _entries;

    public bool TryGet(ModelRef model, DateOnly on, [NotNullWhen(true)] out PriceEntry? entry)
    {
        entry = _entries
            .Where(e => string.Equals(e.Model.Id, model.Id, StringComparison.OrdinalIgnoreCase) && e.EffectiveFrom <= on)
            .OrderByDescending(e => e.EffectiveFrom)
            .FirstOrDefault();
        return entry is not null;
    }

    public PriceEntry Get(ModelRef model, DateOnly on) =>
        TryGet(model, on, out var e)
            ? e
            : throw new KeyNotFoundException($"No price for model '{model}' effective {on:yyyy-MM-dd}.");

    /// <summary>Whether <paramref name="entry"/> bills at its peak multiplier at <paramref name="at"/>.</summary>
    public bool IsPeakPriced(PriceEntry entry, DateTimeOffset at) =>
        entry.PeakMultiplier != 1m && entry.PeakWindow switch
        {
            PeakWindowKind.DeepSeek => PeakSchedule.IsPeak(at),
            _ => false,
        };

    /// <summary>Estimates the USD cost of one request at <paramref name="at"/>.</summary>
    public decimal EstimateCostUsd(ModelRef model, DateTimeOffset at, TokenUsage usage)
    {
        if (usage.CacheMissInputTokens < 0 || usage.CacheHitInputTokens < 0 || usage.OutputTokens < 0)
        {
            throw new ArgumentOutOfRangeException(nameof(usage), "Token counts must be non-negative.");
        }

        var entry = Get(model, DateOnly.FromDateTime(at.UtcDateTime));
        var multiplier = IsPeakPriced(entry, at) ? entry.PeakMultiplier : 1m;
        var cost = (usage.CacheMissInputTokens * entry.InputPerMillion
                    + usage.CacheHitInputTokens * entry.CachedInputPerMillion
                    + usage.OutputTokens * entry.OutputPerMillion) / PerMillion;
        return cost * multiplier;
    }

    public decimal EstimateCostUsd(
        ModelRef model, DateTimeOffset at, long cacheMissInputTokens, long cacheHitInputTokens, long outputTokens) =>
        EstimateCostUsd(model, at, new TokenUsage(cacheMissInputTokens, cacheHitInputTokens, outputTokens));

    /// <summary>December 2026 default prices.</summary>
    public static VersionedPricingCatalog CreateDefault(DeepSeekPeakSchedule? peakSchedule = null) =>
        new(DefaultEntries, peakSchedule ?? new DeepSeekPeakSchedule());

    public static ImmutableArray<PriceEntry> DefaultEntries { get; } =
    [
        new()
        {
            Model = KnownModels.DeepSeekFlash, Snapshot = "DeepSeek-V4.1-Flash-1214",
            EffectiveFrom = new DateOnly(2026, 12, 14),
            InputPerMillion = 0.15m, CachedInputPerMillion = 0.003m, OutputPerMillion = 0.60m,
            PeakMultiplier = 2m, PeakWindow = PeakWindowKind.DeepSeek,
        },
        new()
        {
            Model = KnownModels.MuseEmber, Snapshot = "Meta-Muse-Ember-1.1",
            EffectiveFrom = new DateOnly(2026, 12, 1),
            InputPerMillion = 0.07m, CachedInputPerMillion = 0.002m, OutputPerMillion = 0.35m,
        },
        new()
        {
            Model = KnownModels.FireworksEmber1, Snapshot = "Fireworks-Ember-1",
            EffectiveFrom = new DateOnly(2026, 12, 1),
            InputPerMillion = 3m, CachedInputPerMillion = 3m, OutputPerMillion = 15m,
        },
    ];
}
