using System.Collections.Concurrent;
using Microsoft.Extensions.Options;

namespace Noe.Web.Streaming;

/// <summary>
/// Render-cache key (plan §18.5 rule 7): one <c>stream_events</c> entry renders at most once per fragment kind.
/// Viewer-scoped kinds append the viewer to <see cref="Kind"/> (for example <c>needs-you:usr-mario</c>).
/// </summary>
public readonly record struct SseFrameKey(long StreamSeq, string Kind);

/// <summary>
/// Thread-safe, bounded, single-flight cache of complete pre-formatted SSE frames keyed by
/// <c>(stream_seq, kind)</c>. N viewers of one entry cost one Razor render and N raw
/// <see cref="Noe.Web.Sse.IDatastarFrameStream.WriteRawFrameAsync"/> socket writes: concurrent callers for the same key
/// await the same render, and the cached bytes are immutable.
/// </summary>
/// <remarks>
/// Completed cache hits take a lock-free <see cref="ConcurrentDictionary{TKey,TValue}"/> fast path; the eviction lock
/// is acquired only for misses, in-flight waiter registration/cancellation, completion, and eviction. Eviction is
/// oldest-inserted first once <c>maxEntries</c> or <c>maxBytes</c> is exceeded; live viewers sit near the head of the
/// stream, so old sequence numbers are the cheapest to drop (a replaying viewer simply re-renders). Failed renders are
/// never cached. A render is cancelled only after its last waiter disconnects.
/// </remarks>
public sealed class SharedSseFrameCache
{
    public const int DefaultMaxEntries = 4096;
    public const long DefaultMaxBytes = 16L * 1024 * 1024;
    public const int DefaultMaxInFlight = 256;

    private readonly Lock _gate = new();
    private readonly ConcurrentDictionary<SseFrameKey, Entry> _entries = new(SseFrameKeyComparer.Instance);
    private readonly LinkedList<SseFrameKey> _order = new();
    private readonly SemaphoreSlim _inFlightGate;
    private readonly int _maxEntries;
    private readonly long _maxBytes;
    private readonly int _maxInFlight;
    private int _count;
    private long _bytes;
    private long _renders;
    private long _hits;

    public SharedSseFrameCache(int maxEntries = DefaultMaxEntries, long maxBytes = DefaultMaxBytes)
        : this(maxEntries, maxBytes, Math.Clamp(maxEntries, 1, DefaultMaxInFlight))
    {
    }

    public SharedSseFrameCache(int maxEntries, long maxBytes, int maxInFlight)
    {
        ArgumentOutOfRangeException.ThrowIfLessThan(maxEntries, 1);
        ArgumentOutOfRangeException.ThrowIfLessThan(maxBytes, 1);
        ArgumentOutOfRangeException.ThrowIfLessThan(maxInFlight, 1);
        _maxEntries = maxEntries;
        _maxBytes = maxBytes;
        _maxInFlight = Math.Min(maxInFlight, maxEntries);
        _inFlightGate = new SemaphoreSlim(_maxInFlight, _maxInFlight);
    }

    public SharedSseFrameCache(IOptions<NoeWebStreamingOptions> options)
        : this(options.Value.FrameCacheMaxEntries, options.Value.FrameCacheMaxBytes)
    {
    }

    /// <summary>Maximum concurrent in-flight renders permitted before callers wait for admission.</summary>
    public int MaxInFlight => _maxInFlight;

    /// <summary>Renders started (cache misses).</summary>
    public long Renders => Interlocked.Read(ref _renders);

    /// <summary>Lookups served by a cached or in-flight render.</summary>
    public long Hits => Interlocked.Read(ref _hits);

    public int Count => Volatile.Read(ref _count);

    public long Bytes => Volatile.Read(ref _bytes);

    public bool TryGet(SseFrameKey key, out ReadOnlyMemory<byte> frame)
    {
        if (key.Kind is not null && _entries.TryGetValue(key, out Entry? entry) && entry.TryGetCompleted(out frame))
            return true;

        frame = default;
        return false;
    }

    /// <summary>Returns the cached frame for <paramref name="key"/>, rendering it once if needed.</summary>
    public ValueTask<ReadOnlyMemory<byte>> GetOrRenderAsync(
        SseFrameKey key,
        Func<CancellationToken, ValueTask<ReadOnlyMemory<byte>>> render,
        CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(render);
        return GetOrRenderAsync(key, render, static (r, token) => r(token), ct);
    }

    /// <summary>State-passing overload (no closure allocation on the hit path).</summary>
    public ValueTask<ReadOnlyMemory<byte>> GetOrRenderAsync<TState>(
        SseFrameKey key,
        TState state,
        Func<TState, CancellationToken, ValueTask<ReadOnlyMemory<byte>>> render,
        CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(key.Kind);
        ArgumentNullException.ThrowIfNull(render);

        // Lock-free fast path for already-rendered frames: N-1 fan-out viewers never contend on _gate.
        if (_entries.TryGetValue(key, out Entry? fast) && fast.TryGetCompleted(out ReadOnlyMemory<byte> fastFrame))
        {
            Interlocked.Increment(ref _hits);
            return ValueTask.FromResult(fastFrame);
        }

        lock (_gate)
        {
            if (_entries.TryGetValue(key, out Entry? existing))
            {
                Interlocked.Increment(ref _hits);
                if (existing.TryGetCompleted(out ReadOnlyMemory<byte> completedFrame))
                    return ValueTask.FromResult(completedFrame);

                existing.Waiters++;
                return WaitForEntryAsync(existing, ct);
            }
        }

        return GetOrRenderMissAsync(key, state, render, ct);
    }

    public void Clear()
    {
        List<CancellationTokenSource>? toCancel = null;
        lock (_gate)
        {
            foreach (KeyValuePair<SseFrameKey, Entry> pair in _entries)
            {
                Entry entry = pair.Value;
                if (!entry.Completed && entry.Waiters == 0)
                    (toCancel ??= []).Add(entry.RenderCts);
            }

            _entries.Clear();
            _order.Clear();
            Volatile.Write(ref _count, 0);
            Volatile.Write(ref _bytes, 0);
        }

        if (toCancel is not null)
        {
            foreach (CancellationTokenSource cts in toCancel)
            {
                try { cts.Cancel(); }
                catch (ObjectDisposedException) { }
            }
        }
    }

    private async ValueTask<ReadOnlyMemory<byte>> GetOrRenderMissAsync<TState>(
        SseFrameKey key,
        TState state,
        Func<TState, CancellationToken, ValueTask<ReadOnlyMemory<byte>>> render,
        CancellationToken ct)
    {
        await _inFlightGate.WaitAsync(ct).ConfigureAwait(false);

        Entry? entry = null;
        bool owner = false;
        bool releaseSlotImmediately = false;
        try
        {
            lock (_gate)
            {
                if (_entries.TryGetValue(key, out Entry? existing))
                {
                    releaseSlotImmediately = true;
                    Interlocked.Increment(ref _hits);
                    if (existing.TryGetCompleted(out ReadOnlyMemory<byte> completedFrame))
                        return completedFrame;

                    existing.Waiters++;
                    entry = existing;
                }
                else
                {
                    // Make room within _maxEntries before admitting the new in-flight slot.
                    EvictForAdmissionUnsafe();
                    entry = new Entry(_order.AddLast(key)) { Waiters = 1 };
                    if (_entries.TryAdd(key, entry))
                        Volatile.Write(ref _count, _count + 1);
                    else
                        _entries[key] = entry;
                    owner = true;
                    Interlocked.Increment(ref _renders);
                }
            }
        }
        finally
        {
            if (releaseSlotImmediately)
                _inFlightGate.Release();
        }

        if (owner)
            _ = RenderAsync(key, entry, state, render);

        return await WaitForEntryAsync(entry, ct).ConfigureAwait(false);
    }

    private async ValueTask<ReadOnlyMemory<byte>> WaitForEntryAsync(Entry entry, CancellationToken ct)
    {
        bool decremented = false;
        try
        {
            return await entry.Task.WaitAsync(ct).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            CancellationTokenSource? toCancel = null;
            lock (_gate)
            {
                decremented = true;
                if (entry.Waiters > 0)
                    entry.Waiters--;
                if (entry.Waiters == 0 && !entry.Completed)
                {
                    // Retire before cancellation so a new waiter cannot join an abandoned render.
                    // Clear may already have detached this node and admitted a replacement.
                    if (entry.Node.List is not null)
                    {
                        if (_entries.TryRemove(entry.Node.Value, out _))
                            Volatile.Write(ref _count, _count - 1);
                        _order.Remove(entry.Node);
                    }
                    toCancel = entry.RenderCts;
                }
            }

            if (toCancel is not null)
            {
                try { await toCancel.CancelAsync().ConfigureAwait(false); }
                catch (ObjectDisposedException) { }
            }

            throw;
        }
        finally
        {
            if (!decremented)
            {
                lock (_gate)
                {
                    if (entry.Waiters > 0)
                        entry.Waiters--;
                }
            }
        }
    }

    private async Task RenderAsync<TState>(
        SseFrameKey key,
        Entry entry,
        TState state,
        Func<TState, CancellationToken, ValueTask<ReadOnlyMemory<byte>>> render)
    {
        try
        {
            ReadOnlyMemory<byte> frame;
            try
            {
                frame = await render(state, entry.RenderCts.Token).ConfigureAwait(false);
            }
            catch (OperationCanceledException oce)
            {
                RemoveEntryLocked(key, entry);
                entry.Completion.TrySetCanceled(oce.CancellationToken);
                return;
            }
            catch (Exception ex)
            {
                RemoveEntryLocked(key, entry);
                entry.Completion.TrySetException(ex);
                return;
            }

            lock (_gate)
            {
                entry.Completed = true;
                if (_entries.TryGetValue(key, out Entry? current) && ReferenceEquals(current, entry))
                {
                    if (frame.Length > _maxBytes)
                    {
                        // Oversized single frame: deliver to waiters without violating _maxBytes.
                        if (_entries.TryRemove(key, out _))
                            Volatile.Write(ref _count, _count - 1);
                        _order.Remove(entry.Node);
                    }
                    else
                    {
                        entry.Size = frame.Length;
                        Volatile.Write(ref _bytes, _bytes + frame.Length);
                        EvictUnsafe();
                        entry.PublishFrame(frame);
                    }
                }
            }

            entry.Completion.TrySetResult(frame);
        }
        finally
        {
            _inFlightGate.Release();
            entry.RenderCts.Dispose();
        }
    }

    private void RemoveEntryLocked(SseFrameKey key, Entry entry)
    {
        lock (_gate)
        {
            entry.Completed = true;
            if (_entries.TryGetValue(key, out Entry? current) && ReferenceEquals(current, entry))
            {
                if (_entries.TryRemove(key, out _))
                    Volatile.Write(ref _count, _count - 1);
                _order.Remove(entry.Node);
                if (entry.Size > 0)
                    Volatile.Write(ref _bytes, _bytes - entry.Size);
            }
        }
    }

    private void EvictForAdmissionUnsafe()
    {
        LinkedListNode<SseFrameKey>? node = _order.First;
        while (node is not null && _count >= _maxEntries)
        {
            LinkedListNode<SseFrameKey>? next = node.Next;
            if (_entries.TryGetValue(node.Value, out Entry? victim) && victim.Size >= 0)
            {
                if (_entries.TryRemove(node.Value, out _))
                    Volatile.Write(ref _count, _count - 1);
                _order.Remove(node);
                Volatile.Write(ref _bytes, _bytes - victim.Size);
            }

            node = next;
        }
    }

    private void EvictUnsafe()
    {
        LinkedListNode<SseFrameKey>? node = _order.First;
        while (node is not null && (_count > _maxEntries || _bytes > _maxBytes))
        {
            LinkedListNode<SseFrameKey>? next = node.Next;
            if (_entries.TryGetValue(node.Value, out Entry? victim) && victim.Size >= 0)
            {
                if (_entries.TryRemove(node.Value, out _))
                    Volatile.Write(ref _count, _count - 1);
                _order.Remove(node);
                Volatile.Write(ref _bytes, _bytes - victim.Size);
            }

            node = next; // in-flight renders (Size < 0) are skipped, not evicted
        }
    }

    private sealed class SseFrameKeyComparer : IEqualityComparer<SseFrameKey>
    {
        public static readonly SseFrameKeyComparer Instance = new();

        public bool Equals(SseFrameKey x, SseFrameKey y) =>
            x.StreamSeq == y.StreamSeq && string.Equals(x.Kind, y.Kind, StringComparison.Ordinal);

        public int GetHashCode(SseFrameKey obj) =>
            HashCode.Combine(obj.StreamSeq, obj.Kind is null ? 0 : string.GetHashCode(obj.Kind, StringComparison.Ordinal));
    }

    private sealed class Entry(LinkedListNode<SseFrameKey> node)
    {
        private ReadOnlyMemory<byte> _frame;
        private int _hasFrame;

        public TaskCompletionSource<ReadOnlyMemory<byte>> Completion { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public Task<ReadOnlyMemory<byte>> Task => Completion.Task;
        public LinkedListNode<SseFrameKey> Node { get; } = node;
        public CancellationTokenSource RenderCts { get; } = new();
        public int Waiters { get; set; }
        public bool Completed { get; set; }
        public int Size { get; set; } = -1;

        public void PublishFrame(ReadOnlyMemory<byte> frame)
        {
            _frame = frame;
            Volatile.Write(ref _hasFrame, 1);
        }

        public bool TryGetCompleted(out ReadOnlyMemory<byte> frame)
        {
            if (Volatile.Read(ref _hasFrame) != 0)
            {
                frame = _frame;
                return true;
            }

            frame = default;
            return false;
        }
    }
}
