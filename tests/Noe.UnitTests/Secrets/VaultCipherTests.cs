using System.Security.Cryptography;
using Noe.Secrets.Crypto;

namespace Noe.UnitTests.Secrets;

public class VaultCipherTests
{
    private const string Identity = "secret:project:42:key";

    [Fact]
    public void DecryptsIndependentV1Vector()
    {
        // Node crypto.hkdfSync, createCipheriv('aes-256-gcm') and createHmac('sha256').
        const string id = "0123456789abcdef0123456789abcdef";
        using var ring = new VaultKeyRing(VaultKeyMaterial.Import(id, 1, DateTimeOffset.UnixEpoch,
            Convert.FromHexString("000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f"),
            Convert.FromHexString("202122232425262728292a2b2c2d2e2f303132333435363738393a3b3c3d3e3f")));
        var envelope = new EncryptedEnvelope(id, 1,
            Convert.FromHexString("000102030405060708090a0b"),
            Convert.FromHexString("09c246f8866cb3bd9520acf07a1d08c609"),
            Convert.FromHexString("ad119b4c6515ed8ed3680d3d0b10821a"),
            Convert.FromHexString("569602fdac543cc76b2262155491b6f13ff7bfcc37817185ceb25823f5e879d0"),
            Identity);
        Assert.Equal("vault test vector"u8.ToArray(), VaultCipher.Decrypt(ring, envelope, Identity));
    }

    [Fact]
    public void RandomKeysAndSaltsAreIndependentAndRetiredKeysCannotBeExported()
    {
        using var first = VaultKeyMaterial.Generate();
        using var second = VaultKeyMaterial.Generate();
        var raw = new byte[32];
        var other = new byte[32];
        first.ExportKey(raw);
        second.ExportKey(other);
        Assert.NotEqual(first.KeyId, second.KeyId);
        Assert.NotEqual(raw, other);
        Assert.Equal(32, first.DerivationSalt.Length);
        Assert.NotEqual(first.DerivationSalt, second.DerivationSalt);
        Assert.NotEqual(raw, first.DerivationSalt);
        first.Dispose();
        Assert.Throws<ObjectDisposedException>(() => first.ExportKey(raw));
        CryptographicOperations.ZeroMemory(raw);
        CryptographicOperations.ZeroMemory(other);
    }

    [Fact]
    public void RoundTripsWithFreshNonceAndDeterministicFingerprint()
    {
        using var ring = new VaultKeyRing(VaultKeyMaterial.Generate());
        Assert.Equal(Identity, VaultCipher.SecretIdentity("project", "42", "key"));
        Assert.Throws<ArgumentException>(() => VaultCipher.SecretIdentity("project:42", "other", "key"));
        foreach (var bytes in new[] { Array.Empty<byte>(), new byte[] { 0, 255, 0 }, "🔑"u8.ToArray() })
        {
            var first = VaultCipher.Encrypt(ring, bytes, Identity);
            var next = VaultCipher.Encrypt(ring, bytes, Identity);
            Assert.Equal(12, first.Nonce.Length);
            Assert.Equal(16, first.Tag.Length);
            Assert.Equal(32, first.FingerprintHmac.Length);
            Assert.NotEqual(first.Nonce, next.Nonce);
            Assert.Equal(first.FingerprintHmac, next.FingerprintHmac);
            Assert.NotEqual(first.FingerprintHmac, VaultCipher.Encrypt(ring, "changed"u8, Identity).FingerprintHmac);
            Assert.Equal(bytes, VaultCipher.Decrypt(ring, first, Identity));
        }
    }

    [Fact]
    public void RejectsModifiedOrMalformedFields()
    {
        using var ring = new VaultKeyRing(VaultKeyMaterial.Generate());
        var row = VaultCipher.Encrypt(ring, "value"u8, Identity);
        foreach (var invalid in new[]
        {
            row with { Nonce = Flip(row.Nonce) }, row with { Tag = Flip(row.Tag) },
            row with { Ciphertext = Flip(row.Ciphertext) }, row with { FingerprintHmac = Flip(row.FingerprintHmac) },
            row with { KeyId = "unknown" }, row with { FormatVersion = 2 },
            row with { Nonce = new byte[11] }, row with { Tag = new byte[12] },
            row with { FingerprintHmac = [] }, row with { AadIdentity = "another row" }
        })
            Assert.ThrowsAny<CryptographicException>(() => VaultCipher.Decrypt(ring, invalid, Identity));
    }

    [Theory]
    [InlineData("secret:project:43:key")]
    [InlineData("secret:owner:42:key")]
    [InlineData("secret:project:42:different")]
    [InlineData("id|project|42|key|2")]
    public void RejectsSwappedEnvelopeEvenIfAttackerRelabelsIt(string target)
    {
        using var ring = new VaultKeyRing(VaultKeyMaterial.Generate());
        var row = VaultCipher.Encrypt(ring, "value"u8, Identity);
        Assert.ThrowsAny<CryptographicException>(() => VaultCipher.Decrypt(ring, row, target));
        Assert.Throws<AuthenticationTagMismatchException>(() =>
            VaultCipher.Decrypt(ring, row with { AadIdentity = target }, target));
    }

    [Fact]
    public void SentinelFailsClosedOnDowngradeMissingWrongKeyTamperOrInvalidMarker()
    {
        using var ring = new VaultKeyRing(VaultKeyMaterial.Generate());
        using var other = new VaultKeyRing(VaultKeyMaterial.Generate());
        var check = EncryptionSentinel.Seal(ring);
        EncryptionSentinel.Verify(ring, check);
        Assert.ThrowsAny<CryptographicException>(() => EncryptionSentinel.Verify(ring, check, false));
        Assert.ThrowsAny<CryptographicException>(() => EncryptionSentinel.Verify(ring, null));
        Assert.ThrowsAny<CryptographicException>(() => EncryptionSentinel.Verify(other, check));
        Assert.ThrowsAny<CryptographicException>(() => EncryptionSentinel.Verify(ring, check with { Tag = Flip(check.Tag) }));
        var fake = VaultCipher.Encrypt(ring, "plaintext"u8, EncryptionSentinel.Identity);
        Assert.ThrowsAny<CryptographicException>(() => EncryptionSentinel.Verify(ring, fake));
    }

    private static byte[] Flip(byte[] bytes)
    {
        var copy = bytes.ToArray();
        copy[0] ^= 1;
        return copy;
    }
}
