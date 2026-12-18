using System.Security.Cryptography;
using System.Text;

namespace Noe.Secrets.Crypto;

public sealed record EncryptedEnvelope(string KeyId, int FormatVersion, byte[] Nonce, byte[] Ciphertext,
    byte[] Tag, byte[] FingerprintHmac, string AadIdentity);

public static class VaultCipher
{
    public const int FormatVersion = 1;
    internal const int NonceSize = 12;
    internal const int TagSize = 16;
    internal static readonly UTF8Encoding Utf8 = new(false, true);

    public static string SecretIdentity(string scope, string scopeId, string name)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(scope);
        ArgumentException.ThrowIfNullOrWhiteSpace(scopeId);
        ArgumentException.ThrowIfNullOrWhiteSpace(name);
        if (scope.Contains(':') || scopeId.Contains(':'))
            throw new ArgumentException("Scope and scope ID cannot contain the identity separator.");
        return $"secret:{scope}:{scopeId}:{name}";
    }

    // Key IDs are fixed-width. Strict encoding prevents distinct malformed strings from aliasing.
    private static byte[] Aad(string keyId, string identity) =>
        Utf8.GetBytes($"Noe.Vault.Record.v1:{keyId}:{identity}");

    public static EncryptedEnvelope Encrypt(VaultKeyRing ring, ReadOnlySpan<byte> plaintext, string identity)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(identity);
        lock (ring.Gate)
        {
            var key = ring.Active;
            lock (key.Gate)
            {
                if (key.Status != VaultKeyStatus.Active)
                    throw new CryptographicException("Vault key is unavailable for encryption.");
                var nonce = RandomNumberGenerator.GetBytes(NonceSize);
                var ciphertext = new byte[plaintext.Length];
                var tag = new byte[TagSize];
                using var aes = new AesGcm(key.EncryptionKey, TagSize);
                aes.Encrypt(nonce, plaintext, ciphertext, tag, Aad(key.KeyId, identity));
                return new(key.KeyId, FormatVersion, nonce, ciphertext, tag,
                    HMACSHA256.HashData(key.FingerprintKey, plaintext), identity);
            }
        }
    }

    /// <summary>Use identity from the destination row. The caller owns and must clear the plaintext.</summary>
    public static byte[] Decrypt(VaultKeyRing ring, EncryptedEnvelope envelope, string expectedIdentity)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(expectedIdentity);
        if (envelope.FormatVersion != FormatVersion || envelope.AadIdentity != expectedIdentity ||
            envelope.Nonce?.Length != NonceSize || envelope.Tag?.Length != TagSize ||
            envelope.FingerprintHmac?.Length != HMACSHA256.HashSizeInBytes || envelope.Ciphertext is null ||
            string.IsNullOrEmpty(envelope.KeyId))
            throw new CryptographicException("Invalid envelope or record identity.");

        lock (ring.Gate)
        {
            var key = ring.Resolve(envelope.KeyId);
            lock (key.Gate)
            {
                if (key.Status == VaultKeyStatus.Retired)
                    throw new CryptographicException("Vault key is retired.");
                var plaintext = new byte[envelope.Ciphertext.Length];
                Span<byte> fingerprint = stackalloc byte[HMACSHA256.HashSizeInBytes];
                try
                {
                    using var aes = new AesGcm(key.EncryptionKey, TagSize);
                    aes.Decrypt(envelope.Nonce, envelope.Ciphertext, envelope.Tag, plaintext,
                        Aad(key.KeyId, expectedIdentity));
                    HMACSHA256.HashData(key.FingerprintKey, plaintext, fingerprint);
                    if (!CryptographicOperations.FixedTimeEquals(fingerprint, envelope.FingerprintHmac))
                        throw new CryptographicException("Invalid record fingerprint.");
                    return plaintext;
                }
                catch
                {
                    CryptographicOperations.ZeroMemory(plaintext);
                    throw;
                }
                finally
                {
                    CryptographicOperations.ZeroMemory(fingerprint);
                }
            }
        }
    }
}
