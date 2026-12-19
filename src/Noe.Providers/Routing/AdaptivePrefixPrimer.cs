using System.Globalization;
using Noe.Providers.Profiles;

namespace Noe.Providers.Routing;

/// <summary>Identifies a frozen-prefix family on one provider endpoint.</summary>
public readonly record struct PrefixKey(string Endpoint, string PrefixHash)
{
    public override string ToString() => $"{Endpoint}:{PrefixHash}";
}

public sealed record PrimerOptions
{
    /// <summary>Minimum fan-out siblings sharing a prefix before priming is considered.</summary>
    public int MinSiblings { get; init; } = 3;

    /// <summary>Rolling window of primed fan-outs used to judge measured savings.</summary>
    public int WindowSize { get; init; } = 8;

    /// <summary>Rolling window of un-primed fan-outs used as the measured baseline hit ratio.</summary>
    public int BaselineWindowSize { get; init; } = 8;

    /// <summary>Primed samples required before priming may be disabled.</summary>
    public int MinSamplesBeforeDisable { get; init; } = 2;

    /// <summary>After this cool-down a disabled prefix gets a fresh trial.</summary>
    public TimeSpan CoolDown { get; init; } = TimeSpan.FromHours(6);

    /// <summary>Cache-hit input price ÷ cache-miss input price.</summary>
    public double CacheHitPriceRatio { get; init; } = 0.003 / 0.15;

    /// <summary>Output price ÷ cache-miss input price.</summary>
    public double OutputPriceRatio { get; init; } = 0.60 / 0.15;

    /// <summary>The warm-up request's output budget: it only needs to populate the prefix cache.</summary>
    public int WarmUpMaxTokens { get; init; } = 1;

    /// <summary>Derives price ratios from a catalog entry so savings follow the versioned pricing.</summary>
    public static PrimerOptions FromPrice(PriceEntry price, PrimerOptions? template = null)
    {
        ArgumentNullException.ThrowIfNull(price);
        if (price.InputPerMillion <= 0)
        {
            throw new ArgumentException("Input price must be positive to derive priming ratios.", nameof(price));
        }

        if (price.CachedInputPerMillion < 0 || price.OutputPerMillion < 0)
        {
            throw new ArgumentOutOfRangeException(nameof(price), "Cached input and output prices must be non-negative.");
        }

        var cacheHitRatio = (double)(price.CachedInputPerMillion / price.InputPerMillion);
        var outputRatio = (double)(price.OutputPerMillion / price.InputPerMillion);
        if (!double.IsFinite(cacheHitRatio) || cacheHitRatio < 0
            || !double.IsFinite(outputRatio) || outputRatio < 0)
        {
            throw new ArgumentOutOfRangeException(nameof(price), "Derived priming price ratios must be finite and non-negative.");
        }

        return (template ?? new PrimerOptions()) with
        {
            CacheHitPriceRatio = cacheHitRatio,
            OutputPriceRatio = outputRatio,
        };
    }
}

/// <summary>Measured cache usage from the provider responses of one fan-out.</summary>
public sealed record FanOutCacheObservation
{
    public required bool Primed { get; init; }

    /// <summary>Warm-up request <c>prompt_cache_miss_tokens</c> (0 when not primed).</summary>
    public long PrimerCacheMissTokens { get; init; }

    /// <summary>Warm-up request <c>prompt_cache_hit_tokens</c> (0 when not primed).</summary>
    public long PrimerCacheHitTokens { get; init; }

    public long PrimerOutputTokens { get; init; }

    /// <summary>Sum of siblings' <c>prompt_cache_hit_tokens</c>.</summary>
    public required long SiblingCacheHitTokens { get; init; }

    /// <summary>Sum of siblings' <c>prompt_cache_miss_tokens</c>.</summary>
    public required long SiblingCacheMissTokens { get; init; }
}

public sealed record PrimingDecision(
    bool Prime,
    string Reason,
    int WarmUpMaxTokens = 0,
    bool LaunchSiblingsAfterWarmUpCompletes = false)
{
    public static PrimingDecision No(string reason) => new(false, reason);
}

public sealed record PrefixPrimingStats(
    PrefixKey Key,
    bool Enabled,
    DateTimeOffset? DisabledUntil,
    int PrimedSamples,
    double NetSavingsMissTokenEquivalents,
    double? BaselineHitRatio);

/// <summary>
/// Adaptive DeepSeek prefix priming (Astra M15). DeepSeek caching is best-effort, so a fixed
/// "1 token + 1–2 s head start" assumption is never made: the primer records actual
/// <c>prompt_cache_hit_tokens</c>/<c>prompt_cache_miss_tokens</c> per fan-out and prefix, and disables
/// priming for a prefix family once the measured net savings over a rolling window are negative.
/// After <see cref="PrimerOptions.CoolDown"/> a disabled family gets a fresh trial.
/// Savings are expressed in cache-miss-input-token equivalents.
/// </summary>
public sealed class AdaptivePrefixPrimer
{
    private readonly Lock _gate = new();
    private readonly Dictionary<PrefixKey, State> _states = [];
    private readonly TimeProvider _time;

    public AdaptivePrefixPrimer(TimeProvider? timeProvider = null, PrimerOptions? options = null)
    {
        _time = timeProvider ?? TimeProvider.System;
        Options = options ?? new PrimerOptions();
        if (Options.MinSiblings < 2 || Options.WindowSize < 1 || Options.BaselineWindowSize < 1
            || Options.MinSamplesBeforeDisable < 1 || Options.MinSamplesBeforeDisable > Options.WindowSize
            || Options.CoolDown <= TimeSpan.Zero || Options.WarmUpMaxTokens < 1
            || !double.IsFinite(Options.CacheHitPriceRatio) || Options.CacheHitPriceRatio < 0
            || !double.IsFinite(Options.OutputPriceRatio) || Options.OutputPriceRatio < 0)
        {
            throw new ArgumentOutOfRangeException(nameof(options), "Invalid primer options.");
        }
    }

    public PrimerOptions Options { get; }

    public PrimingDecision Decide(ModelRef model, string endpoint, string? prefixHash, int siblingCount)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(endpoint);
        if (!model.IsDeepSeek)
        {
            return PrimingDecision.No($"no priming: '{model}' is not a DeepSeek model");
        }

        if (siblingCount < Options.MinSiblings)
        {
            return PrimingDecision.No($"no priming: fan_out has {siblingCount} sibling(s), fewer than {Options.MinSiblings}");
        }

        if (string.IsNullOrWhiteSpace(prefixHash))
        {
            return PrimingDecision.No("no priming: siblings do not share a frozen prefix hash");
        }

        var key = new PrefixKey(endpoint, prefixHash);
        var now = _time.GetUtcNow();
        lock (_gate)
        {
            var state = GetState(key);
            if (state.DisabledUntil is { } until)
            {
                if (now < until)
                {
                    return PrimingDecision.No(
                        $"no priming: disabled for {key} after measured net savings of {Fmt(state.LastDisableNet)} miss-token equivalents; re-trial at {until:u}");
                }

                state.DisabledUntil = null;
                state.Primed.Clear();
                state.Trials++;
                return Prime(key, $"cool-down elapsed; re-trialling priming (trial #{state.Trials + 1})");
            }

            var reason = state.Primed.Count == 0
                ? "no measurements yet; priming trial"
                : $"measured net savings {Fmt(state.Primed.Sum)} miss-token equivalents over {state.Primed.Count} fan-out(s)";
            return Prime(key, reason);
        }

        PrimingDecision Prime(PrefixKey k, string why) => new(
            true,
            $"prime: 1-shot warm-up (max_tokens={Options.WarmUpMaxTokens}) for {siblingCount} siblings sharing {k}; {why}",
            Options.WarmUpMaxTokens,
            LaunchSiblingsAfterWarmUpCompletes: true);
    }

    /// <summary>Records measured cache tokens for a completed fan-out and returns the net savings it was credited.</summary>
    public double Record(PrefixKey key, FanOutCacheObservation observation)
    {
        ArgumentNullException.ThrowIfNull(observation);
        ArgumentException.ThrowIfNullOrWhiteSpace(key.Endpoint);
        ArgumentException.ThrowIfNullOrWhiteSpace(key.PrefixHash);
        if (observation.SiblingCacheHitTokens < 0 || observation.SiblingCacheMissTokens < 0
            || observation.PrimerCacheHitTokens < 0 || observation.PrimerCacheMissTokens < 0 || observation.PrimerOutputTokens < 0)
        {
            throw new ArgumentOutOfRangeException(nameof(observation), "Token counts must be non-negative.");
        }

        var siblingPrompt = observation.SiblingCacheHitTokens + observation.SiblingCacheMissTokens;
        lock (_gate)
        {
            var state = GetState(key);
            if (!observation.Primed)
            {
                if (siblingPrompt > 0)
                {
                    state.Baseline.Push((double)observation.SiblingCacheHitTokens / siblingPrompt, Options.BaselineWindowSize);
                }

                return 0;
            }

            var baselineRatio = state.Baseline.Average;
            var extraHits = observation.SiblingCacheHitTokens - (baselineRatio * siblingPrompt);
            var gross = extraHits * (1 - Options.CacheHitPriceRatio);
            var primerCost = observation.PrimerCacheMissTokens
                             + (observation.PrimerCacheHitTokens * Options.CacheHitPriceRatio)
                             + (observation.PrimerOutputTokens * Options.OutputPriceRatio);
            var net = gross - primerCost;

            state.Primed.Push(net, Options.WindowSize);
            var windowNet = state.Primed.Sum;
            if (state.DisabledUntil is null && state.Primed.Count >= Options.MinSamplesBeforeDisable && windowNet < 0)
            {
                windowNet = state.Primed.RecomputeSum();
                if (windowNet < 0)
                {
                    state.DisabledUntil = _time.GetUtcNow() + Options.CoolDown;
                    state.LastDisableNet = windowNet;
                }
            }

            return net;
        }
    }

    public PrefixPrimingStats GetStats(PrefixKey key)
    {
        lock (_gate)
        {
            var state = GetState(key);
            var now = _time.GetUtcNow();
            var disabled = state.DisabledUntil is { } until && now < until;
            return new PrefixPrimingStats(
                key,
                Enabled: !disabled,
                DisabledUntil: disabled ? state.DisabledUntil : null,
                PrimedSamples: state.Primed.Count,
                NetSavingsMissTokenEquivalents: state.Primed.Sum,
                BaselineHitRatio: state.Baseline.Count == 0 ? null : state.Baseline.Average);
        }
    }

    private State GetState(PrefixKey key)
    {
        if (!_states.TryGetValue(key, out var state))
        {
            state = new State();
            _states[key] = state;
        }

        return state;
    }

    private static string Fmt(double value) => value.ToString("0.##", CultureInfo.InvariantCulture);

    private sealed class RollingWindow
    {
        private const int RecomputeInterval = 64;

        private readonly Queue<double> _values = new();
        private double _sum;
        private int _evictionsSinceRecompute;

        public int Count => _values.Count;

        public double Sum => _sum;

        public double Average => _values.Count == 0 ? 0d : _sum / _values.Count;

        public void Push(double value, int capacity)
        {
            _values.Enqueue(value);
            _sum += value;
            var evicted = false;
            while (_values.Count > capacity)
            {
                _sum -= _values.Dequeue();
                _evictionsSinceRecompute++;
                evicted = true;
            }

            if ((evicted && (_values.Count == 0 || _evictionsSinceRecompute >= RecomputeInterval))
                || !double.IsFinite(_sum))
            {
                RecomputeSum();
            }
        }

        public void Clear()
        {
            _values.Clear();
            _sum = 0d;
            _evictionsSinceRecompute = 0;
        }

        public double RecomputeSum()
        {
            var sum = 0d;
            foreach (var v in _values)
            {
                sum += v;
            }

            _sum = sum;
            _evictionsSinceRecompute = 0;
            return sum;
        }
    }

    private sealed class State
    {
        public RollingWindow Primed { get; } = new();

        public RollingWindow Baseline { get; } = new();

        public DateTimeOffset? DisabledUntil { get; set; }

        public double LastDisableNet { get; set; }

        public int Trials { get; set; }
    }
}
