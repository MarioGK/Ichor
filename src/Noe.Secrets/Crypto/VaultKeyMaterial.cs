using System.Security.Cryptography;

namespace Noe.Secrets.Crypto;

public enum VaultKeyStatus { Active, DecryptOnly, Retired }

/// <summary>A single vault generation. The key ring takes ownership of its keys.</summary>
public sealed class VaultKeyMaterial : IDisposable
{
    internal const int KeySize = 32;
    private readonly byte[] _key;
    private readonly byte[] _salt;
    private readonly byte[] _encryptionKey = new byte[KeySize];
    private readonly byte[] _fingerprintKey = new byte[KeySize];
    private bool _owned;
    private volatile VaultKeyStatus _status = VaultKeyStatus.Active;

    public string KeyId { get; }
    public int Version { get; }
    public DateTimeOffset CreatedAt { get; }
    public VaultKeyStatus Status { get => _status; internal set => _status = value; }
    public byte[] DerivationSalt => (byte[])_salt.Clone();

    internal ReadOnlySpan<byte> EncryptionKey => _encryptionKey;
    internal ReadOnlySpan<byte> FingerprintKey => _fingerprintKey;
    internal Lock Gate { get; } = new();

    internal void ClaimOwnership()
    {
        lock (Gate)
        {
            ObjectDisposedException.ThrowIf(Status == VaultKeyStatus.Retired, this);
            if (_owned)
                throw new InvalidOperationException("This generation already belongs to a vault key ring.");
            _owned = true;
        }
    }

    private VaultKeyMaterial(string keyId, int version, DateTimeOffset createdAt, byte[] key, byte[] salt)
    {
        KeyId = keyId;
        Version = version;
        CreatedAt = createdAt;
        _key = key;
        _salt = salt;
        try
        {
            HKDF.DeriveKey(HashAlgorithmName.SHA256, key, _encryptionKey, salt, "Noe.Vault.Encryption.v1"u8);
            HKDF.DeriveKey(HashAlgorithmName.SHA256, key, _fingerprintKey, salt, "Noe.Vault.Fingerprint.v1"u8);
        }
        catch
        {
            Dispose();
            throw;
        }
    }

    public static VaultKeyMaterial Generate(int version = 1, TimeProvider? clock = null)
    {
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(version);
        return new(Guid.NewGuid().ToString("N"), version, (clock ?? TimeProvider.System).GetUtcNow(),
            RandomNumberGenerator.GetBytes(KeySize), RandomNumberGenerator.GetBytes(KeySize));
    }

    public static VaultKeyMaterial Import(string keyId, int version, DateTimeOffset createdAt,
        ReadOnlySpan<byte> key, ReadOnlySpan<byte> derivationSalt)
    {
        if (!Guid.TryParseExact(keyId, "N", out _) || version < 1 ||
            key.Length != KeySize || derivationSalt.Length != KeySize)
            throw new CryptographicException("Invalid vault key metadata or length.");

        return new(keyId, version, createdAt, key.ToArray(), derivationSalt.ToArray());
    }

    /// <summary>For protected storage of the active key. The caller must clear the destination after use.</summary>
    public void ExportKey(Span<byte> destination)
    {
        lock (Gate)
        {
            ObjectDisposedException.ThrowIf(Status == VaultKeyStatus.Retired, this);
            if (Status != VaultKeyStatus.Active)
                throw new InvalidOperationException("A decrypt-only key cannot be exported.");
            _key.CopyTo(destination);
        }
    }

    public void Dispose()
    {
        lock (Gate)
        {
            Status = VaultKeyStatus.Retired;
            CryptographicOperations.ZeroMemory(_key);
            CryptographicOperations.ZeroMemory(_encryptionKey);
            CryptographicOperations.ZeroMemory(_fingerprintKey);
        }
    }
}
