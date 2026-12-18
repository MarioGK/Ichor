using System.Collections.Concurrent;
using System.Security.Cryptography;
using Noe.Contracts.Policy;
using Noe.Primitives;

namespace Noe.Identity.Shares;

/// <summary>
/// Thread-safe in-memory <see cref="IShareSnapshotStore"/> implementation.
/// </summary>
public sealed class InMemoryShareSnapshotStore : IShareSnapshotStore
{
    private readonly Lock _gate = new();
    private readonly Dictionary<ShareSnapshotId, StoredShareSnapshot> _snapshots = [];
    private readonly Dictionary<Sha256Digest, ShareSnapshotTokenRecord> _tokens = [];
    private readonly Dictionary<ShareSnapshotId, List<Sha256Digest>> _tokensBySnapshot = [];

    public ValueTask SaveSnapshotAsync(StoredShareSnapshot snapshot, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(snapshot);
        ct.ThrowIfCancellationRequested();

        lock (_gate)
        {
            _snapshots[snapshot.Record.SnapshotId] = snapshot;
        }

        return ValueTask.CompletedTask;
    }

    public ValueTask<StoredShareSnapshot?> GetSnapshotAsync(ShareSnapshotId snapshotId, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();

        lock (_gate)
        {
            return ValueTask.FromResult(_snapshots.GetValueOrDefault(snapshotId));
        }
    }

    public ValueTask SaveTokenAsync(ShareSnapshotTokenRecord token, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(token);
        ct.ThrowIfCancellationRequested();

        lock (_gate)
        {
            _tokens[token.TokenDigest] = token;
            if (!_tokensBySnapshot.TryGetValue(token.SnapshotId, out var list))
            {
                list = [];
                _tokensBySnapshot[token.SnapshotId] = list;
            }

            list.Add(token.TokenDigest);
        }

        return ValueTask.CompletedTask;
    }

    public ValueTask<ShareSnapshotTokenRecord?> GetTokenByDigestAsync(Sha256Digest tokenDigest, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();

        lock (_gate)
        {
            return ValueTask.FromResult(_tokens.GetValueOrDefault(tokenDigest));
        }
    }

    public ValueTask<ShareSnapshotRecord?> TryIncrementViewCountAsync(ShareSnapshotId snapshotId, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();

        lock (_gate)
        {
            if (!_snapshots.TryGetValue(snapshotId, out var stored) || stored.Record.RevokedAt is not null)
            {
                return ValueTask.FromResult<ShareSnapshotRecord?>(null);
            }

            ShareSnapshotRecord updated = stored.Record with { ViewCount = stored.Record.ViewCount + 1 };
            _snapshots[snapshotId] = stored with { Record = updated };
            return ValueTask.FromResult<ShareSnapshotRecord?>(updated);
        }
    }

    public ValueTask<ShareSnapshotRecord?> RevokeSnapshotAsync(
        ShareSnapshotId snapshotId,
        DateTimeOffset revokedAt,
        CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();

        lock (_gate)
        {
            if (!_snapshots.TryGetValue(snapshotId, out var stored))
            {
                return ValueTask.FromResult<ShareSnapshotRecord?>(null);
            }

            DateTimeOffset effectiveRevokedAt = stored.Record.RevokedAt ?? revokedAt;
            ShareSnapshotRecord updated = stored.Record with { RevokedAt = effectiveRevokedAt };
            _snapshots[snapshotId] = stored with { Record = updated };

            if (_tokensBySnapshot.TryGetValue(snapshotId, out var tokenDigests))
            {
                foreach (Sha256Digest digest in tokenDigests)
                {
                    if (_tokens.TryGetValue(digest, out var token) && token.RevokedAt is null)
                    {
                        _tokens[digest] = token with { RevokedAt = effectiveRevokedAt };
                    }
                }
            }

            return ValueTask.FromResult<ShareSnapshotRecord?>(updated);
        }
    }

    /// <summary>
    /// Diagnostic helper exposing stored token digests (never raw tokens) for security verification.
    /// </summary>
    public IReadOnlyCollection<ShareSnapshotTokenRecord> GetAllTokens()
    {
        lock (_gate)
        {
            return [.. _tokens.Values];
        }
    }
}

/// <summary>
/// Thread-safe in-memory <see cref="IShareSnapshotContentStore"/> for frozen immutable payloads.
/// </summary>
public sealed class InMemoryShareSnapshotContentStore : IShareSnapshotContentStore
{
    private readonly ConcurrentDictionary<string, FrozenShareSnapshotContent> _contents =
        new(StringComparer.Ordinal);

    public ValueTask StoreAsync(string contentRef, FrozenShareSnapshotContent content, CancellationToken ct)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(contentRef);
        ArgumentNullException.ThrowIfNull(content);
        ct.ThrowIfCancellationRequested();

        _contents.TryAdd(contentRef, content);
        return ValueTask.CompletedTask;
    }

    public ValueTask<FrozenShareSnapshotContent?> GetAsync(string contentRef, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        return ValueTask.FromResult(_contents.GetValueOrDefault(contentRef));
    }
}

/// <summary>
/// Thread-safe in-memory <see cref="IShareSnapshotAuditSink"/>.
/// </summary>
public sealed class InMemoryShareSnapshotAuditSink : IShareSnapshotAuditSink
{
    private readonly Lock _gate = new();
    private readonly List<ShareSnapshotAuditEvent> _events = [];

    public ValueTask RecordAsync(ShareSnapshotAuditEvent auditEvent, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(auditEvent);
        ct.ThrowIfCancellationRequested();

        lock (_gate)
        {
            _events.Add(auditEvent);
        }

        return ValueTask.CompletedTask;
    }

    public IReadOnlyList<ShareSnapshotAuditEvent> Snapshot()
    {
        lock (_gate)
        {
            return [.. _events];
        }
    }
}

/// <summary>
/// Default <see cref="IShareSnapshotSourceProvider"/> returning <c>null</c> until a host binds live sources.
/// </summary>
public sealed class EmptyShareSnapshotSourceProvider : IShareSnapshotSourceProvider
{
    public static EmptyShareSnapshotSourceProvider Instance { get; } = new();

    public ValueTask<ShareSnapshotSourceDocument?> LoadAsync(
        Principal actor,
        ShareSnapshotRequest request,
        CancellationToken ct) => ValueTask.FromResult<ShareSnapshotSourceDocument?>(null);
}

/// <summary>
/// Thread-safe rotatable HMAC-SHA256 signing key provider backed by a 32+ byte secret.
/// </summary>
public sealed class StaticShareSigningKeyProvider : IShareSigningKeyProvider, IDisposable
{
    private readonly Lock _gate = new();
    private byte[] _key;

    public StaticShareSigningKeyProvider()
        : this(RandomNumberGenerator.GetBytes(ShareSnapshotTokenCodec.MinKeySizeBytes))
    {
    }

    public StaticShareSigningKeyProvider(ReadOnlySpan<byte> key)
    {
        if (key.Length < ShareSnapshotTokenCodec.MinKeySizeBytes)
        {
            throw new CryptographicException(
                $"Share signing key must be at least {ShareSnapshotTokenCodec.MinKeySizeBytes} bytes.");
        }

        _key = key.ToArray();
    }

    public ValueTask<ReadOnlyMemory<byte>> GetCurrentKeyAsync(CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        lock (_gate)
        {
            return ValueTask.FromResult<ReadOnlyMemory<byte>>((byte[])_key.Clone());
        }
    }

    /// <summary>
    /// Atomically replaces the active signing key, immediately invalidating all previously issued tokens.
    /// </summary>
    public void Rotate(ReadOnlySpan<byte> newKey)
    {
        if (newKey.Length < ShareSnapshotTokenCodec.MinKeySizeBytes)
        {
            throw new CryptographicException(
                $"Share signing key must be at least {ShareSnapshotTokenCodec.MinKeySizeBytes} bytes.");
        }

        lock (_gate)
        {
            CryptographicOperations.ZeroMemory(_key);
            _key = newKey.ToArray();
        }
    }

    public void Dispose()
    {
        lock (_gate)
        {
            CryptographicOperations.ZeroMemory(_key);
        }
    }
}

/// <summary>
/// Default pass-through <see cref="ISecretRedactor"/> when no secret values are registered.
/// </summary>
/// <summary>
/// UNSAFE placeholder that redacts nothing. It reports <see cref="IsConfigured"/> as false, so
/// <see cref="ShareSnapshotFreezer"/> refuses to freeze with it unless a test opts in explicitly.
/// </summary>
public sealed class NoOpSecretRedactor : ISecretRedactor
{
    public static NoOpSecretRedactor Instance { get; } = new();

    public bool IsConfigured => false;

    public ValueTask<string> RedactAsync(string input, CancellationToken ct) => ValueTask.FromResult(input);
}
