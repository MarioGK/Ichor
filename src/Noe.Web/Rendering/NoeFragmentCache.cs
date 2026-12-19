using System.Collections.Concurrent;
using Microsoft.AspNetCore.Components;
using Microsoft.Extensions.Options;
using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;

namespace Noe.Web.Rendering;

/// <summary>Cache key for a rendered fragment: which component, which entity, at which entity revision.</summary>
public readonly record struct FragmentCacheKey(string Component, string EntityId, long Revision)
{
    public static FragmentCacheKey For<TComponent>(string entityId, long revision) where TComponent : IComponent =>
        new(ComponentTypeName<TComponent>.Value, entityId, revision);

    private static class ComponentTypeName<TComponent>
    {
        public static readonly string Value = typeof(TComponent).FullName ?? typeof(TComponent).Name;
    }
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
    private readonly ConcurrentDictionary<MapKey, Entry> _map = new(MapKeyComparer.Instance);
    private readonly long _maxBytes;
    private readonly int _maxEntries;
    private Entry? _head; // Most recently used
    private Entry? _tail; // Least recently used
    private int _count;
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
                return _count;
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
        if (_map.TryGetValue(new MapKey(key.Component, key.EntityId), out Entry? entry) && entry.Revision == key.Revision)
        {
            if (!ReferenceEquals(Volatile.Read(ref _head), entry))
            {
                lock (_gate)
                {
                    if (entry.IsLinked && !ReferenceEquals(_head, entry))
                        MoveToFront(entry);
                }
            }

            html = entry.Html;
            Interlocked.Increment(ref _hits);
            return true;
        }

        Interlocked.Increment(ref _misses);
        html = default;
        return false;
    }

    /// <summary>Returns the cached revision for an entity, if any (lets callers skip work for stale renders).</summary>
    public long? GetCachedRevision(string component, string entityId) =>
        _map.TryGetValue(new MapKey(component, entityId), out Entry? entry) ? entry.Revision : null;

    /// <summary>Stores a copy of <paramref name="html"/>. Returns <see langword="false"/> when it was not cached
    /// (older than the cached revision, or larger than the whole cache).</summary>
    public bool Set(FragmentCacheKey key, ReadOnlySpan<byte> html)
    {
        ArgumentNullException.ThrowIfNull(key.Component);
        ArgumentNullException.ThrowIfNull(key.EntityId);

        long size = (long)html.Length + EntryOverheadBytes;
        if (size > _maxBytes)
        {
            Invalidate(key.Component, key.EntityId, olderThan: key.Revision);
            return false;
        }

        if (_map.TryGetValue(new MapKey(key.Component, key.EntityId), out Entry? existing) && existing.Revision > key.Revision)
            return false;

        byte[] copy = html.IsEmpty ? [] : html.ToArray();
        return SetOwned(key, copy);
    }

    /// <summary>Returns the cached fragment or renders it once with <paramref name="renderer"/> and caches the result.</summary>
    public ValueTask<ReadOnlyMemory<byte>> GetOrRenderAsync<TComponent>(
        IRazorFragmentRenderer renderer,
        FragmentCacheKey key,
        ParameterView parameters,
        CancellationToken ct)
        where TComponent : IComponent
    {
        ArgumentNullException.ThrowIfNull(renderer);
        if (TryGet(key, out ReadOnlyMemory<byte> cached))
            return ValueTask.FromResult(cached);

        return RenderAndCacheAsync<TComponent>(renderer, key, parameters, ct);
    }

    /// <summary>Removes every cached revision of one entity.</summary>
    public bool Invalidate(string component, string entityId) => Invalidate(component, entityId, olderThan: long.MaxValue);

    public void Clear()
    {
        lock (_gate)
        {
            _map.Clear();
            for (Entry? node = _head; node is not null;)
            {
                Entry? next = node.Next;
                node.Prev = null;
                node.Next = null;
                node.IsLinked = false;
                node = next;
            }

            Volatile.Write(ref _head, null);
            _tail = null;
            _count = 0;
            _currentBytes = 0;
        }
    }

    private async ValueTask<ReadOnlyMemory<byte>> RenderAndCacheAsync<TComponent>(
        IRazorFragmentRenderer renderer,
        FragmentCacheKey key,
        ParameterView parameters,
        CancellationToken ct)
        where TComponent : IComponent
    {
        byte[] copy;
        if (renderer is PooledFragmentRenderer pooled)
        {
            copy = await pooled.RenderToOwnedBytesAsync<TComponent>(parameters, ct).ConfigureAwait(false);
        }
        else
        {
            using PooledHtml html = await renderer.RenderToBufferAsync<TComponent>(parameters, ct).ConfigureAwait(false);
            copy = html.Length == 0 ? [] : html.Span.ToArray();
        }

        SetOwned(key, copy);
        return copy;
    }

    /// <summary>Stores a caller-owned immutable array without making an extra copy.</summary>
    private bool SetOwned(FragmentCacheKey key, byte[] ownedCopy)
    {
        ArgumentNullException.ThrowIfNull(key.Component);
        ArgumentNullException.ThrowIfNull(key.EntityId);

        long size = (long)ownedCopy.Length + EntryOverheadBytes;
        if (size > _maxBytes)
        {
            Invalidate(key.Component, key.EntityId, olderThan: key.Revision);
            return false;
        }

        var mapKey = new MapKey(key.Component, key.EntityId);
        lock (_gate)
        {
            if (_map.TryGetValue(mapKey, out Entry? existing))
            {
                if (existing.Revision > key.Revision)
                    return false;

                UnlinkNode(existing);
            }

            var entry = new Entry(mapKey, key.Revision, ownedCopy, size);
            AddFirst(entry);
            _map[mapKey] = entry;
            EvictOverflow();
            return true;
        }
    }

    private bool Invalidate(string component, string entityId, long olderThan)
    {
        var mapKey = new MapKey(component, entityId);
        lock (_gate)
        {
            if (_map.TryGetValue(mapKey, out Entry? entry) && entry.Revision < olderThan)
            {
                _map.TryRemove(mapKey, out _);
                UnlinkNode(entry);
                return true;
            }

            return false;
        }
    }

    private void EvictOverflow()
    {
        while ((_currentBytes > _maxBytes || _count > _maxEntries) && _tail is { } tail)
        {
            _map.TryRemove(tail.Key, out _);
            UnlinkNode(tail);
            Interlocked.Increment(ref _evictions);
        }
    }

    private void AddFirst(Entry node)
    {
        Entry? head = _head;
        node.Prev = null;
        node.Next = head;
        if (head is not null)
            head.Prev = node;
        else
            _tail = node;

        node.IsLinked = true;
        Volatile.Write(ref _head, node);
        _count++;
        _currentBytes += node.Size;
    }

    private void MoveToFront(Entry node)
    {
        Entry prev = node.Prev!;
        Entry? next = node.Next;

        prev.Next = next;
        if (next is not null)
            next.Prev = prev;
        else
            _tail = prev;

        Entry head = _head!;
        node.Prev = null;
        node.Next = head;
        head.Prev = node;
        Volatile.Write(ref _head, node);
    }

    private void UnlinkNode(Entry node)
    {
        Entry? prev = node.Prev;
        Entry? next = node.Next;

        if (prev is not null)
            prev.Next = next;
        else
            Volatile.Write(ref _head, next);

        if (next is not null)
            next.Prev = prev;
        else
            _tail = prev;

        node.Prev = null;
        node.Next = null;
        node.IsLinked = false;
        _count--;
        _currentBytes -= node.Size;
    }

    private readonly struct MapKey(string component, string entityId)
    {
        public readonly string Component = component;
        public readonly string EntityId = entityId;
    }

    private sealed class MapKeyComparer : IEqualityComparer<MapKey>
    {
        public static readonly MapKeyComparer Instance = new();

        public bool Equals(MapKey x, MapKey y) =>
            string.Equals(x.Component, y.Component, StringComparison.Ordinal) &&
            string.Equals(x.EntityId, y.EntityId, StringComparison.Ordinal);

        public int GetHashCode(MapKey obj)
        {
            int h1 = obj.Component?.GetHashCode(StringComparison.Ordinal) ?? 0;
            int h2 = obj.EntityId?.GetHashCode(StringComparison.Ordinal) ?? 0;
            return HashCode.Combine(h1, h2);
        }
    }

    private sealed class Entry(MapKey key, long revision, byte[] html, long size)
    {
        public readonly MapKey Key = key;
        public readonly long Revision = revision;
        public readonly byte[] Html = html;
        public readonly long Size = size;

        // Mutated exclusively under _gate.
        public Entry? Prev;
        public Entry? Next;
        public bool IsLinked;
    }
}
