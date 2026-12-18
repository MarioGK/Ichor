using System.Text;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Sse;

namespace Noe.Web.Streaming;

public enum TailFlushReason
{
    /// <summary>The coalescing window (30–60 ms) expired.</summary>
    Window,

    /// <summary>The block closed (<c>block.final</c>): its tail must land before the immutable block replaces it.</summary>
    BlockFinal,

    TurnCompleted,
    TurnFailed,

    /// <summary>The buffered text reached <see cref="TailDeltaCoalescer.MaxBufferedChars"/>.</summary>
    Overflow,

    /// <summary>An explicit flush (shutdown, tests).</summary>
    Explicit,
}

/// <summary>
/// One coalesced tail append: N <c>token.delta</c>s for the same <c>(thread, block)</c> merged into a single
/// <c>datastar-patch-elements</c> <c>append</c> of <c>&lt;span&gt;escaped text&lt;/span&gt;</c> (plan §18.6).
/// </summary>
public sealed record TailDeltaFlush(string ThreadId, string? BlockId, string Text, int DeltaCount, TailFlushReason Reason)
{
    /// <summary>Optional immutable workspace scope carried with the buffered delta so routing never depends on a volatile lookup table.</summary>
    public WorkspaceId? WorkspaceId { get; init; }

    /// <summary>Optional immutable project scope carried with the buffered delta.</summary>
    public ProjectId? ProjectId { get; init; }

    /// <summary><c>blk-{thread}-{block}</c>, or the shared <c>blk-{thread}-tail</c> when the block is unknown.</summary>
    public string TargetDomId => BlockId is null ? NoeStreamDom.TailDomId(ThreadId) : NoeStreamDom.BlockDomId(ThreadId, BlockId);

    public string Selector => NoeStreamDom.IdSelector(TargetDomId);

    /// <summary>The HTML-escaped <c>&lt;span&gt;</c> payload (UTF-8). Model text never becomes markup.</summary>
    public byte[] RenderHtml() => NoeStreamDom.EncodeDeltaSpan(Text);

    public PatchElements ToPatchElements() => new(RenderHtml(), Selector, PatchMode.Append);

    /// <summary>The complete SSE frame (shareable across viewers).</summary>
    public byte[] FormatFrame(long? eventId = null) =>
        DatastarSseFormatter.FormatPatchElements(RenderHtml(), Selector, PatchMode.Append, useViewTransition: false, eventId);

    /// <summary>The payload a producer appends to <c>stream_events</c> for this flush.</summary>
    public TokenDeltaPayload ToPayload() => new(ThreadId, BlockId, Text, DeltaCount);
}

/// <summary>
/// Producer-side hot-token coalescer (plan §18.6): buffers <c>token.delta</c> text per <c>(thread, block)</c> for a
/// 30–60 ms window (default 40 ms) and hands each window to the sink as ONE <see cref="TailDeltaFlush"/>, so a model
/// emitting 200 tokens/s costs ~25 stream entries/s and ~25 SSE frames per viewer instead of 200. Buffers flush at
/// once on <c>block.final</c>, <c>turn.completed</c> and <c>turn.failed</c>, so the tail always lands before the
/// immutable block that replaces it.
/// </summary>
/// <remarks>
/// Coalescing happens once, upstream of <c>stream_events</c>: SSE connections stay pull-based with no per-connection
/// queue, and every coalesced entry is rendered at most once for all viewers (<see cref="SharedSseFrameCache"/>).
/// Sink calls are serialized and ordered. Thread-safe.
/// </remarks>
public sealed class TailDeltaCoalescer : IAsyncDisposable
{
    public static readonly TimeSpan MinWindow = TimeSpan.FromMilliseconds(30);
    public static readonly TimeSpan MaxWindow = TimeSpan.FromMilliseconds(60);
    public static readonly TimeSpan DefaultWindow = TimeSpan.FromMilliseconds(40);

    /// <summary>A buffer this large flushes immediately (bounds memory for a runaway producer).</summary>
    public const int MaxBufferedChars = 16 * 1024;

    /// <summary>Upper bound on concurrently buffered <c>(thread, block)</c> keys; beyond it every key flushes.</summary>
    public const int MaxPendingKeys = 4096;

    private readonly Func<TailDeltaFlush, CancellationToken, ValueTask> _sink;
    private readonly TimeProvider _time;
    private readonly ILogger _logger;
    private readonly int _maxBufferedChars;
    private readonly int _maxPendingKeys;
    private readonly Lock _gate = new();
    private readonly SemaphoreSlim _sinkGate = new(1, 1);
    private readonly Dictionary<(string Thread, string? Block), Pending> _pending = [];
    private readonly ITimer _timer;
    private long _nextOrder;
    private bool _timerArmed;
    private int _timerFlushRunning;
    private int _disposed;

    public TailDeltaCoalescer(
        Func<TailDeltaFlush, CancellationToken, ValueTask> sink,
        TimeSpan? window = null,
        TimeProvider? timeProvider = null,
        ILogger? logger = null)
        : this(sink, window, MaxBufferedChars, MaxPendingKeys, timeProvider, logger)
    {
    }

    public TailDeltaCoalescer(
        Func<TailDeltaFlush, CancellationToken, ValueTask> sink,
        TimeSpan? window,
        int maxBufferedChars,
        int maxPendingKeys,
        TimeProvider? timeProvider = null,
        ILogger? logger = null)
    {
        ArgumentNullException.ThrowIfNull(sink);
        ArgumentOutOfRangeException.ThrowIfLessThan(maxBufferedChars, 1);
        ArgumentOutOfRangeException.ThrowIfLessThan(maxPendingKeys, 1);
        TimeSpan w = window ?? DefaultWindow;
        if (w < MinWindow || w > MaxWindow)
            throw new ArgumentOutOfRangeException(nameof(window), w, "The tail coalescing window must be 30–60 ms.");

        _sink = sink;
        Window = w;
        _maxBufferedChars = maxBufferedChars;
        _maxPendingKeys = maxPendingKeys;
        _time = timeProvider ?? TimeProvider.System;
        _logger = logger ?? NullLogger.Instance;
        _timer = _time.CreateTimer(static state => ((TailDeltaCoalescer)state!).OnTimer(), this, Timeout.InfiniteTimeSpan, Timeout.InfiniteTimeSpan);
    }

    public TimeSpan Window { get; }

    public int ConfiguredMaxBufferedChars => _maxBufferedChars;

    public int ConfiguredMaxPendingKeys => _maxPendingKeys;

    /// <summary>Buffered <c>(thread, block)</c> keys awaiting a flush.</summary>
    public int PendingCount
    {
        get
        {
            lock (_gate)
                return _pending.Count;
        }
    }

    /// <summary>Total buffered characters across all pending keys.</summary>
    public int PendingChars
    {
        get
        {
            lock (_gate)
            {
                int total = 0;
                foreach (Pending p in _pending.Values)
                    total += p.Text.Length;
                return total;
            }
        }
    }

    /// <summary>Buffers one delta. The window starts with the first delta of a key and is never extended.</summary>
    public void Add(string threadId, string? blockId, string text) =>
        Add(threadId, blockId, text, workspaceId: null, projectId: null);

    /// <summary>Buffers one delta carrying immutable scope metadata, applying backpressure when hard limits are reached.</summary>
    public void Add(string threadId, string? blockId, string text, WorkspaceId? workspaceId, ProjectId? projectId)
    {
        ArgumentException.ThrowIfNullOrEmpty(threadId);
        ArgumentNullException.ThrowIfNull(text);
        ObjectDisposedException.ThrowIf(Volatile.Read(ref _disposed) != 0, this);
        if (text.Length == 0)
            return;

        string? normalizedBlock = string.IsNullOrEmpty(blockId) ? null : blockId;
        var key = (threadId, normalizedBlock);

        int offset = 0;
        while (offset < text.Length)
        {
            int chunkLen = Math.Min(_maxBufferedChars, text.Length - offset);
            string chunk = offset == 0 && chunkLen == text.Length ? text : text.Substring(offset, chunkLen);

            if (!TryBufferOrPrepareOverflow(key, chunk, workspaceId, projectId, out bool mustFlushSynchronously, out bool flushAllKeys))
            {
                if (flushAllKeys)
                    FlushWhereAsync(static _ => true, TailFlushReason.Overflow, CancellationToken.None).AsTask().GetAwaiter().GetResult();
                else
                    FlushWhereAsync(k => k.Equals(key), TailFlushReason.Overflow, CancellationToken.None).AsTask().GetAwaiter().GetResult();

                // Retry buffering the same chunk now that space has been freed.
                continue;
            }

            offset += chunkLen;
            if (mustFlushSynchronously)
            {
                FlushWhereAsync(k => k.Equals(key), TailFlushReason.Overflow, CancellationToken.None).AsTask().GetAwaiter().GetResult();
            }
        }
    }

    /// <summary>Async backpressure-aware append: awaits a flush before exceeding hard buffer or key limits.</summary>
    public async ValueTask AddAsync(
        string threadId,
        string? blockId,
        string text,
        WorkspaceId? workspaceId = null,
        ProjectId? projectId = null,
        CancellationToken ct = default)
    {
        ArgumentException.ThrowIfNullOrEmpty(threadId);
        ArgumentNullException.ThrowIfNull(text);
        ObjectDisposedException.ThrowIf(Volatile.Read(ref _disposed) != 0, this);
        if (text.Length == 0)
            return;

        string? normalizedBlock = string.IsNullOrEmpty(blockId) ? null : blockId;
        var key = (threadId, normalizedBlock);

        int offset = 0;
        while (offset < text.Length)
        {
            ct.ThrowIfCancellationRequested();
            int chunkLen = Math.Min(_maxBufferedChars, text.Length - offset);
            string chunk = offset == 0 && chunkLen == text.Length ? text : text.Substring(offset, chunkLen);

            if (!TryBufferOrPrepareOverflow(key, chunk, workspaceId, projectId, out bool mustFlushSynchronously, out bool flushAllKeys))
            {
                if (flushAllKeys)
                    await FlushWhereAsync(static _ => true, TailFlushReason.Overflow, ct).ConfigureAwait(false);
                else
                    await FlushWhereAsync(k => k.Equals(key), TailFlushReason.Overflow, ct).ConfigureAwait(false);

                continue;
            }

            offset += chunkLen;
            if (mustFlushSynchronously)
            {
                await FlushWhereAsync(k => k.Equals(key), TailFlushReason.Overflow, ct).ConfigureAwait(false);
            }
        }
    }

    /// <summary>
    /// Routes a lifecycle event: <c>block.final</c> flushes that block (and the shared tail), <c>turn.completed</c> /
    /// <c>turn.failed</c> flush every buffer of the thread. Other kinds are ignored.
    /// </summary>
    public ValueTask OnStreamEventAsync(string kind, string threadId, string? blockId, CancellationToken ct = default) => kind switch
    {
        NoeStreamKinds.BlockFinal => FlushAsync(threadId, blockId, TailFlushReason.BlockFinal, ct),
        NoeStreamKinds.TurnCompleted => FlushThreadAsync(threadId, TailFlushReason.TurnCompleted, ct),
        NoeStreamKinds.TurnFailed => FlushThreadAsync(threadId, TailFlushReason.TurnFailed, ct),
        _ => ValueTask.CompletedTask,
    };

    /// <summary>Flushes one block now (plus the thread's shared tail, which precedes it in the DOM).</summary>
    public ValueTask FlushAsync(string threadId, string? blockId, TailFlushReason reason = TailFlushReason.BlockFinal, CancellationToken ct = default)
    {
        ArgumentException.ThrowIfNullOrEmpty(threadId);
        string? block = string.IsNullOrEmpty(blockId) ? null : blockId;
        return FlushWhereAsync(k => k.Thread == threadId && (k.Block == block || k.Block is null), reason, ct);
    }

    /// <summary>Flushes every buffer of a thread now.</summary>
    public ValueTask FlushThreadAsync(string threadId, TailFlushReason reason, CancellationToken ct = default)
    {
        ArgumentException.ThrowIfNullOrEmpty(threadId);
        return FlushWhereAsync(k => k.Thread == threadId, reason, ct);
    }

    /// <summary>Flushes the buffers whose window has expired (the timer calls this).</summary>
    public async ValueTask FlushDueAsync(CancellationToken ct = default)
    {
        await _sinkGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            List<DrainedItem> due = [];
            lock (_gate)
            {
                _timerArmed = false;
                DateTimeOffset now = _time.GetUtcNow();
                DateTimeOffset? next = null;
                foreach (var (key, pending) in _pending)
                {
                    if (pending.DueAt <= now)
                    {
                        TailFlushReason reason = pending.DueAt == DateTimeOffset.MinValue ? TailFlushReason.Overflow : TailFlushReason.Window;
                        due.Add(new DrainedItem(
                            new TailDeltaFlush(key.Thread, key.Block, pending.Text.ToString(), pending.Count, reason)
                            {
                                WorkspaceId = pending.WorkspaceId,
                                ProjectId = pending.ProjectId,
                            },
                            pending.Order,
                            pending.DueAt));
                    }
                    else if (next is null || pending.DueAt < next)
                    {
                        next = pending.DueAt;
                    }
                }

                due.Sort(static (a, b) => a.Order.CompareTo(b.Order));

                foreach (DrainedItem item in due)
                    _pending.Remove((item.Flush.ThreadId, item.Flush.BlockId));

                if (next is { } at && Volatile.Read(ref _disposed) == 0)
                    ArmUnsafe(at - now);
            }

            await DeliverAsync(due, ct).ConfigureAwait(false);
        }
        finally
        {
            _sinkGate.Release();
        }
    }

    /// <summary>Flushes everything now.</summary>
    public ValueTask FlushAllAsync(CancellationToken ct = default) => FlushWhereAsync(static _ => true, TailFlushReason.Explicit, ct);

    public async ValueTask DisposeAsync()
    {
        if (Interlocked.Exchange(ref _disposed, 1) != 0)
            return;

        await _timer.DisposeAsync().ConfigureAwait(false);
        try
        {
            await FlushAllAsync(CancellationToken.None).ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is not OutOfMemoryException)
        {
            _logger.LogWarning(ex, "Tail coalescer: final flush failed.");
        }
    }

    private bool TryBufferOrPrepareOverflow(
        (string Thread, string? Block) key,
        string chunk,
        WorkspaceId? workspaceId,
        ProjectId? projectId,
        out bool flushKeyAfterAppend,
        out bool flushAllKeysBeforeInsert)
    {
        flushKeyAfterAppend = false;
        flushAllKeysBeforeInsert = false;

        lock (_gate)
        {
            if (!_pending.TryGetValue(key, out Pending? pending))
            {
                if (_pending.Count >= _maxPendingKeys)
                {
                    // Hard key limit reached: force callers to drain before admitting a new key.
                    foreach (Pending existing in _pending.Values)
                        existing.DueAt = DateTimeOffset.MinValue;
                    flushAllKeysBeforeInsert = true;
                    return false;
                }

                pending = new Pending(_time.GetUtcNow() + Window, ++_nextOrder, workspaceId, projectId);
                _pending.Add(key, pending);
            }
            else
            {
                if (pending.WorkspaceId is null && workspaceId is not null)
                    pending.WorkspaceId = workspaceId;
                if (pending.ProjectId is null && projectId is not null)
                    pending.ProjectId = projectId;

                if (pending.Text.Length + chunk.Length > _maxBufferedChars)
                {
                    // Hard per-key char limit would be exceeded: flush existing buffered text first.
                    pending.DueAt = DateTimeOffset.MinValue;
                    return false;
                }
            }

            pending.Text.Append(chunk);
            pending.Count++;
            if (pending.Text.Length >= _maxBufferedChars)
            {
                pending.DueAt = DateTimeOffset.MinValue;
                flushKeyAfterAppend = true;
                ArmUnsafe(TimeSpan.Zero);
            }
            else
            {
                ArmUnsafe(Window);
            }

            return true;
        }
    }

    private async ValueTask FlushWhereAsync(Func<(string Thread, string? Block), bool> match, TailFlushReason reason, CancellationToken ct)
    {
        await _sinkGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            List<DrainedItem> flushes = [];
            lock (_gate)
            {
                foreach (var (key, pending) in _pending)
                {
                    if (match(key))
                    {
                        flushes.Add(new DrainedItem(
                            new TailDeltaFlush(key.Thread, key.Block, pending.Text.ToString(), pending.Count, reason)
                            {
                                WorkspaceId = pending.WorkspaceId,
                                ProjectId = pending.ProjectId,
                            },
                            pending.Order,
                            pending.DueAt));
                    }
                }

                foreach (DrainedItem item in flushes)
                    _pending.Remove((item.Flush.ThreadId, item.Flush.BlockId));
            }

            // The shared tail (block null) precedes a numbered block in the DOM; preserve insertion order within each tier.
            flushes.Sort(static (a, b) =>
            {
                int tier = (a.Flush.BlockId is null ? 0 : 1).CompareTo(b.Flush.BlockId is null ? 0 : 1);
                return tier != 0 ? tier : a.Order.CompareTo(b.Order);
            });
            await DeliverAsync(flushes, ct).ConfigureAwait(false);
        }
        finally
        {
            _sinkGate.Release();
        }
    }

    private async ValueTask DeliverAsync(List<DrainedItem> flushes, CancellationToken ct)
    {
        for (int i = 0; i < flushes.Count; i++)
        {
            try
            {
                await _sink(flushes[i].Flush, ct).ConfigureAwait(false);
            }
            catch
            {
                RequeueUndelivered(flushes, i);
                throw;
            }
        }
    }

    private void RequeueUndelivered(List<DrainedItem> flushes, int failedIndex)
    {
        lock (_gate)
        {
            DateTimeOffset retryAt = _time.GetUtcNow() + Window;
            for (int j = failedIndex; j < flushes.Count; j++)
            {
                DrainedItem item = flushes[j];
                TailDeltaFlush flush = item.Flush;
                var key = (flush.ThreadId, flush.BlockId);
                if (_pending.TryGetValue(key, out Pending? newer))
                {
                    // Prepend undelivered text ahead of newly arrived deltas for the same key.
                    newer.Text.Insert(0, flush.Text);
                    newer.Count += flush.DeltaCount;
                    newer.Order = Math.Min(newer.Order, item.Order);
                    newer.WorkspaceId ??= flush.WorkspaceId;
                    newer.ProjectId ??= flush.ProjectId;
                    if (retryAt < newer.DueAt)
                        newer.DueAt = retryAt;
                }
                else
                {
                    var restored = new Pending(retryAt, item.Order, flush.WorkspaceId, flush.ProjectId)
                    {
                        Count = flush.DeltaCount,
                    };
                    restored.Text.Append(flush.Text);
                    _pending.Add(key, restored);
                }
            }

            if (_pending.Count > 0 && Volatile.Read(ref _disposed) == 0)
                ArmUnsafe(Window);
        }
    }

    private void ArmUnsafe(TimeSpan dueIn)
    {
        if (_timerArmed && dueIn > TimeSpan.Zero)
            return;

        _timerArmed = true;
        _timer.Change(dueIn < TimeSpan.Zero ? TimeSpan.Zero : dueIn, Timeout.InfiniteTimeSpan);
    }

    private void OnTimer()
    {
        if (Volatile.Read(ref _disposed) != 0)
            return;

        if (Interlocked.CompareExchange(ref _timerFlushRunning, 1, 0) != 0)
            return;

        _ = FlushFromTimerAsync();
    }

    private async Task FlushFromTimerAsync()
    {
        try
        {
            await FlushDueAsync(CancellationToken.None).ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is not OutOfMemoryException)
        {
            _logger.LogWarning(ex, "Tail coalescer: window flush failed.");
        }
        finally
        {
            Interlocked.Exchange(ref _timerFlushRunning, 0);
            bool rearm = false;
            TimeSpan delay = Window;
            lock (_gate)
            {
                if (_pending.Count > 0 && !_timerArmed && Volatile.Read(ref _disposed) == 0)
                {
                    DateTimeOffset now = _time.GetUtcNow();
                    DateTimeOffset earliest = DateTimeOffset.MaxValue;
                    foreach (Pending p in _pending.Values)
                    {
                        if (p.DueAt < earliest)
                            earliest = p.DueAt;
                    }

                    delay = earliest <= now ? TimeSpan.Zero : earliest - now;
                    rearm = true;
                }
            }

            if (rearm)
            {
                lock (_gate)
                {
                    if (!_timerArmed && Volatile.Read(ref _disposed) == 0)
                        ArmUnsafe(delay);
                }
            }
        }
    }

    private readonly record struct DrainedItem(TailDeltaFlush Flush, long Order, DateTimeOffset DueAt);

    private sealed class Pending(DateTimeOffset dueAt, long order, WorkspaceId? workspaceId, ProjectId? projectId)
    {
        public StringBuilder Text { get; } = new();
        public int Count { get; set; }
        public DateTimeOffset DueAt { get; set; } = dueAt;
        public long Order { get; set; } = order;
        public WorkspaceId? WorkspaceId { get; set; } = workspaceId;
        public ProjectId? ProjectId { get; set; } = projectId;
    }
}
