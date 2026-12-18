using Microsoft.AspNetCore.Components;
using Microsoft.Extensions.Options;
using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;

namespace Noe.Web.Rendering;

/// <summary>Cache key for a rendered fragment: which component, which entity, at which entity revision.</summary>
public readonly record struct FragmentCacheKey(string Component, string EntityId, long Revision)
{
    public static FragmentCacheKey For<TComponent>(string entityId, long revision) where TComponent : IComponent =>
        new(typeof(TComponent).FullName ?? typeof(TComponent).Name, entityId, revision);
}

/// <summary>
/// Thread-safe, size-capped LRU of immutable UTF-8 fragment HTML (plan §18.1 fallback for <c>&lt;CacheView&gt;</c>,
/// which F01 proved is a silent pass-through inside a standalone <c>HtmlRenderer</c>).
/// </summary>
/// <remarks>
/// <para>At most one revision is kept per <c>(Component, EntityId)</c>: storing a newer revision replaces (invalidates)
/// the older one, a lookup for any other revision misses, and storing an older revision than the cached one is ignored
/// so a slow render can never overwrite a newer one.</para>
/// <para>Values are private exact-size copies and are never mutated, so a returned <see cref="ReadOnlyMemory{T}"/>
/// stays valid after eviction and can be shared by every viewer.</para>
/// </remarks>
public sealed class NoeFragmentCache
{
    /// <summary>Approximate per-entry bookkeeping cost added to the payload size for the byte cap.</summary>
    public const int EntryOverheadBytes = 96;

    private readonly Lock _gate = new();
    private readonly Dictionary<(string Component, string EntityId), LinkedListNode<Entry>> _map = [];
    private readonly LinkedList<Entry> _lru = new(); // First = most recently used
    private readonly long _maxBytes;
    private readonly int _maxEntries;
    private long _currentBytes;
    private long _hits;
    private long _misses;
    private long _evictions;

    public NoeFragmentCache(IOptions<NoeWebOptions> options)
        : this(options?.Value.FragmentCacheMaxBytes ?? NoeWebOptions.DefaultFragmentCacheMaxBytes,
               options?.Value.FragmentCacheMaxEntries ?? NoeWebOptions.DefaultFragmentCacheMaxEntries)
    {
    }

    public NoeFragmentCache(long maxBytes, int maxEntries)
    {
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(maxBytes);
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(maxEntries);
        _maxBytes = maxBytes;
        _maxEntries = maxEntries;
    }

    public long MaxBytes => _maxBytes;
    public int MaxEntries => _maxEntries;

    public int Count
    {
        get
        {
            lock (_gate)
                return _map.Count;
        }
    }

    public long CurrentBytes
    {
        get
        {
            lock (_gate)
                return _currentBytes;
        }
    }

    public long Hits => Interlocked.Read(ref _hits);
    public long Misses => Interlocked.Read(ref _misses);
    public long Evictions => Interlocked.Read(ref _evictions);

    public bool TryGet(FragmentCacheKey key, out ReadOnlyMemory<byte> html)
    {
        lock (_gate)
        {
            if (_map.TryGetValue((key.Component, key.EntityId), out var node) && node.Value.Revision == key.Revision)
            {
                if (!ReferenceEquals(_lru.First, node))
                {
                    _lru.Remove(node);
                    _lru.AddFirst(node);
                }

                html = node.Value.Html;
                _hits++;
                return true;
            }

            _misses++;
        }

        html = default;
        return false;
    }

    /// <summary>Returns the cached revision for an entity, if any (lets callers skip work for stale renders).</summary>
    public long? GetCachedRevision(string component, string entityId)
    {
        lock (_gate)
            return _map.TryGetValue((component, entityId), out var node) ? node.Value.Revision : null;
    }

    /// <summary>Stores a copy of <paramref name="html"/>. Returns <see langword="false"/> when it was not cached
    /// (older than the cached revision, or larger than the whole cache).</summary>
    public bool Set(FragmentCacheKey key, ReadOnlySpan<byte> html)
    {
        ArgumentNullException.ThrowIfNull(key.Component);
        ArgumentNullException.ThrowIfNull(key.EntityId);

        long size = html.Length + EntryOverheadBytes;
        if (size > _maxBytes)
        {
            Invalidate(key.Component, key.EntityId, olderThan: key.Revision);
            return false;
        }

        byte[] copy = html.ToArray();
        lock (_gate)
        {
            var mapKey = (key.Component, key.EntityId);
            if (_map.TryGetValue(mapKey, out var existing))
            {
                if (existing.Value.Revision > key.Revision)
                    return false;

                RemoveNode(existing);
            }

            var node = _lru.AddFirst(new Entry(key.Component, key.EntityId, key.Revision, copy, size));
            _map[mapKey] = node;
            _currentBytes += size;
            EvictOverflow();
            return true;
        }
    }

    /// <summary>Returns the cached fragment or renders it once with <paramref name="renderer"/> and caches the result.</summary>
    public async ValueTask<ReadOnlyMemory<byte>> GetOrRenderAsync<TComponent>(
        IRazorFragmentRenderer renderer,
        FragmentCacheKey key,
        ParameterView parameters,
        CancellationToken ct)
        where TComponent : IComponent
    {
        ArgumentNullException.ThrowIfNull(renderer);
        if (TryGet(key, out ReadOnlyMemory<byte> cached))
            return cached;

        using PooledHtml html = await renderer.RenderToBufferAsync<TComponent>(parameters, ct).ConfigureAwait(false);
        byte[] copy = html.Span.ToArray();
        Set(key, copy);
        return copy;
    }

    /// <summary>Removes every cached revision of one entity.</summary>
    public bool Invalidate(string component, string entityId) => Invalidate(component, entityId, olderThan: long.MaxValue);

    public void Clear()
    {
        lock (_gate)
        {
            _map.Clear();
            _lru.Clear();
            _currentBytes = 0;
        }
    }

    private bool Invalidate(string component, string entityId, long olderThan)
    {
        lock (_gate)
        {
            if (_map.TryGetValue((component, entityId), out var node) && node.Value.Revision < olderThan)
            {
                RemoveNode(node);
                return true;
            }

            return false;
        }
    }

    private void EvictOverflow()
    {
        while ((_currentBytes > _maxBytes || _map.Count > _maxEntries) && _lru.Last is { } last)
        {
            RemoveNode(last);
            _evictions++;
        }
    }

    private void RemoveNode(LinkedListNode<Entry> node)
    {
        _lru.Remove(node);
        _map.Remove((node.Value.Component, node.Value.EntityId));
        _currentBytes -= node.Value.Size;
    }

    private sealed record Entry(string Component, string EntityId, long Revision, byte[] Html, long Size);
}
