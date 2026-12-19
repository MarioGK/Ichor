using System.Security.Cryptography;

namespace Noe.Secrets.Crypto;

/// <summary>Serializes key selection and use with activation and retirement.</summary>
public sealed class VaultKeyRing : IDisposable
{
    public static readonly TimeSpan DefaultOverlap = TimeSpan.FromHours(72);
    private readonly TimeProvider _clock;
    private VaultKeyMaterial? _previous;
    private VaultKeyMaterial _active;
    private bool _disposed;
    internal Lock Gate { get; } = new();

    public VaultKeyMaterial Active
    {
        get
        {
            lock (Gate)
            {
                ObjectDisposedException.ThrowIf(_disposed, this);
                return _active;
            }
        }
    }

    public DateTimeOffset? OverlapEndsAt
    {
        get { lock (Gate) return field; }
        private set;
    }

    public VaultKeyRing(VaultKeyMaterial active, TimeProvider? clock = null)
    {
        ArgumentNullException.ThrowIfNull(active);
        active.ClaimOwnership();
        _active = active;
        _clock = clock ?? TimeProvider.System;
    }

    internal void RestorePrevious(VaultKeyMaterial previous, DateTimeOffset deadline)
    {
        previous.ClaimOwnership();
        previous.Status = VaultKeyStatus.DecryptOnly;
        _previous = previous;
        OverlapEndsAt = deadline;
    }

    internal VaultKeyMaterial Resolve(string id)
    {
        // Called with Gate held. Expiry ends access, but never implies successful migration.
        if (Active.KeyId == id)
            return _active;
        if (_previous is { } previous && previous.KeyId == id && _clock.GetUtcNow() < OverlapEndsAt)
            return previous;
        throw new CryptographicException("Unknown or unavailable vault generation.");
    }

    /// <summary>Supply all trusted row identities, including the sentinel, from a consistent snapshot.</summary>
    public KeyRotator BeginRotation(IEnumerable<string> identities, TimeSpan? overlap = null)
    {
        var duration = overlap ?? DefaultOverlap;
        if (duration <= TimeSpan.Zero)
            throw new ArgumentOutOfRangeException(nameof(overlap));
        var expected = new HashSet<string>(StringComparer.Ordinal);
        foreach (var identity in identities)
        {
            ArgumentException.ThrowIfNullOrWhiteSpace(identity);
            if (!expected.Add(identity))
                throw new ArgumentException("Duplicate record identity.", nameof(identities));
        }

        lock (Gate)
        {
            if (_previous != null)
                throw new InvalidOperationException("Rotation is already in progress.");
            var old = Active;
            lock (old.Gate)
            {
                ObjectDisposedException.ThrowIf(old.Status == VaultKeyStatus.Retired, old);
                var deadline = _clock.GetUtcNow() + duration;
                var next = VaultKeyMaterial.Generate(checked(old.Version + 1), _clock);
                next.ClaimOwnership();
                old.Status = VaultKeyStatus.DecryptOnly;
                _previous = old;
                _active = next;
                OverlapEndsAt = deadline;
                return new KeyRotator(this, next.KeyId, expected);
            }
        }
    }

    internal void RetirePrevious(string activeId)
    {
        if (Active.KeyId != activeId || _previous is null)
            throw new InvalidOperationException("Rotation is no longer current.");
        _previous.Dispose();
        _previous = null;
        OverlapEndsAt = null;
    }

    public void Dispose()
    {
        lock (Gate)
        {
            _disposed = true;
            _active.Dispose();
            _previous?.Dispose();
        }
    }
}
