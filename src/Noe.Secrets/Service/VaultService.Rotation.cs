using System.Security.Cryptography;
using Microsoft.Extensions.Logging;
using Noe.Contracts.Policy;
using Noe.Primitives;
using Noe.Secrets.Crypto;

namespace Noe.Secrets.Service;

public sealed partial class VaultService
{
    private KeyRotator? _rotation;
    private VaultSnapshot? _pendingCommit;
    private Dictionary<string, EncryptedEnvelope>? _committedInventory;
    private DateTimeOffset? _deadline;

    public ValueTask<NoeResult<VaultKeyId>> RotateGenerationAsync(Principal actor, TimeSpan overlap, CancellationToken ct) =>
        RotateKeyAsync(actor, overlap, ct);

    public async ValueTask<NoeResult<VaultKeyId>> RotateKeyAsync(
        Principal actor, TimeSpan? overlap = null, CancellationToken ct = default)
    {
        if (!InstanceAdmin(actor) || !await Allowed(actor, "secret.rotate", new("vault", "keys"), ct) || !SteppedUp(actor))
            return Denied<VaultKeyId>();
        var duration = overlap ?? VaultKeyRing.DefaultOverlap;
        lock (_gate)
        {
            CheckOpen();
            if (duration <= TimeSpan.Zero || duration > DateTimeOffset.MaxValue - _clock.GetUtcNow())
                return Invalid<VaultKeyId>();
            if (_keys.OverlapEndsAt != null)
                return NoeResult<VaultKeyId>.Failure(NoeErrorCode.Conflict, "Vault key overlap is still active.");

            // Hold the same gate as writes and one-use answers through the complete generation change.
            var identities = _state.Records.Values.Select(r => r.Identity()).Append(EncryptionSentinel.Identity);
            var rotation = _keys.BeginRotation(identities, duration);
            var keyId = new VaultKeyId(rotation.ActiveKeyId);
            var records = _state.Records.ToBuilder();
            foreach (var (id, row) in _state.Records)
                records[id] = row with
                {
                    Envelope = rotation.Reencrypt(row.Identity(), row.Envelope),
                    Metadata = row.Metadata with { KeyId = keyId }
                };

            // Transient answers migrate too, but must never enter a committed snapshot.
            foreach (var (hash, answer) in _answers)
            {
                var identity = AnswerIdentity(hash);
                var migrated = rotation.Reencrypt(identity, answer.Envelope);
                CryptographicOperations.ZeroMemory(Open(identity, migrated));
                _answers[hash] = answer with { Envelope = migrated };
            }

            _rotation = rotation;
            _pendingCommit = _state with
            {
                Records = records.ToImmutable(),
                Sentinel = rotation.Reencrypt(EncryptionSentinel.Identity, _state.Sentinel)
            };
            PublishRotation();
            return NoeResult<VaultKeyId>.Success(keyId);
        }
    }

    private Dictionary<string, EncryptedEnvelope> Inventory(VaultSnapshot snapshot)
    {
        var inventory = snapshot.Records.Values.ToDictionary(r => r.Identity(), r => r.Envelope);
        inventory.Add(EncryptionSentinel.Identity, snapshot.Sentinel);
        if (inventory.Values.Any(e => e.KeyId != _keys.Active.KeyId))
            throw new CryptographicException("Incomplete vault migration.");
        return inventory;
    }

    private void PublishRotation()
    {
        // Keep staged ciphertext on an I/O failure. Retry publication before accepting another mutation.
        _keyStore?.Stage(_keys);
        _persistKey?.Invoke(_keys.Active);
        _store.Commit(_pendingCommit!);
        var committed = _store.Load() ?? throw new CryptographicException("Missing migrated vault.");
        VerifyAndRegister(committed);
        var inventory = Inventory(committed);
        if (inventory.Count != _pendingCommit!.Records.Count + 1 ||
            _pendingCommit.Records.Values.Any(row => !inventory.ContainsKey(row.Identity())))
            throw new CryptographicException("Incomplete vault migration.");

        // D09 needs the verified read-back even if a record is subsequently updated or deleted.
        _committedInventory = inventory;
        _state = committed;
        _pendingCommit = null;
        ScheduleDeadline();
    }

    private void CheckOpen()
    {
        ObjectDisposedException.ThrowIf(_disposed, this);
        if (_pendingCommit != null)
            PublishRotation();
        if (_deadline <= _clock.GetUtcNow())
            Sweep();
    }

    private void Sweep()
    {
        var now = _clock.GetUtcNow();
        foreach (var (id, grant) in _grants)
            if (grant.Grant.ExpiresAt <= now)
                _grants.Remove(id);
        foreach (var (id, request) in _requests)
            if (request.Target.ExpiresAt <= now)
                RemoveRequest(id, request);
        foreach (var (identity, until) in _expiringMasks)
            if (until <= now)
            {
                _masks.Remove(identity);
                _expiringMasks.Remove(identity);
            }

        if (_rotation != null && _committedInventory != null && _keys.OverlapEndsAt <= now)
        {
            _rotation.VerifyAndRetire(_committedInventory, _keyStore is null ? null : _keyStore.Retire);
            _rotation = null;
            _committedInventory = null;
        }
        ScheduleDeadline();
    }

    private void OnDeadline()
    {
        lock (_gate)
        {
            if (_disposed)
                return;
            try
            {
                Sweep();
            }
            catch (Exception ex) when (ex is CryptographicException or IOException or UnauthorizedAccessException)
            {
                // D09 refuses old-key reads at expiry even if verification fails. Keep the inventory for inspection.
                _logger?.LogError("Vault retirement verification failed");
            }
        }
    }

    private void ScheduleDeadline()
    {
        _deadline = _requests.Values.Select(r => (DateTimeOffset?)r.Target.ExpiresAt)
            .Concat(_grants.Values.Select(g => (DateTimeOffset?)g.Grant.ExpiresAt))
            .Concat(_expiringMasks.Values.Select(until => (DateTimeOffset?)until))
            .Append(_keys.OverlapEndsAt).Min();
        var due = _deadline - _clock.GetUtcNow();
        _timer.Change(due is null ? Timeout.InfiniteTimeSpan :
            TimeSpan.FromMilliseconds(Math.Clamp(due.Value.TotalMilliseconds, 1, uint.MaxValue - 1)), Timeout.InfiniteTimeSpan);
    }
}
