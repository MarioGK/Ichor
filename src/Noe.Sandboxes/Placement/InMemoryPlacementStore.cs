using Noe.Primitives;

namespace Noe.Sandboxes.Placement;

/// <summary>
/// Thread-safe in-memory <see cref="IPlacementStore"/> with atomic transaction serialization,
/// CAS uniqueness checks, automatic TTL expiry reclamation, and an optional SQLite persistence hook (§10.9, S03).
/// </summary>
public sealed class InMemoryPlacementStore : IPlacementStore, IDisposable
{
    private readonly SemaphoreSlim _atomicGate = new(1, 1);
    private readonly Lock _stateLock = new();
    private readonly Dictionary<LeaseId, StoredPlacementReservation> _byId = new();
    private readonly Dictionary<string, LeaseId> _activeByIdempotencyKey = new(StringComparer.Ordinal);
    private readonly IPlacementReservationPersistenceHook? _persistenceHook;

    public InMemoryPlacementStore(IPlacementReservationPersistenceHook? persistenceHook = null)
    {
        _persistenceHook = persistenceHook;
    }

    public async ValueTask<T> ExecuteAtomicAsync<T>(Func<CancellationToken, ValueTask<T>> operation, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(operation);

        await _atomicGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            return await operation(ct).ConfigureAwait(false);
        }
        finally
        {
            _atomicGate.Release();
        }
    }

    public async ValueTask<IReadOnlyList<StoredPlacementReservation>> ReclaimExpiredAsync(DateTimeOffset nowUtc, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();

        List<StoredPlacementReservation>? expired = null;
        lock (_stateLock)
        {
            foreach (var (id, record) in _byId)
            {
                if (!record.IsReleased && record.Reservation.IsExpired(nowUtc))
                {
                    expired ??= [];
                    expired.Add(record);
                }
            }

            if (expired is not null)
            {
                foreach (var record in expired)
                {
                    var released = record with { IsReleased = true, ReleasedAtUtc = nowUtc };
                    _byId[record.Reservation.ReservationId] = released;

                    if (_activeByIdempotencyKey.TryGetValue(record.IdempotencyKey, out var mappedId) &&
                        mappedId == record.Reservation.ReservationId)
                    {
                        _activeByIdempotencyKey.Remove(record.IdempotencyKey);
                    }
                }
            }
        }

        if (expired is null || expired.Count == 0)
            return [];

        if (_persistenceHook is not null)
        {
            var expiredIds = expired.Select(static r => r.Reservation.ReservationId).ToArray();
            await _persistenceHook.OnExpiredAsync(expiredIds, nowUtc, ct).ConfigureAwait(false);
        }

        return expired;
    }

    public ValueTask<StoredPlacementReservation?> TryGetActiveByIdempotencyKeyAsync(
        string idempotencyKey,
        DateTimeOffset nowUtc,
        CancellationToken ct)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(idempotencyKey);
        ct.ThrowIfCancellationRequested();

        lock (_stateLock)
        {
            if (_activeByIdempotencyKey.TryGetValue(idempotencyKey, out var reservationId) &&
                _byId.TryGetValue(reservationId, out var record) &&
                record.IsActive(nowUtc))
            {
                return ValueTask.FromResult<StoredPlacementReservation?>(record);
            }

            return ValueTask.FromResult<StoredPlacementReservation?>(null);
        }
    }

    public ValueTask<StoredPlacementReservation?> TryGetByIdAsync(LeaseId reservationId, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();

        lock (_stateLock)
        {
            _byId.TryGetValue(reservationId, out var record);
            return ValueTask.FromResult(record);
        }
    }

    public ValueTask<IReadOnlyList<StoredPlacementReservation>> ListActiveAsync(DateTimeOffset nowUtc, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();

        lock (_stateLock)
        {
            var results = new List<StoredPlacementReservation>();
            foreach (var record in _byId.Values)
            {
                if (record.IsActive(nowUtc))
                    results.Add(record);
            }

            return ValueTask.FromResult<IReadOnlyList<StoredPlacementReservation>>(results);
        }
    }

    public ValueTask<IReadOnlyList<StoredPlacementReservation>> ListActiveForSandboxAsync(
        SandboxId sandboxId,
        DateTimeOffset nowUtc,
        CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();

        lock (_stateLock)
        {
            var results = new List<StoredPlacementReservation>();
            foreach (var record in _byId.Values)
            {
                if (record.IsActive(nowUtc) && record.Reservation.SandboxId == sandboxId)
                    results.Add(record);
            }

            return ValueTask.FromResult<IReadOnlyList<StoredPlacementReservation>>(results);
        }
    }

    public ValueTask<IReadOnlyList<StoredPlacementReservation>> ListActiveForHostAsync(
        PeerId hostPeerId,
        DateTimeOffset nowUtc,
        CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();

        lock (_stateLock)
        {
            var results = new List<StoredPlacementReservation>();
            foreach (var record in _byId.Values)
            {
                if (record.IsActive(nowUtc) && record.Reservation.HostPeerId == hostPeerId)
                    results.Add(record);
            }

            return ValueTask.FromResult<IReadOnlyList<StoredPlacementReservation>>(results);
        }
    }

    public async ValueTask<bool> TryCommitAsync(StoredPlacementReservation record, DateTimeOffset nowUtc, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(record);
        ct.ThrowIfCancellationRequested();

        lock (_stateLock)
        {
            if (_byId.ContainsKey(record.Reservation.ReservationId))
                return false;

            if (_activeByIdempotencyKey.TryGetValue(record.IdempotencyKey, out var existingId) &&
                _byId.TryGetValue(existingId, out var existing) &&
                existing.IsActive(nowUtc))
            {
                return false;
            }

            if (record.Reservation.SandboxId is { } targetSandboxId)
            {
                var activeForSandbox = new List<Noe.Contracts.Sandboxes.SandboxReservation>();
                foreach (var active in _byId.Values)
                {
                    if (active.IsActive(nowUtc) && active.Reservation.SandboxId == targetSandboxId)
                        activeForSandbox.Add(active.Reservation);
                }

                if (!SandboxPlacementScorer.CanCommitAgainstActiveReservations(
                        record.Reservation,
                        record.CommitConstraints,
                        activeForSandbox))
                {
                    return false;
                }
            }
            else if (record.Reservation.HostPeerId is { } targetHostPeerId)
            {
                var activeForHost = new List<Noe.Contracts.Sandboxes.SandboxReservation>();
                foreach (var active in _byId.Values)
                {
                    if (active.IsActive(nowUtc) &&
                        active.Reservation.SandboxId is null &&
                        active.Reservation.HostPeerId == targetHostPeerId)
                    {
                        activeForHost.Add(active.Reservation);
                    }
                }

                if (!SandboxPlacementScorer.CanCommitAgainstActiveReservations(
                        record.Reservation,
                        record.CommitConstraints,
                        activeForHost))
                {
                    return false;
                }
            }

            _byId[record.Reservation.ReservationId] = record;
            _activeByIdempotencyKey[record.IdempotencyKey] = record.Reservation.ReservationId;
        }

        if (_persistenceHook is not null)
        {
            try
            {
                await _persistenceHook.OnCommittedAsync(record, ct).ConfigureAwait(false);
            }
            catch (PlacementLifecycleConflictException)
            {
                lock (_stateLock)
                {
                    _byId.Remove(record.Reservation.ReservationId);
                    if (_activeByIdempotencyKey.TryGetValue(record.IdempotencyKey, out var mappedId) &&
                        mappedId == record.Reservation.ReservationId)
                    {
                        _activeByIdempotencyKey.Remove(record.IdempotencyKey);
                    }
                }

                return false;
            }
            catch
            {
                lock (_stateLock)
                {
                    _byId.Remove(record.Reservation.ReservationId);
                    if (_activeByIdempotencyKey.TryGetValue(record.IdempotencyKey, out var mappedId) &&
                        mappedId == record.Reservation.ReservationId)
                    {
                        _activeByIdempotencyKey.Remove(record.IdempotencyKey);
                    }
                }

                throw;
            }
        }

        return true;
    }

    public async ValueTask<StoredPlacementReservation?> ReleaseAsync(
        LeaseId reservationId,
        DateTimeOffset releasedAtUtc,
        CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();

        StoredPlacementReservation? releasedRecord = null;
        lock (_stateLock)
        {
            if (!_byId.TryGetValue(reservationId, out var existing) || existing.IsReleased)
                return null;

            bool wasActive = !existing.Reservation.IsExpired(releasedAtUtc);
            releasedRecord = existing with { IsReleased = true, ReleasedAtUtc = releasedAtUtc };
            _byId[reservationId] = releasedRecord;

            if (_activeByIdempotencyKey.TryGetValue(existing.IdempotencyKey, out var mappedId) &&
                mappedId == reservationId)
            {
                _activeByIdempotencyKey.Remove(existing.IdempotencyKey);
            }

            if (!wasActive)
                releasedRecord = null;
        }

        if (releasedRecord is not null && _persistenceHook is not null)
            await _persistenceHook.OnReleasedAsync(reservationId, releasedAtUtc, ct).ConfigureAwait(false);

        return releasedRecord;
    }

    public async ValueTask<bool> ExtendAsync(
        LeaseId reservationId,
        TimeSpan additionalTtl,
        DateTimeOffset nowUtc,
        CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        if (additionalTtl <= TimeSpan.Zero)
            return false;

        DateTimeOffset newExpiresAtUtc;
        lock (_stateLock)
        {
            if (!_byId.TryGetValue(reservationId, out var existing) || !existing.IsActive(nowUtc))
                return false;

            newExpiresAtUtc = existing.Reservation.ExpiresAtUtc + additionalTtl;
            var updatedReservation = existing.Reservation with { ExpiresAtUtc = newExpiresAtUtc };
            var updatedDecision = existing.Decision with { Reservation = updatedReservation };
            _byId[reservationId] = existing with
            {
                Reservation = updatedReservation,
                Decision = updatedDecision
            };
        }

        if (_persistenceHook is not null)
            await _persistenceHook.OnExtendedAsync(reservationId, newExpiresAtUtc, ct).ConfigureAwait(false);

        return true;
    }

    public async ValueTask<bool> TryExtendExactAsync(
        LeaseId reservationId,
        DateTimeOffset expectedExpiresAtUtc,
        DateTimeOffset newExpiresAtUtc,
        DateTimeOffset nowUtc,
        CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        long expectedMs = expectedExpiresAtUtc.ToUniversalTime().ToUnixTimeMilliseconds();
        long newMs = newExpiresAtUtc.ToUniversalTime().ToUnixTimeMilliseconds();
        long nowMs = nowUtc.ToUniversalTime().ToUnixTimeMilliseconds();
        if (newMs <= expectedMs || expectedMs <= nowMs)
            return false;

        lock (_stateLock)
        {
            if (!_byId.TryGetValue(reservationId, out var existing) || !existing.IsActive(nowUtc))
                return false;

            if (existing.Reservation.ExpiresAtUtc.ToUniversalTime().ToUnixTimeMilliseconds() != expectedMs)
                return false;

            var updatedReservation = existing.Reservation with { ExpiresAtUtc = newExpiresAtUtc };
            var updatedDecision = existing.Decision with { Reservation = updatedReservation };
            _byId[reservationId] = existing with
            {
                Reservation = updatedReservation,
                Decision = updatedDecision
            };
        }

        if (_persistenceHook is not null)
            await _persistenceHook.OnExtendedAsync(reservationId, newExpiresAtUtc, ct).ConfigureAwait(false);

        return true;
    }

    public void Dispose() => _atomicGate.Dispose();
}
