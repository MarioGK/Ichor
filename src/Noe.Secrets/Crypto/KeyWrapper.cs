using System.Security.Cryptography;
using Isopoh.Cryptography.Argon2;

namespace Noe.Secrets.Crypto;

public enum WrappingKdf { Argon2id = 1, Pbkdf2Sha256 = 2 }

public sealed record WrappedVaultKey(string KeyId, int Version, DateTimeOffset CreatedAt,
    byte[] DerivationSalt, WrappingKdf Kdf, byte[] WrappingSalt, byte[] Nonce, byte[] Ciphertext, byte[] Tag);

public static class KeyWrapper
{
    private const int Size = VaultKeyMaterial.KeySize;

    public static WrappedVaultKey Wrap(VaultKeyMaterial key, ReadOnlySpan<char> password,
        WrappingKdf kdf = WrappingKdf.Argon2id)
    {
        var wrapped = new WrappedVaultKey(key.KeyId, key.Version, key.CreatedAt, key.DerivationSalt,
            kdf, RandomNumberGenerator.GetBytes(Size), RandomNumberGenerator.GetBytes(VaultCipher.NonceSize),
            new byte[Size], new byte[VaultCipher.TagSize]);

        Span<byte> raw = stackalloc byte[Size];
        try
        {
            using var aes = CreateCipher(password, wrapped);
            key.ExportKey(raw);
            aes.Encrypt(wrapped.Nonce, raw, wrapped.Ciphertext, wrapped.Tag, Aad(wrapped));
            return wrapped;
        }
        finally
        {
            CryptographicOperations.ZeroMemory(raw);
        }
    }

    public static VaultKeyMaterial Unwrap(WrappedVaultKey wrapped, ReadOnlySpan<char> password)
    {
        if (wrapped.Nonce?.Length != VaultCipher.NonceSize || wrapped.Tag?.Length != VaultCipher.TagSize ||
            wrapped.Ciphertext?.Length != Size || wrapped.DerivationSalt?.Length != Size ||
            wrapped.WrappingSalt?.Length != Size || !Guid.TryParseExact(wrapped.KeyId, "N", out _))
            throw new CryptographicException("Invalid wrapped key.");

        Span<byte> raw = stackalloc byte[Size];
        try
        {
            using var aes = CreateCipher(password, wrapped);
            aes.Decrypt(wrapped.Nonce, wrapped.Ciphertext, wrapped.Tag, raw, Aad(wrapped));
            return VaultKeyMaterial.Import(wrapped.KeyId, wrapped.Version, wrapped.CreatedAt,
                raw, wrapped.DerivationSalt);
        }
        finally
        {
            CryptographicOperations.ZeroMemory(raw);
        }
    }

    private static byte[] Aad(WrappedVaultKey key) => VaultCipher.Utf8.GetBytes(FormattableString.Invariant(
        $"Noe.Vault.Wrap.v1:{key.KeyId}:{key.Version}:{key.CreatedAt:O}:{(int)key.Kdf}:{Convert.ToHexString(key.DerivationSalt)}"));

    // Fixed v1 profiles keep untrusted metadata from controlling memory or iteration costs.
    private static AesGcm CreateCipher(ReadOnlySpan<char> password, WrappedVaultKey wrapped)
    {
        if (password.IsEmpty)
            throw new ArgumentException("A password is required.", nameof(password));

        var bytes = new byte[VaultCipher.Utf8.GetByteCount(password)];
        Span<byte> kek = stackalloc byte[Size];
        try
        {
            VaultCipher.Utf8.GetBytes(password, bytes);
            switch (wrapped.Kdf)
            {
                case WrappingKdf.Argon2id:
                    using (var argon = new Argon2(new Argon2Config
                    {
                        Type = Argon2Type.HybridAddressing,
                        Version = Argon2Version.Nineteen,
                        Password = bytes,
                        Salt = wrapped.WrappingSalt,
                        MemoryCost = 65536,
                        TimeCost = 3,
                        Lanes = 4,
                        Threads = 4,
                        HashLength = Size
                    }))
                    using (var hash = argon.Hash())
                        hash.Buffer.CopyTo(kek);
                    break;
                case WrappingKdf.Pbkdf2Sha256:
                    Rfc2898DeriveBytes.Pbkdf2(bytes, wrapped.WrappingSalt, kek, 600_000, HashAlgorithmName.SHA256);
                    break;
                default:
                    throw new CryptographicException("Unsupported wrapping KDF.");
            }
            return new AesGcm(kek, VaultCipher.TagSize);
        }
        finally
        {
            CryptographicOperations.ZeroMemory(bytes);
            CryptographicOperations.ZeroMemory(kek);
        }
    }
}
