using System.Text.Json;
using Noe.Contracts.Policy;
using Noe.Primitives;
using Noe.Secrets;

namespace Noe.Identity.Shares;

/// <summary>
/// Atomic file-backed <see cref="IShareSnapshotStore"/> persisting metadata and token digests
/// via temp-file write + fsync + atomic rename. Serves as a durable standalone hook alongside SQLite.
/// </summary>
public sealed class FileShareSnapshotStore : IShareSnapshotStore
{
    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        WriteIndented = false
    };

    private readonly string _filePath;
    private readonly SemaphoreSlim _gate = new(1, 1);

    public FileShareSnapshotStore(string filePath)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(filePath);
        _filePath = Path.GetFullPath(filePath);
    }

    public async ValueTask SaveSnapshotAsync(StoredShareSnapshot snapshot, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(snapshot);
        await _gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            PersistedState state = await LoadCoreAsync(ct).ConfigureAwait(false);
            state.Snapshots[snapshot.Record.SnapshotId.Value] = snapshot;
            SaveCore(state, ct);
        }
        finally
        {
            _gate.Release();
        }
    }

    public async ValueTask<StoredShareSnapshot?> GetSnapshotAsync(ShareSnapshotId snapshotId, CancellationToken ct)
    {
        await _gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            PersistedState state = await LoadCoreAsync(ct).ConfigureAwait(false);
            return state.Snapshots.GetValueOrDefault(snapshotId.Value);
        }
        finally
        {
            _gate.Release();
        }
    }

    public async ValueTask SaveTokenAsync(ShareSnapshotTokenRecord token, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(token);
        await _gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            PersistedState state = await LoadCoreAsync(ct).ConfigureAwait(false);
            state.Tokens[token.TokenDigest.Value] = token;
            SaveCore(state, ct);
        }
        finally
        {
            _gate.Release();
        }
    }

    public async ValueTask<ShareSnapshotTokenRecord?> GetTokenByDigestAsync(Sha256Digest tokenDigest, CancellationToken ct)
    {
        await _gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            PersistedState state = await LoadCoreAsync(ct).ConfigureAwait(false);
            return state.Tokens.GetValueOrDefault(tokenDigest.Value);
        }
        finally
        {
            _gate.Release();
        }
    }

    public async ValueTask<ShareSnapshotRecord?> TryIncrementViewCountAsync(ShareSnapshotId snapshotId, CancellationToken ct)
    {
        await _gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            PersistedState state = await LoadCoreAsync(ct).ConfigureAwait(false);
            if (!state.Snapshots.TryGetValue(snapshotId.Value, out var stored) || stored.Record.RevokedAt is not null)
            {
                return null;
            }

            ShareSnapshotRecord updated = stored.Record with { ViewCount = stored.Record.ViewCount + 1 };
            state.Snapshots[snapshotId.Value] = stored with { Record = updated };
            SaveCore(state, ct);
            return updated;
        }
        finally
        {
            _gate.Release();
        }
    }

    public async ValueTask<ShareSnapshotRecord?> RevokeSnapshotAsync(
        ShareSnapshotId snapshotId,
        DateTimeOffset revokedAt,
        CancellationToken ct)
    {
        await _gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            PersistedState state = await LoadCoreAsync(ct).ConfigureAwait(false);
            if (!state.Snapshots.TryGetValue(snapshotId.Value, out var stored))
            {
                return null;
            }

            DateTimeOffset effectiveRevokedAt = stored.Record.RevokedAt ?? revokedAt;
            ShareSnapshotRecord updated = stored.Record with { RevokedAt = effectiveRevokedAt };
            state.Snapshots[snapshotId.Value] = stored with { Record = updated };

            foreach (string key in state.Tokens.Keys.ToArray())
            {
                ShareSnapshotTokenRecord token = state.Tokens[key];
                if (token.SnapshotId == snapshotId && token.RevokedAt is null)
                {
                    state.Tokens[key] = token with { RevokedAt = effectiveRevokedAt };
                }
            }

            SaveCore(state, ct);
            return updated;
        }
        finally
        {
            _gate.Release();
        }
    }

    private async ValueTask<PersistedState> LoadCoreAsync(CancellationToken ct)
    {
        if (!File.Exists(_filePath))
        {
            return new PersistedState();
        }

        await using var stream = new FileStream(_filePath, FileMode.Open, FileAccess.Read, FileShare.Read);
        PersistedState? state = await JsonSerializer.DeserializeAsync<PersistedState>(stream, JsonOptions, ct)
            .ConfigureAwait(false);
        return state ?? new PersistedState();
    }

    private void SaveCore(PersistedState state, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        PrivateFile.Publish(_filePath, stream => JsonSerializer.Serialize(stream, state, JsonOptions));
    }

    private sealed class PersistedState
    {
        public Dictionary<string, StoredShareSnapshot> Snapshots { get; init; } = new(StringComparer.Ordinal);
        public Dictionary<string, ShareSnapshotTokenRecord> Tokens { get; init; } = new(StringComparer.Ordinal);
    }
}
