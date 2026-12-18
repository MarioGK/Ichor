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
/// Eviction is oldest-inserted first once <c>maxEntries</c> or <c>maxBytes</c> is exceeded; live viewers sit near the
/// head of the stream, so old sequence numbers are the cheapest to drop (a replaying viewer simply re-renders). Failed
/// renders are never cached. Renders run on <see cref="CancellationToken.None"/> so one viewer disconnecting cannot
/// fail the render the others are waiting for.
/// </remarks>
public sealed class SharedSseFrameCache
{
    public const int DefaultMaxEntries = 4096;
    public const long DefaultMaxBytes = 16L * 1024 * 1024;

    private readonly Lock _gate = new();
    private readonly Dictionary<SseFrameKey, Entry> _entries = [];
    private readonly LinkedList<SseFrameKey> _order = new();
    private readonly int _maxEntries;
    private readonly long _maxBytes;
    private long _bytes;
    private long _renders;
    private long _hits;

    public SharedSseFrameCache(int maxEntries = DefaultMaxEntries, long maxBytes = DefaultMaxBytes)
    {
        ArgumentOutOfRangeException.ThrowIfLessThan(maxEntries, 1);
        ArgumentOutOfRangeException.ThrowIfLessThan(maxBytes, 1);
        _maxEntries = maxEntries;
        _maxBytes = maxBytes;
    }

    public SharedSseFrameCache(IOptions<NoeWebStreamingOptions> options)
        : this(options.Value.FrameCacheMaxEntries, options.Value.FrameCacheMaxBytes)
    {
    }

    /// <summary>Renders started (cache misses).</summary>
    public long Renders => Interlocked.Read(ref _renders);

    /// <summary>Lookups served by a cached or in-flight render.</summary>
    public long Hits => Interlocked.Read(ref _hits);

    public int Count
    {
        get
        {
            lock (_gate)
                return _entries.Count;
        }
    }

    public long Bytes
    {
        get
        {
            lock (_gate)
                return _bytes;
        }
    }

    public bool TryGet(SseFrameKey key, out ReadOnlyMemory<byte> frame)
    {
        lock (_gate)
        {
            if (_entries.TryGetValue(key, out Entry? entry) && entry.Task.IsCompletedSuccessfully)
            {
                frame = entry.Task.Result;
                return true;
            }
        }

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

        Entry? entry;
        bool owner = false;
        lock (_gate)
        {
            if (_entries.TryGetValue(key, out entry))
            {
                Interlocked.Increment(ref _hits);
            }
            else
            {
                entry = new Entry(_order.AddLast(key));
                _entries.Add(key, entry);
                owner = true;
                Interlocked.Increment(ref _renders);
            }
        }

        if (owner)
            _ = RenderAsync(key, entry, state, render);

        Task<ReadOnlyMemory<byte>> task = entry.Task;
        return task.IsCompletedSuccessfully
            ? ValueTask.FromResult(task.Result)
            : new ValueTask<ReadOnlyMemory<byte>>(task.WaitAsync(ct));
    }

    public void Clear()
    {
        lock (_gate)
        {
            _entries.Clear();
            _order.Clear();
            _bytes = 0;
        }
    }

    private async Task RenderAsync<TState>(
        SseFrameKey key,
        Entry entry,
        TState state,
        Func<TState, CancellationToken, ValueTask<ReadOnlyMemory<byte>>> render)
    {
        ReadOnlyMemory<byte> frame;
        try
        {
            frame = await render(state, CancellationToken.None).ConfigureAwait(false);
        }
        catch (Exception ex)
        {
            lock (_gate)
            {
                if (_entries.TryGetValue(key, out Entry? current) && ReferenceEquals(current, entry))
                {
                    _entries.Remove(key);
                    _order.Remove(entry.Node);
                }
            }

            entry.Completion.TrySetException(ex);
            return;
        }

        lock (_gate)
        {
            if (_entries.TryGetValue(key, out Entry? current) && ReferenceEquals(current, entry))
            {
                entry.Size = frame.Length;
                _bytes += frame.Length;
                EvictUnsafe();
            }
        }

        entry.Completion.TrySetResult(frame);
    }

    private void EvictUnsafe()
    {
        LinkedListNode<SseFrameKey>? node = _order.First;
        while (node is not null && (_entries.Count > _maxEntries || _bytes > _maxBytes))
        {
            LinkedListNode<SseFrameKey>? next = node.Next;
            if (_entries.TryGetValue(node.Value, out Entry? victim) && victim.Size >= 0)
            {
                _entries.Remove(node.Value);
                _order.Remove(node);
                _bytes -= victim.Size;
            }

            node = next; // in-flight renders (Size < 0) are skipped, not evicted
        }
    }

    private sealed class Entry(LinkedListNode<SseFrameKey> node)
    {
        public TaskCompletionSource<ReadOnlyMemory<byte>> Completion { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public Task<ReadOnlyMemory<byte>> Task => Completion.Task;
        public LinkedListNode<SseFrameKey> Node { get; } = node;
        public int Size { get; set; } = -1;
    }
}
