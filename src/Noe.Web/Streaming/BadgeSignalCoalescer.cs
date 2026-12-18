using System.Text.Json;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Noe.Primitives;
using Noe.Web.Sse;

namespace Noe.Web.Streaming;

/// <summary>One coalesced <c>$_swarm</c> update covering every thread that changed during the window.</summary>
public sealed record BadgeSignalFlush(IReadOnlyDictionary<string, SwarmBadge> Swarm, int UpdateCount)
{
    /// <summary>Optional immutable workspace scope per thread id carried with the flush.</summary>
    public IReadOnlyDictionary<string, WorkspaceId>? Workspaces { get; init; }

    /// <summary>Optional immutable project scope per thread id carried with the flush.</summary>
    public IReadOnlyDictionary<string, ProjectId?>? Projects { get; init; }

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

    /// <summary>Maximum distinct scoped threads, including unacknowledged deliveries.</summary>
    public const int MaxPendingThreads = 1024;

    private readonly Func<BadgeSignalFlush, CancellationToken, ValueTask> _sink;
    private readonly TimeProvider _time;
    private readonly ILogger _logger;
    private readonly Lock _gate = new();
    private readonly CoalescerSinkGate _sinkGate = new();
    private readonly ITimer _timer;
    private readonly Dictionary<BadgeKey, PendingBadge> _pending = [];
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
    public void Update(string threadId, SwarmBadge badge) =>
        Update(threadId, badge, workspaceId: null, projectId: null);

    /// <summary>Records the latest counters of <paramref name="threadId"/>'s swarm carrying immutable scope metadata.</summary>
    public void Update(string threadId, SwarmBadge badge, WorkspaceId? workspaceId, ProjectId? projectId = null) =>
        UpdateAsync(threadId, badge, workspaceId, projectId).AsTask().GetAwaiter().GetResult();

    /// <summary>Waits for delivery capacity before accepting another distinct scoped thread.</summary>
    public async ValueTask UpdateAsync(
        string threadId,
        SwarmBadge badge,
        WorkspaceId? workspaceId = null,
        ProjectId? projectId = null,
        CancellationToken ct = default)
    {
        ArgumentException.ThrowIfNullOrEmpty(threadId);
        ArgumentNullException.ThrowIfNull(badge);
        var key = new BadgeKey(workspaceId, projectId, threadId);
        while (true)
        {
            ct.ThrowIfCancellationRequested();
            lock (_gate)
            {
                ObjectDisposedException.ThrowIf(_disposed != 0, this);
                if (_pending.TryGetValue(key, out var previous) || _pending.Count < MaxPendingThreads)
                {
                    _pending[key] = new PendingBadge(badge, previous.Count + 1);
                    ArmUnsafe();
                    return;
                }
            }

            await FlushAsync(ct).ConfigureAwait(false);
        }
    }

    /// <summary>Each workspace/project is an independent delivery and acknowledgement.</summary>
    public ValueTask FlushAsync(CancellationToken ct = default) => _sinkGate.RunAsync(FlushCoreAsync, ct);

    private async Task FlushCoreAsync(CancellationToken ct)
    {
        KeyValuePair<BadgeKey, PendingBadge>[] batch;
        lock (_gate)
        {
            batch = _pending.ToArray();
            _timerArmed = false;
        }

        try
        {
            foreach (var group in batch.GroupBy(static e => (e.Key.Workspace, e.Key.Project)))
            {
                ct.ThrowIfCancellationRequested();
                var swarm = group.ToDictionary(static e => e.Key.Thread, static e => e.Value.Badge, StringComparer.Ordinal);
                var flush = new BadgeSignalFlush(swarm, group.Sum(static e => e.Value.Count))
                {
                    Workspaces = group.Key.Workspace is { } ws
                        ? swarm.Keys.ToDictionary(static t => t, _ => ws, StringComparer.Ordinal) : null,
                    Projects = group.Key.Project is not null
                        ? swarm.Keys.ToDictionary(static t => t, _ => group.Key.Project, StringComparer.Ordinal) : null,
                };

                await _sink(flush, ct).ConfigureAwait(false);
                lock (_gate)
                {
                    foreach (var (key, sent) in group)
                    {
                        // Newer counters can replace the same key in place while delivery is pending.
                        var current = _pending[key];
                        if (current.Count == sent.Count)
                            _pending.Remove(key);
                        else
                            _pending[key] = current with { Count = current.Count - sent.Count };
                    }
                }
            }
        }
        finally
        {
            lock (_gate)
            {
                if (_pending.Count > 0)
                    ArmUnsafe();
            }
        }
    }

    public async ValueTask DisposeAsync()
    {
        if (Interlocked.Exchange(ref _disposed, 1) != 0)
            return;

        _timer.Dispose();
        try
        {
            await _sinkGate.DrainAsync(FlushAsync).ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is not OutOfMemoryException)
        {
            _logger.LogWarning(ex, "Badge coalescer: final flush failed.");
        }
    }

    private void ArmUnsafe()
    {
        if (!_timerArmed && _disposed == 0)
        {
            _timerArmed = true;
            _timer.Change(Window, Timeout.InfiniteTimeSpan);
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

    private readonly record struct BadgeKey(WorkspaceId? Workspace, ProjectId? Project, string Thread);
    private readonly record struct PendingBadge(SwarmBadge Badge, int Count);
}
