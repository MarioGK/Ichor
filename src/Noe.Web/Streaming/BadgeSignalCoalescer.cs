using System.Text.Json;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Noe.Web.Sse;

namespace Noe.Web.Streaming;

/// <summary>One coalesced <c>$_swarm</c> update covering every thread that changed during the window.</summary>
public sealed record BadgeSignalFlush(IReadOnlyDictionary<string, SwarmBadge> Swarm, int UpdateCount)
{
    /// <summary><c>{"_swarm":{"t42":{"done":14,"running":6,"failed":0,"tok":183402,"usd":0.041}}}</c> (UTF-8).</summary>
    public byte[] ToSignalsJson() => FormatSignals(Swarm);

    /// <summary>The complete <c>datastar-patch-signals</c> frame (shareable across viewers).</summary>
    public byte[] FormatFrame(long? eventId = null) =>
        DatastarSseFormatter.FormatPatchSignals(ToSignalsJson(), onlyIfMissing: false, eventId);

    public SwarmStatusPayload ToPayload() => new(Swarm);

    /// <summary>Writes the compact <c>$_swarm</c> signal object for <paramref name="swarm"/>.</summary>
    public static byte[] FormatSignals(IReadOnlyDictionary<string, SwarmBadge> swarm)
    {
        ArgumentNullException.ThrowIfNull(swarm);
        return NoeStreamDom.WriteSignals(json =>
        {
            json.WritePropertyName("_swarm");
            json.WriteStartObject();
            foreach (var (threadId, badge) in swarm.OrderBy(static p => p.Key, StringComparer.Ordinal))
            {
                json.WritePropertyName(threadId);
                WriteBadge(json, badge);
            }

            json.WriteEndObject();
        });
    }

    internal static void WriteBadge(Utf8JsonWriter json, SwarmBadge badge)
    {
        json.WriteStartObject();
        json.WriteNumber("done", badge.Done);
        json.WriteNumber("running", badge.Running);
        json.WriteNumber("failed", badge.Failed);
        json.WriteNumber("tok", badge.Tok);
        // Dividing by 1.000…m strips trailing zeros (0.20 → 0.2): badges stay compact on the wire.
        json.WriteNumber("usd", decimal.Round(badge.Usd, 6) / 1.0000000000000000000000000000m);
        json.WriteEndObject();
    }
}

/// <summary>
/// Producer-side badge coalescer (plan §18.6): background subagents (18–98 of them) report status, token and cost
/// changes many times per second; this keeps only the latest <see cref="SwarmBadge"/> per thread and emits ONE
/// <c>datastar-patch-signals {"_swarm":{…}}</c> update per 250–1000 ms window (default 500 ms) for all changed threads.
/// Badges bind with <c>data-text</c>, so nothing is re-rendered. Thread-safe; sink calls are serialized.
/// </summary>
public sealed class BadgeSignalCoalescer : IAsyncDisposable
{
    public static readonly TimeSpan MinWindow = TimeSpan.FromMilliseconds(250);
    public static readonly TimeSpan MaxWindow = TimeSpan.FromMilliseconds(1000);
    public static readonly TimeSpan DefaultWindow = TimeSpan.FromMilliseconds(500);

    /// <summary>Distinct threads buffered per window; the oldest update is dropped beyond it (the next window catches up).</summary>
    public const int MaxPendingThreads = 1024;

    private readonly Func<BadgeSignalFlush, CancellationToken, ValueTask> _sink;
    private readonly TimeProvider _time;
    private readonly ILogger _logger;
    private readonly Lock _gate = new();
    private readonly SemaphoreSlim _sinkGate = new(1, 1);
    private readonly ITimer _timer;
    private Dictionary<string, SwarmBadge> _pending = new(StringComparer.Ordinal);
    private int _updates;
    private bool _timerArmed;
    private int _disposed;

    public BadgeSignalCoalescer(
        Func<BadgeSignalFlush, CancellationToken, ValueTask> sink,
        TimeSpan? window = null,
        TimeProvider? timeProvider = null,
        ILogger? logger = null)
    {
        ArgumentNullException.ThrowIfNull(sink);
        TimeSpan w = window ?? DefaultWindow;
        if (w < MinWindow || w > MaxWindow)
            throw new ArgumentOutOfRangeException(nameof(window), w, "The badge coalescing window must be 250–1000 ms.");

        _sink = sink;
        Window = w;
        _time = timeProvider ?? TimeProvider.System;
        _logger = logger ?? NullLogger.Instance;
        _timer = _time.CreateTimer(static state => ((BadgeSignalCoalescer)state!).OnTimer(), this, Timeout.InfiniteTimeSpan, Timeout.InfiniteTimeSpan);
    }

    public TimeSpan Window { get; }

    public int PendingCount
    {
        get
        {
            lock (_gate)
                return _pending.Count;
        }
    }

    /// <summary>Records the latest counters of <paramref name="threadId"/>'s swarm (last write wins within a window).</summary>
    public void Update(string threadId, SwarmBadge badge)
    {
        ArgumentException.ThrowIfNullOrEmpty(threadId);
        ArgumentNullException.ThrowIfNull(badge);
        ObjectDisposedException.ThrowIf(Volatile.Read(ref _disposed) != 0, this);

        lock (_gate)
        {
            if (_pending.Count >= MaxPendingThreads && !_pending.ContainsKey(threadId))
                return;

            _pending[threadId] = badge;
            _updates++;
            if (!_timerArmed)
            {
                _timerArmed = true;
                _timer.Change(Window, Timeout.InfiniteTimeSpan);
            }
        }
    }

    /// <summary>Emits the pending badges now (one frame), if any.</summary>
    public async ValueTask FlushAsync(CancellationToken ct = default)
    {
        await _sinkGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            BadgeSignalFlush? flush = null;
            lock (_gate)
            {
                _timerArmed = false;
                if (_pending.Count > 0)
                {
                    flush = new BadgeSignalFlush(_pending, _updates);
                    _pending = new Dictionary<string, SwarmBadge>(StringComparer.Ordinal);
                    _updates = 0;
                }
            }

            if (flush is not null)
                await _sink(flush, ct).ConfigureAwait(false);
        }
        finally
        {
            _sinkGate.Release();
        }
    }

    public async ValueTask DisposeAsync()
    {
        if (Interlocked.Exchange(ref _disposed, 1) != 0)
            return;

        await _timer.DisposeAsync().ConfigureAwait(false);
        try
        {
            await FlushAsync(CancellationToken.None).ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is not OutOfMemoryException)
        {
            _logger.LogWarning(ex, "Badge coalescer: final flush failed.");
        }
    }

    private void OnTimer()
    {
        if (Volatile.Read(ref _disposed) == 0)
            _ = FlushFromTimerAsync();
    }

    private async Task FlushFromTimerAsync()
    {
        try
        {
            await FlushAsync(CancellationToken.None).ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is not OutOfMemoryException)
        {
            _logger.LogWarning(ex, "Badge coalescer: window flush failed.");
        }
    }
}
