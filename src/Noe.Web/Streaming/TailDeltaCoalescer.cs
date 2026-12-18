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
    private readonly Lock _gate = new();
    private readonly SemaphoreSlim _sinkGate = new(1, 1);
    private readonly Dictionary<(string Thread, string? Block), Pending> _pending = [];
    private readonly ITimer _timer;
    private bool _timerArmed;
    private int _disposed;

    public TailDeltaCoalescer(
        Func<TailDeltaFlush, CancellationToken, ValueTask> sink,
        TimeSpan? window = null,
        TimeProvider? timeProvider = null,
        ILogger? logger = null)
    {
        ArgumentNullException.ThrowIfNull(sink);
        TimeSpan w = window ?? DefaultWindow;
        if (w < MinWindow || w > MaxWindow)
            throw new ArgumentOutOfRangeException(nameof(window), w, "The tail coalescing window must be 30–60 ms.");

        _sink = sink;
        Window = w;
        _time = timeProvider ?? TimeProvider.System;
        _logger = logger ?? NullLogger.Instance;
        _timer = _time.CreateTimer(static state => ((TailDeltaCoalescer)state!).OnTimer(), this, Timeout.InfiniteTimeSpan, Timeout.InfiniteTimeSpan);
    }

    public TimeSpan Window { get; }

    /// <summary>Buffered <c>(thread, block)</c> keys awaiting a flush.</summary>
    public int PendingCount
    {
        get
        {
            lock (_gate)
                return _pending.Count;
        }
    }

    /// <summary>Buffers one delta. The window starts with the first delta of a key and is never extended.</summary>
    public void Add(string threadId, string? blockId, string text)
    {
        ArgumentException.ThrowIfNullOrEmpty(threadId);
        ArgumentNullException.ThrowIfNull(text);
        ObjectDisposedException.ThrowIf(Volatile.Read(ref _disposed) != 0, this);
        if (text.Length == 0)
            return;

        bool flushNow;
        lock (_gate)
        {
            var key = (threadId, string.IsNullOrEmpty(blockId) ? null : blockId);
            if (!_pending.TryGetValue(key, out Pending? pending))
            {
                pending = new Pending(_time.GetUtcNow() + Window);
                _pending.Add(key, pending);
            }

            pending.Text.Append(text);
            pending.Count++;
            flushNow = pending.Text.Length >= MaxBufferedChars || _pending.Count > MaxPendingKeys;
            if (flushNow)
                pending.DueAt = DateTimeOffset.MinValue;

            ArmUnsafe(flushNow ? TimeSpan.Zero : Window);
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
            List<TailDeltaFlush> due = [];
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
                        due.Add(new TailDeltaFlush(key.Thread, key.Block, pending.Text.ToString(), pending.Count, reason));
                    }
                    else if (next is null || pending.DueAt < next)
                    {
                        next = pending.DueAt;
                    }
                }

                foreach (TailDeltaFlush flush in due)
                    _pending.Remove((flush.ThreadId, flush.BlockId));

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

    private async ValueTask FlushWhereAsync(Func<(string Thread, string? Block), bool> match, TailFlushReason reason, CancellationToken ct)
    {
        await _sinkGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            List<TailDeltaFlush> flushes = [];
            lock (_gate)
            {
                foreach (var (key, pending) in _pending)
                {
                    if (match(key))
                        flushes.Add(new TailDeltaFlush(key.Thread, key.Block, pending.Text.ToString(), pending.Count, reason));
                }

                foreach (TailDeltaFlush flush in flushes)
                    _pending.Remove((flush.ThreadId, flush.BlockId));
            }

            // The shared tail (block null) precedes a numbered block in the DOM: deliver it first.
            flushes.Sort(static (a, b) => (a.BlockId is null ? 0 : 1).CompareTo(b.BlockId is null ? 0 : 1));
            await DeliverAsync(flushes, ct).ConfigureAwait(false);
        }
        finally
        {
            _sinkGate.Release();
        }
    }

    private async ValueTask DeliverAsync(List<TailDeltaFlush> flushes, CancellationToken ct)
    {
        foreach (TailDeltaFlush flush in flushes)
            await _sink(flush, ct).ConfigureAwait(false);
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
    }

    private sealed class Pending(DateTimeOffset dueAt)
    {
        public StringBuilder Text { get; } = new();
        public int Count { get; set; }
        public DateTimeOffset DueAt { get; set; } = dueAt;
    }
}
