using System.Collections;
using System.Collections.Frozen;
using Noe.Primitives;

namespace Noe.Contracts.Queues;

public sealed record StreamAppend(
    TopicKey Topic,
    WorkspaceId WorkspaceId,
    string Kind,
    string PayloadJson,
    DateTimeOffset CreatedAt,
    ProjectId? ProjectId = null,
    ThreadId? ThreadId = null,
    string? SourceDb = null,
    long? SourceRev = null,
    long? Revision = null);

public sealed record StreamEntry(
    long Seq,
    TopicKey Topic,
    WorkspaceId WorkspaceId,
    string Kind,
    string PayloadJson,
    DateTimeOffset CreatedAt,
    ProjectId? ProjectId = null,
    ThreadId? ThreadId = null,
    long? Revision = null);

public sealed record StreamBatch(
    IReadOnlyList<StreamEntry> Entries,
    long NextSeq,
    bool BehindRetentionFloor = false,
    long RetentionFloor = 0);

public sealed record StreamSubscription(
    WorkspaceId WorkspaceId,
    TopicSet Topics,
    int MaxBatchSize = 256,
    bool IncludeRetentionFloorReset = true,
    string? ConnectionId = null);

public sealed class TopicSet : IReadOnlyCollection<TopicKey>, IEquatable<TopicSet>
{
    public static TopicSet Empty { get; } = new([], [], false);
    public static TopicSet All { get; } = new([new TopicKey("*")], [], true);

    private readonly FrozenSet<TopicKey> _exact;
    private readonly string[] _prefixes;
    private readonly TopicKey[] _allKeys;
    private readonly bool _matchAll;

    private TopicSet(TopicKey[] allKeys, string[] prefixes, bool matchAll)
    {
        _allKeys = allKeys;
        _prefixes = prefixes;
        _matchAll = matchAll;
        _exact = allKeys
            .Where(static k => !k.Value.Contains('*', StringComparison.Ordinal))
            .ToFrozenSet();
    }

    public int Count => _allKeys.Length;
    public bool MatchAll => _matchAll;
    public bool IsEmpty => _allKeys.Length == 0;

    public static TopicSet From(params ReadOnlySpan<TopicKey> topics)
    {
        if (topics.IsEmpty)
            return Empty;

        var unique = new SortedSet<TopicKey>();
        var prefixes = new SortedSet<string>(StringComparer.Ordinal);
        bool matchAll = false;

        foreach (var topic in topics)
        {
            string value = topic.Value;
            if (string.IsNullOrEmpty(value))
                continue;

            int starIndex = value.IndexOf('*', StringComparison.Ordinal);
            if (starIndex >= 0 && starIndex != value.Length - 1)
                throw new ArgumentException($"Wildcard '*' is only allowed as a trailing suffix: '{value}'.", nameof(topics));

            if (value == "*")
                matchAll = true;
            else if (starIndex == value.Length - 1)
                prefixes.Add(value[..starIndex]);

            unique.Add(topic);
        }

        if (unique.Count == 0)
            return Empty;

        return new TopicSet([.. unique], [.. prefixes], matchAll);
    }

    public static TopicSet From(IEnumerable<TopicKey> topics)
    {
        ArgumentNullException.ThrowIfNull(topics);
        return From(topics.ToArray().AsSpan());
    }

    public bool Contains(TopicKey topic) => _exact.Contains(topic) || _allKeys.Contains(topic);

    public bool Matches(TopicKey topic)
    {
        if (_matchAll)
            return true;

        if (_exact.Contains(topic))
            return true;

        string value = topic.Value;
        for (int i = 0; i < _prefixes.Length; i++)
        {
            if (value.StartsWith(_prefixes[i], StringComparison.Ordinal))
                return true;
        }

        return false;
    }

    public bool MatchesAny(ReadOnlySpan<TopicKey> topics)
    {
        if (_matchAll && !topics.IsEmpty)
            return true;

        foreach (var topic in topics)
        {
            if (Matches(topic))
                return true;
        }

        return false;
    }

    public TopicSet Union(TopicSet other)
    {
        ArgumentNullException.ThrowIfNull(other);
        if (IsEmpty) return other;
        if (other.IsEmpty) return this;
        return From(_allKeys.Concat(other._allKeys));
    }

    public TopicSet Except(TopicSet other)
    {
        ArgumentNullException.ThrowIfNull(other);
        if (IsEmpty || other.IsEmpty) return this;
        return From(_allKeys.Where(k => !other.Contains(k)));
    }

    public bool Equals(TopicSet? other)
    {
        if (ReferenceEquals(this, other)) return true;
        if (other is null || _allKeys.Length != other._allKeys.Length) return false;
        return _allKeys.AsSpan().SequenceEqual(other._allKeys);
    }

    public override bool Equals(object? obj) => obj is TopicSet other && Equals(other);

    public override int GetHashCode()
    {
        var hash = new HashCode();
        foreach (var key in _allKeys)
            hash.Add(key);
        return hash.ToHashCode();
    }

    public IEnumerator<TopicKey> GetEnumerator() => ((IEnumerable<TopicKey>)_allKeys).GetEnumerator();
    IEnumerator IEnumerable.GetEnumerator() => _allKeys.GetEnumerator();

    public override string ToString() => string.Join(',', _allKeys.Select(static k => k.Value));
}
