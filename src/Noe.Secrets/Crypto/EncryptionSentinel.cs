using System.Security.Cryptography;

namespace Noe.Secrets.Crypto;

public static class EncryptionSentinel
{
    public const string Identity = "encryption.check";
    private static ReadOnlySpan<byte> Marker => "Noe.Vault.Encrypted.v1"u8;

    public static EncryptedEnvelope Seal(VaultKeyRing ring) => VaultCipher.Encrypt(ring, Marker, Identity);

    /// <summary>On open, fail closed. Only explicit vault initialization should call Seal.</summary>
    public static void Verify(VaultKeyRing ring, EncryptedEnvelope? sentinel, bool encryptionEnabled = true)
    {
        if (!encryptionEnabled || sentinel is null)
            throw new CryptographicException("Vault encryption is disabled or the sentinel is missing.");

        var plaintext = VaultCipher.Decrypt(ring, sentinel, Identity);
        try
        {
            if (!CryptographicOperations.FixedTimeEquals(plaintext, Marker))
                throw new CryptographicException("Invalid encryption sentinel.");
        }
        finally
        {
            CryptographicOperations.ZeroMemory(plaintext);
        }
    }
}
