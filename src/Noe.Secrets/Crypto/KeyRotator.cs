using System.Security.Cryptography;

namespace Noe.Secrets.Crypto;

public sealed class KeyRotator
{
    private readonly VaultKeyRing _ring;
    private readonly HashSet<string> _expected;
    public string ActiveKeyId { get; }

    internal KeyRotator(VaultKeyRing ring, string activeKeyId, HashSet<string> expected)
    {
        _ring = ring;
        ActiveKeyId = activeKeyId;
        _expected = expected;
    }

    public EncryptedEnvelope Reencrypt(string identity, EncryptedEnvelope record)
    {
        lock (_ring.Gate)
        {
            if (_ring.Active.KeyId != ActiveKeyId || _ring.OverlapEndsAt is null)
                throw new InvalidOperationException("Rotation is no longer current.");

            var plaintext = VaultCipher.Decrypt(_ring, record, identity);
            try
            {
                return record.KeyId == ActiveKeyId ? record : VaultCipher.Encrypt(_ring, plaintext, identity);
            }
            finally
            {
                CryptographicOperations.ZeroMemory(plaintext);
            }
        }
    }

    /// <summary>Read back the committed rows, keyed by trusted identity, before retiring the old key.</summary>
    public void VerifyAndRetire(IReadOnlyDictionary<string, EncryptedEnvelope> records) =>
        VerifyAndRetire(records, null);

    internal void VerifyAndRetire(IReadOnlyDictionary<string, EncryptedEnvelope> records, Action<string>? beforeRetire)
    {
        var snapshot = new Dictionary<string, EncryptedEnvelope>(records, StringComparer.Ordinal);
        if (!_expected.IsSubsetOf(snapshot.Keys))
            throw new CryptographicException("Rotation is missing vault records.");

        lock (_ring.Gate)
        {
            foreach (var (identity, record) in snapshot)
            {
                if (record.KeyId != ActiveKeyId)
                    throw new CryptographicException("Record has not been migrated.");
                if (identity == EncryptionSentinel.Identity)
                    EncryptionSentinel.Verify(_ring, record);
                else
                    CryptographicOperations.ZeroMemory(VaultCipher.Decrypt(_ring, record, identity));
            }

            beforeRetire?.Invoke(ActiveKeyId);
            _ring.RetirePrevious(ActiveKeyId);
        }
    }
}
