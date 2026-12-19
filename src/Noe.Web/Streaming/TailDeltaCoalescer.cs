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

    /// <summary>Upper bound on scoped thread/block keys, including deliveries awaiting acknowledgement.</summary>
    public const int MaxPendingKeys = 4096;

    /// <summary>Maximum UTF-16 char capacity (~16 KiB) retained on pooled scratch <see cref="StringBuilder"/> instances.</summary>
    private const int MaxRetainedBuilderChars = 8 * 1024;
    private const int MaxPooledPending = 64;
    private const int MaxRetainedBatchCapacity = 128;

    private readonly Func<TailDeltaFlush, CancellationToken, ValueTask> _sink;
    private readonly TimeProvider _time;
    private readonly ILogger _logger;
    private readonly int _maxBufferedChars;
    private readonly int _maxPendingKeys;
    private readonly Lock _gate = new();
    private readonly CoalescerSinkGate _sinkGate = new();
    private readonly Dictionary<TailKey, Pending> _pending = [];
    private readonly Stack<Pending> _pendingPool = new();
    private readonly List<BatchItem> _batchScratch = [];
    private readonly ITimer _timer;
    private long _nextOrder;
    private long _nextRetryOrder = long.MinValue;
    private bool _timerArmed;
    private bool _flushing;
    private DateTimeOffset? _retryAt;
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

    /// <summary>Distinct scoped thread/block keys awaiting acknowledgement.</summary>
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
        ValueTask task = AddAsync(threadId, blockId, text, workspaceId, projectId);
        if (task.IsCompleted)
            task.GetAwaiter().GetResult();
        else
            task.AsTask().GetAwaiter().GetResult();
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
        if (text.Length >= _maxBufferedChars)
            _sinkGate.ThrowIfReentrant();
        var key = new TailKey(workspaceId, projectId, threadId, string.IsNullOrEmpty(blockId) ? null : blockId);
        int offset = 0;
        while (offset < text.Length)
        {
            ct.ThrowIfCancellationRequested();
            int length = Math.Min(_maxBufferedChars, text.Length - offset);
            if (offset + length < text.Length && char.IsSurrogatePair(text, offset + length - 1))
            {
                if (length == 1)
                    throw new ArgumentException("A surrogate pair requires a buffer of at least two characters.", nameof(text));
                length--;
            }

            bool flushAll;
            lock (_gate)
            {
                ObjectDisposedException.ThrowIf(_disposed != 0, this);
                _pending.TryGetValue(key, out Pending? pending);
                flushAll = pending is null && _pending.Count >= _maxPendingKeys;
                int available = _maxBufferedChars - (pending?.Text.Length ?? 0);
                if (!flushAll && length <= available)
                {
                    if (length == available)
                        _sinkGate.ThrowIfReentrant();

                    if (pending is null)
                        _pending.Add(key, pending = RentPendingUnsafe());

                    // A zero order means this is the first append after the current snapshot.
                    if (pending.Order == 0)
                    {
                        pending.Order = ++_nextOrder;
                        pending.DueAt = _time.GetUtcNow() + Window;
                    }

                    pending.Text.Append(text, offset, length);
                    pending.Count++;
                    offset += length;
                    if (!_timerArmed && !_flushing)
                        ArmUnsafe(Window);
                    if (length < available)
                        continue;
                }
            }

            // Retry an unadmitted chunk only after the sink has acknowledged capacity.
            await FlushWhereAsync(flushAll ? FlushFilter.All : FlushFilter.Exact(key), TailFlushReason.Overflow, ct).ConfigureAwait(false);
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
        return FlushWhereAsync(FlushFilter.ForBlock(threadId, block), reason, ct);
    }

    /// <summary>Flushes every buffer of a thread now.</summary>
    public ValueTask FlushThreadAsync(string threadId, TailFlushReason reason, CancellationToken ct = default)
    {
        ArgumentException.ThrowIfNullOrEmpty(threadId);
        return FlushWhereAsync(FlushFilter.ForThread(threadId), reason, ct);
    }

    internal ValueTask FlushScopedAsync(
        WorkspaceId workspace, ProjectId? project, ThreadId thread, string? block, TailFlushReason reason, CancellationToken ct) =>
        FlushWhereAsync(FlushFilter.ForScope(workspace, project, thread.Value, block, reason == TailFlushReason.BlockFinal), reason, ct);

    /// <summary>Flushes the buffers whose window has expired (the timer calls this).</summary>
    public ValueTask FlushDueAsync(CancellationToken ct = default) =>
        FlushWhereAsync(FlushFilter.All, TailFlushReason.Window, ct);

    /// <summary>Flushes everything now.</summary>
    public ValueTask FlushAllAsync(CancellationToken ct = default) =>
        FlushWhereAsync(FlushFilter.All, TailFlushReason.Explicit, ct);

    public async ValueTask DisposeAsync()
    {
        if (Interlocked.Exchange(ref _disposed, 1) != 0)
            return;

        _timer.Dispose();
        try
        {
            await _sinkGate.DrainAsync(FlushAllAsync).ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is not OutOfMemoryException)
        {
            _logger.LogWarning(ex, "Tail coalescer: final flush failed.");
        }
        finally
        {
            lock (_gate)
                _pendingPool.Clear();
        }
    }

    private ValueTask FlushWhereAsync(FlushFilter filter, TailFlushReason reason, CancellationToken ct) =>
        _sinkGate.RunAsync(
            (Owner: this, Filter: filter, Reason: reason),
            static (s, token) => s.Owner.FlushCoreAsync(s.Filter, s.Reason, token),
            ct);

    private async Task FlushCoreAsync(FlushFilter filter, TailFlushReason reason, CancellationToken ct)
    {
        List<BatchItem> batch = _batchScratch;
        batch.Clear();
        lock (_gate)
        {
            DateTimeOffset now = _time.GetUtcNow();
            bool dueOnly = reason == TailFlushReason.Window;
            if (dueOnly && _retryAt > now)
            {
                RearmUnsafe();
                return;
            }

            _flushing = true;
            foreach (var (key, pending) in _pending)
            {
                // Retries take priority only within the requested scope.
                if (!filter.Matches(in key) || (pending.Order > 0 && dueOnly && pending.DueAt > now))
                    continue;

                var flush = new TailDeltaFlush(key.Thread, key.Block, pending.Text.ToString(), pending.Count, reason)
                {
                    WorkspaceId = key.Workspace,
                    ProjectId = key.Project,
                };
                batch.Add(new BatchItem(key, flush, pending.Order));
                // Keep the prefix charged against both limits until its individual acknowledgement.
                pending.Order = 0;
            }
        }

        if (batch.Count > 1)
            batch.Sort(static (a, b) => a.Order.CompareTo(b.Order));

        int delivered = 0;
        try
        {
            for (; delivered < batch.Count; delivered++)
            {
                BatchItem item = batch[delivered];
                ct.ThrowIfCancellationRequested();
                await _sink(item.Flush, ct).ConfigureAwait(false);
                lock (_gate)
                {
                    Pending pending = _pending[item.Key];
                    if (pending.Count == item.Flush.DeltaCount)
                    {
                        _pending.Remove(item.Key);
                        ReturnPendingUnsafe(pending);
                    }
                    else
                    {
                        pending.Text.Remove(0, item.Flush.Text.Length);
                        pending.Count -= item.Flush.DeltaCount;
                    }
                }
            }
        }
        finally
        {
            lock (_gate)
            {
                if (delivered < batch.Count)
                    _retryAt = _time.GetUtcNow() + Window;
                else if (_retryAt is not null && !HasPendingRetriesUnsafe())
                    _retryAt = null;

                for (int i = delivered; i < batch.Count; i++)
                {
                    // Independent scoped failures can coexist. Preserve their order on wider retries.
                    BatchItem item = batch[i];
                    _pending[item.Key].Order = item.Order < 0 ? item.Order : _nextRetryOrder++;
                }

                _flushing = false;
                RearmUnsafe();
            }

            batch.Clear();
            if (batch.Capacity > MaxRetainedBatchCapacity)
                batch.Capacity = MaxRetainedBatchCapacity;
        }
    }

    private Pending RentPendingUnsafe()
    {
        if (_pendingPool.TryPop(out Pending? pooled))
        {
            pooled.Reset();
            return pooled;
        }

        return new Pending();
    }

    private void ReturnPendingUnsafe(Pending pending)
    {
        if (pending.Text.Capacity <= MaxRetainedBuilderChars && _pendingPool.Count < MaxPooledPending)
        {
            pending.Reset();
            _pendingPool.Push(pending);
        }
    }

    private bool HasPendingRetriesUnsafe()
    {
        foreach (Pending pending in _pending.Values)
        {
            if (pending.Order < 0)
                return true;
        }

        return false;
    }

    private void RearmUnsafe()
    {
        if (_disposed != 0)
            return;

        if (_pending.Count == 0)
        {
            if (_timerArmed)
                _timer.Change(Timeout.InfiniteTimeSpan, Timeout.InfiniteTimeSpan);
            _timerArmed = false;
            return;
        }

        DateTimeOffset next;
        if (_retryAt is { } retryAt)
        {
            next = retryAt;
        }
        else
        {
            next = DateTimeOffset.MaxValue;
            foreach (Pending pending in _pending.Values)
            {
                if (pending.DueAt < next)
                    next = pending.DueAt;
            }
        }

        ArmUnsafe(next - _time.GetUtcNow());
    }

    private void ArmUnsafe(TimeSpan dueIn)
    {
        _timerArmed = true;
        _timer.Change(dueIn < TimeSpan.Zero ? TimeSpan.Zero : dueIn, Timeout.InfiniteTimeSpan);
    }

    private void OnTimer()
    {
        lock (_gate)
        {
            _timerArmed = false;
            if (_disposed != 0 || _flushing)
                return;
        }

        _ = FlushFromTimerAsync();
    }

    private async Task FlushFromTimerAsync()
    {
        try
        {
            await FlushDueAsync().ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is not OutOfMemoryException)
        {
            _logger.LogWarning(ex, "Tail coalescer: window flush failed.");
        }
    }

    private enum FlushFilterKind : byte
    {
        All,
        ExactKey,
        Thread,
        ThreadAndBlock,
        Scoped,
    }

    private readonly struct FlushFilter(
        FlushFilterKind kind,
        WorkspaceId? workspace = null,
        ProjectId? project = null,
        string? thread = null,
        string? block = null,
        bool blockFinalOnly = false)
    {
        public static FlushFilter All => new(FlushFilterKind.All);
        public static FlushFilter Exact(TailKey key) => new(FlushFilterKind.ExactKey, key.Workspace, key.Project, key.Thread, key.Block);
        public static FlushFilter ForThread(string threadId) => new(FlushFilterKind.Thread, thread: threadId);
        public static FlushFilter ForBlock(string threadId, string? blockId) => new(FlushFilterKind.ThreadAndBlock, thread: threadId, block: blockId);
        public static FlushFilter ForScope(WorkspaceId workspace, ProjectId? project, string threadId, string? blockId, bool blockFinalOnly) =>
            new(FlushFilterKind.Scoped, workspace, project, threadId, blockId, blockFinalOnly);

        public bool Matches(in TailKey key) => kind switch
        {
            FlushFilterKind.All => true,
            FlushFilterKind.ExactKey => key.Workspace == workspace
                && key.Project == project
                && string.Equals(key.Thread, thread, StringComparison.Ordinal)
                && string.Equals(key.Block, block, StringComparison.Ordinal),
            FlushFilterKind.Thread => string.Equals(key.Thread, thread, StringComparison.Ordinal),
            FlushFilterKind.ThreadAndBlock => string.Equals(key.Thread, thread, StringComparison.Ordinal)
                && (key.Block is null || string.Equals(key.Block, block, StringComparison.Ordinal)),
            FlushFilterKind.Scoped => key.Workspace == workspace
                && key.Project == project
                && string.Equals(key.Thread, thread, StringComparison.Ordinal)
                && (!blockFinalOnly || key.Block is null || string.Equals(key.Block, block, StringComparison.Ordinal)),
            _ => false,
        };
    }

    private readonly record struct TailKey(WorkspaceId? Workspace, ProjectId? Project, string Thread, string? Block);
    private readonly record struct BatchItem(TailKey Key, TailDeltaFlush Flush, long Order);

    private sealed class Pending
    {
        public StringBuilder Text { get; } = new(256);
        public int Count { get; set; }
        public DateTimeOffset DueAt { get; set; }
        public long Order { get; set; }

        public void Reset()
        {
            Text.Clear();
            Count = 0;
            DueAt = default;
            Order = 0;
        }
    }
}

/// <summary>Serializes deliveries. A cancelled caller can leave without releasing a still-running sink.</summary>
internal sealed class CoalescerSinkGate
{
    private readonly SemaphoreSlim _gate = new(1, 1);
    private readonly AsyncLocal<bool> _inside = new();
    private readonly CancellationTokenSource _shutdown = new();

    public void ThrowIfReentrant()
    {
        if (_inside.Value)
            throw new InvalidOperationException("A coalescer sink cannot synchronously flush itself.");
    }

    public ValueTask RunAsync(Func<CancellationToken, Task> deliver, CancellationToken ct) =>
        RunAsync(deliver, static (d, token) => d(token), ct);

    public async ValueTask RunAsync<TState>(TState state, Func<TState, CancellationToken, Task> deliver, CancellationToken ct)
    {
        ThrowIfReentrant();
        using var linked = ct.CanBeCanceled ? CancellationTokenSource.CreateLinkedTokenSource(ct, _shutdown.Token) : null;
        CancellationToken token = linked?.Token ?? _shutdown.Token;
        await _gate.WaitAsync(token).ConfigureAwait(false);
        // The sink may block before returning a task. Always start the worker so its finally releases the gate.
        Task delivery = Task.Run(() => DeliverAsync(state, deliver, token), CancellationToken.None);
        try
        {
            await delivery.WaitAsync(token).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested)
        {
            _ = ObserveCompletionAsync(delivery);
            throw;
        }
    }

    private static async Task ObserveCompletionAsync(Task delivery) =>
        await delivery.ConfigureAwait(ConfigureAwaitOptions.SuppressThrowing);

    private async Task DeliverAsync<TState>(TState state, Func<TState, CancellationToken, Task> deliver, CancellationToken ct)
    {
        _inside.Value = true;
        try
        {
            await deliver(state, ct).ConfigureAwait(false);
        }
        finally
        {
            _inside.Value = false;
            _gate.Release();
        }
    }

    public async ValueTask DrainAsync(Func<CancellationToken, ValueTask> flush)
    {
        // Give accepted work a short grace period, including sinks that ignore their token.
        _shutdown.CancelAfter(TimeSpan.FromSeconds(1));
        CancellationToken token = _shutdown.Token;
        try
        {
            await flush(token).ConfigureAwait(false);
        }
        finally
        {
            _shutdown.Dispose();
        }
    }
}
