using Noe.Primitives;

namespace Noe.Web.Pty;

/// <summary>
/// Backing store for single-use PTY ticket bindings. Implementations must ONLY ever receive and persist
/// SHA-256 ticket hashes (never plaintext tickets) and must guarantee atomic single-use redemption.
/// </summary>
public interface IPtyTicketStore
{
    /// <summary>
    /// Atomically prunes expired entries for <see cref="PtyTicketRecord.UserId"/>, enforces
    /// <paramref name="maxActivePerUser"/>, and stores <paramref name="record"/>.
    /// </summary>
    ValueTask<bool> TryStoreAsync(
        PtyTicketRecord record,
        int maxActivePerUser,
        DateTimeOffset nowUtc,
        CancellationToken ct = default);

    /// <summary>
    /// Atomically consumes a ticket by its SHA-256 hash. Even on target mismatch or expiry the entry is removed
    /// (burned) so a ticket can never be redeemed or probed more than once.
    /// </summary>
    ValueTask<PtyTicketRedeemResult> TryRedeemAsync(
        Sha256Digest ticketHash,
        string sandboxId,
        string ptyId,
        DateTimeOffset nowUtc,
        CancellationToken ct = default);
}

/// <summary>
/// Thread-safe in-memory <see cref="IPtyTicketStore"/> with linearizable single-use redemption, burn-on-mismatch,
/// per-user active ticket caps, and lazy expiry pruning (zero background timers).
/// </summary>
public sealed class InMemoryPtyTicketStore : IPtyTicketStore
{
    private const int GlobalPruneThreshold = 1024;

    private readonly Lock _gate = new();
    private readonly Dictionary<Sha256Digest, PtyTicketRecord> _byHash = [];
    private readonly Dictionary<UserId, HashSet<Sha256Digest>> _byUser = [];

    public int ActiveCount
    {
        get
        {
            lock (_gate)
            {
                return _byHash.Count;
            }
        }
    }

    public IReadOnlyCollection<PtyTicketRecord> SnapshotRecords()
    {
        lock (_gate)
        {
            return [.. _byHash.Values];
        }
    }

    public ValueTask<bool> TryStoreAsync(
        PtyTicketRecord record,
        int maxActivePerUser,
        DateTimeOffset nowUtc,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(record);
        ArgumentOutOfRangeException.ThrowIfLessThanOrEqual(maxActivePerUser, 0);
        ct.ThrowIfCancellationRequested();

        lock (_gate)
        {
            PruneUserLocked(record.UserId, nowUtc);
            if (_byHash.Count >= GlobalPruneThreshold)
            {
                PruneAllExpiredLocked(nowUtc);
            }

            if (_byUser.TryGetValue(record.UserId, out HashSet<Sha256Digest>? userHashes)
                && userHashes.Count >= maxActivePerUser)
            {
                return ValueTask.FromResult(false);
            }

            if (_byHash.ContainsKey(record.TicketHash))
            {
                return ValueTask.FromResult(false);
            }

            _byHash.Add(record.TicketHash, record);
            if (userHashes is null)
            {
                userHashes = [];
                _byUser.Add(record.UserId, userHashes);
            }

            userHashes.Add(record.TicketHash);
            return ValueTask.FromResult(true);
        }
    }

    public ValueTask<PtyTicketRedeemResult> TryRedeemAsync(
        Sha256Digest ticketHash,
        string sandboxId,
        string ptyId,
        DateTimeOffset nowUtc,
        CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();

        lock (_gate)
        {
            if (!_byHash.Remove(ticketHash, out PtyTicketRecord? record))
            {
                return ValueTask.FromResult(PtyTicketRedeemResult.Failed(PtyTicketRedeemStatus.NotFound));
            }

            RemoveFromUserIndexLocked(record.UserId, ticketHash);

            if (record.ExpiresAtUtc <= nowUtc)
            {
                return ValueTask.FromResult(PtyTicketRedeemResult.Failed(PtyTicketRedeemStatus.Expired));
            }

            if (!string.Equals(record.SandboxId, sandboxId, StringComparison.Ordinal)
                || !string.Equals(record.PtyId, ptyId, StringComparison.Ordinal))
            {
                // Already removed above: mismatched attempts permanently burn the ticket.
                return ValueTask.FromResult(PtyTicketRedeemResult.Failed(PtyTicketRedeemStatus.TargetMismatch));
            }

            return ValueTask.FromResult(PtyTicketRedeemResult.Redeemed(record));
        }
    }

    private void PruneUserLocked(UserId userId, DateTimeOffset nowUtc)
    {
        if (!_byUser.TryGetValue(userId, out HashSet<Sha256Digest>? hashes))
        {
            return;
        }

        List<Sha256Digest>? expired = null;
        foreach (Sha256Digest hash in hashes)
        {
            if (!_byHash.TryGetValue(hash, out PtyTicketRecord? record) || record.ExpiresAtUtc <= nowUtc)
            {
                expired ??= [];
                expired.Add(hash);
            }
        }

        if (expired is null)
        {
            return;
        }

        foreach (Sha256Digest hash in expired)
        {
            hashes.Remove(hash);
            _byHash.Remove(hash);
        }

        if (hashes.Count == 0)
        {
            _byUser.Remove(userId);
        }
    }

    private void PruneAllExpiredLocked(DateTimeOffset nowUtc)
    {
        List<PtyTicketRecord>? expired = null;
        foreach (PtyTicketRecord record in _byHash.Values)
        {
            if (record.ExpiresAtUtc <= nowUtc)
            {
                expired ??= [];
                expired.Add(record);
            }
        }

        if (expired is null)
        {
            return;
        }

        foreach (PtyTicketRecord record in expired)
        {
            _byHash.Remove(record.TicketHash);
            RemoveFromUserIndexLocked(record.UserId, record.TicketHash);
        }
    }

    private void RemoveFromUserIndexLocked(UserId userId, Sha256Digest hash)
    {
        if (!_byUser.TryGetValue(userId, out HashSet<Sha256Digest>? hashes))
        {
            return;
        }

        hashes.Remove(hash);
        if (hashes.Count == 0)
        {
            _byUser.Remove(userId);
        }
    }
}
