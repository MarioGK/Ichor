using System.Text;
using Noe.Contracts.Agents;
using Noe.Git.Guards;
using Noe.Primitives;

namespace Noe.Agents.Drive;

/// <summary>
/// Loads nested sticky <c>AGENTS.md</c> (and optional <c>AGENTS.override.md</c>) files along the directory chain
/// from repository root down to the touched file or directory, with root → leaf precedence,
/// <see cref="SymlinkGuard"/> containment, UTF-8 byte caps, and mtime/size-keyed caching.
/// </summary>
public sealed class NestedAgentsLoader
{
    public const string AgentsFileName = "AGENTS.md";
    public const string AgentsOverrideFileName = "AGENTS.override.md";
    public const int DefaultMaxCacheEntries = 256;

    private readonly int _maxFileBytes;
    private readonly int _maxTotalBytes;
    private readonly bool _includeOverride;
    private readonly int _maxCacheEntries;

    private readonly Lock _cacheLock = new();
    private readonly Dictionary<string, CachedAgentsEntry> _cache = new(StringComparer.Ordinal);
    private readonly LinkedList<string> _lruOrder = new();

    public NestedAgentsLoader(
        int maxFileBytes = DriveStoreOptions.DefaultMaxAgentsFileBytes,
        int maxTotalBytes = DriveStoreOptions.DefaultMaxAgentsTotalBytes,
        bool includeOverride = true,
        int maxCacheEntries = DefaultMaxCacheEntries)
    {
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(maxFileBytes);
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(maxTotalBytes);
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(maxCacheEntries);

        _maxFileBytes = maxFileBytes;
        _maxTotalBytes = maxTotalBytes;
        _includeOverride = includeOverride;
        _maxCacheEntries = maxCacheEntries;
    }

    public int MaxFileBytes => _maxFileBytes;
    public int MaxTotalBytes => _maxTotalBytes;
    public bool IncludeOverride => _includeOverride;
    public int MaxCacheEntries => _maxCacheEntries;
    public int CacheCount { get { lock (_cacheLock) return _cache.Count; } }

    /// <summary>
    /// Collects <c>AGENTS.md</c> (and optional <c>AGENTS.override.md</c>) from <paramref name="repositoryRoot"/>
    /// down to the directory containing <paramref name="targetPath"/> in strict root → leaf order.
    /// </summary>
    public IReadOnlyList<NestedAgentsDocument> Load(string repositoryRoot, string targetPath)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(repositoryRoot);
        ArgumentException.ThrowIfNullOrWhiteSpace(targetPath);

        if (targetPath.Contains('\0', StringComparison.Ordinal))
            throw new UnauthorizedAccessException("Target path must not contain NUL bytes.");

        var root = Path.GetFullPath(repositoryRoot);
        var normalizedTargetInput = targetPath.Replace('\\', '/');

        // Reject traversal segments and symlink escapes before touching any nested file.
        SymlinkGuard.EnsureNoEscapingSymlinks(root, normalizedTargetInput);

        var resolvedTarget = Path.GetFullPath(normalizedTargetInput, root);
        var targetDirectory = ResolveTargetDirectory(root, resolvedTarget);
        var relativeDir = Path.GetRelativePath(root, targetDirectory);

        var directories = BuildDirectoryChain(root, relativeDir);
        var results = new List<NestedAgentsDocument>();
        var remainingTotalBytes = _maxTotalBytes;

        for (var depth = 0; depth < directories.Count; depth++)
        {
            var dir = directories[depth];

            if (TryLoadCandidate(root, Path.Combine(dir, AgentsFileName), depth, ref remainingTotalBytes, out var agentsDoc))
                results.Add(agentsDoc);

            if (_includeOverride &&
                TryLoadCandidate(root, Path.Combine(dir, AgentsOverrideFileName), depth, ref remainingTotalBytes, out var overrideDoc))
            {
                results.Add(overrideDoc);
            }

            if (remainingTotalBytes <= 0)
                break;
        }

        return results;
    }

    public void ClearCache()
    {
        lock (_cacheLock)
        {
            _cache.Clear();
            _lruOrder.Clear();
        }
    }

    private bool TryLoadCandidate(
        string root,
        string candidatePath,
        int depth,
        ref int remainingTotalBytes,
        out NestedAgentsDocument document)
    {
        document = null!;

        // Always verify symlink containment even when the file looks missing (catches dangling links).
        SymlinkGuard.EnsureNoEscapingSymlinks(root, candidatePath);

        var info = new FileInfo(candidatePath);
        if (!info.Exists)
        {
            lock (_cacheLock)
            {
                RemoveCacheEntryLocked(candidatePath);
            }

            return false;
        }

        if (remainingTotalBytes <= 0)
            return false;

        var effectiveCap = Math.Min(_maxFileBytes, remainingTotalBytes);
        var cached = GetOrReadFile(candidatePath, info);

        var content = cached.Content;
        var byteCount = cached.Utf8ByteCount;
        var digest = cached.Digest;

        if (byteCount > effectiveCap)
        {
            content = TruncateUtf8Prefix(cached.RawBytes, effectiveCap);
            byteCount = Encoding.UTF8.GetByteCount(content);
            digest = Sha256Digest.Compute(content);
        }

        remainingTotalBytes -= byteCount;
        var relativePath = Path.GetRelativePath(root, candidatePath).Replace('\\', '/');
        document = new NestedAgentsDocument(relativePath, depth, cached.Version, digest, content);
        return true;
    }

    private CachedAgentsEntry GetOrReadFile(string fullPath, FileInfo info)
    {
        var mtimeUtc = info.LastWriteTimeUtc;
        var length = info.Length;

        lock (_cacheLock)
        {
            if (_cache.TryGetValue(fullPath, out var existing) &&
                existing.LastWriteTimeUtc == mtimeUtc &&
                existing.FileLength == length)
            {
                TouchLruLocked(existing.LruNode);
                return existing;
            }
        }

        // Read at most _maxFileBytes + 1 bytes so oversized files cannot cause unbounded allocation.
        byte[] rawBytes;
        using (var stream = new FileStream(fullPath, FileMode.Open, FileAccess.Read, FileShare.Read))
        {
            var toRead = (int)Math.Min(length, _maxFileBytes);
            rawBytes = new byte[toRead];
            var offset = 0;
            while (offset < toRead)
            {
                var read = stream.Read(rawBytes, offset, toRead - offset);
                if (read == 0)
                    break;

                offset += read;
            }

            if (offset < toRead)
                Array.Resize(ref rawBytes, offset);
        }

        // Decode safely respecting UTF-8 rune boundaries if clipped at _maxFileBytes.
        var content = length > _maxFileBytes
            ? TruncateUtf8Prefix(rawBytes, _maxFileBytes, sourceWasTruncated: true)
            : Utf8NoBom.GetString(rawBytes);

        // Strip a leading UTF-8 BOM if present so digests and prompts stay clean.
        if (content.StartsWith('\uFEFF'))
            content = content[1..];

        var contentBytes = Utf8NoBom.GetBytes(content);
        var digest = Sha256Digest.Compute(contentBytes);

        lock (_cacheLock)
        {
            long version = 1;
            LinkedListNode<string> node;
            if (_cache.TryGetValue(fullPath, out var previous))
            {
                version = previous.Digest == digest ? previous.Version : previous.Version + 1;
                node = previous.LruNode;
                TouchLruLocked(node);
            }
            else
            {
                while (_cache.Count >= _maxCacheEntries && _lruOrder.Last is { } victim)
                {
                    _lruOrder.RemoveLast();
                    _cache.Remove(victim.Value);
                }

                node = _lruOrder.AddFirst(fullPath);
            }

            var updated = new CachedAgentsEntry(mtimeUtc, length, version, digest, contentBytes, content, contentBytes.Length, node);
            _cache[fullPath] = updated;
            return updated;
        }
    }

    private void TouchLruLocked(LinkedListNode<string> node)
    {
        if (node.List == _lruOrder && node != _lruOrder.First)
        {
            _lruOrder.Remove(node);
            _lruOrder.AddFirst(node);
        }
    }

    private void RemoveCacheEntryLocked(string fullPath)
    {
        if (_cache.Remove(fullPath, out var removed) && removed.LruNode.List == _lruOrder)
        {
            _lruOrder.Remove(removed.LruNode);
        }
    }

    private static string ResolveTargetDirectory(string root, string resolvedTarget)
    {
        if (string.Equals(resolvedTarget, root, StringComparison.Ordinal))
            return root;

        if (Directory.Exists(resolvedTarget))
            return resolvedTarget;

        var parent = Path.GetDirectoryName(resolvedTarget);
        if (string.IsNullOrEmpty(parent))
            return root;

        return parent.StartsWith(root, StringComparison.Ordinal) ? parent : root;
    }

    private static List<string> BuildDirectoryChain(string root, string relativeDir)
    {
        var dirs = new List<string> { root };
        if (string.IsNullOrEmpty(relativeDir) || relativeDir == ".")
            return dirs;

        var current = root;
        foreach (var part in relativeDir.Split(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar))
        {
            if (string.IsNullOrEmpty(part) || part == ".")
                continue;

            current = Path.Combine(current, part);
            dirs.Add(current);
        }

        return dirs;
    }

    private static string TruncateUtf8Prefix(byte[] bytes, int maxBytes, bool sourceWasTruncated = false)
    {
        if (maxBytes <= 0 || bytes.Length == 0)
            return string.Empty;

        var limit = Math.Min(bytes.Length, maxBytes);
        // Back up before an incomplete trailing UTF-8 sequence when clipped at maxBytes.
        if (sourceWasTruncated || limit < bytes.Length)
        {
            var leadIndex = limit - 1;
            while (leadIndex > 0 && (bytes[leadIndex] & 0b1100_0000) == 0b1000_0000)
                leadIndex--;

            var lead = bytes[leadIndex];
            var expectedLen = lead switch
            {
                < 0x80 => 1,
                >= 0xC2 and <= 0xDF => 2,
                >= 0xE0 and <= 0xEF => 3,
                >= 0xF0 and <= 0xF4 => 4,
                _ => 1,
            };

            if (leadIndex + expectedLen > limit)
                limit = leadIndex;
        }

        return Utf8NoBom.GetString(bytes, 0, limit);
    }

    private static readonly UTF8Encoding Utf8NoBom = new(encoderShouldEmitUTF8Identifier: false, throwOnInvalidBytes: false);

    private sealed record CachedAgentsEntry(
        DateTime LastWriteTimeUtc,
        long FileLength,
        long Version,
        Sha256Digest Digest,
        byte[] RawBytes,
        string Content,
        int Utf8ByteCount,
        LinkedListNode<string> LruNode);
}
