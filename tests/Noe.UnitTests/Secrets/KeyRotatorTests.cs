using System.Security.Cryptography;
using Microsoft.Extensions.Time.Testing;
using Noe.Secrets.Crypto;

namespace Noe.UnitTests.Secrets;

public class KeyRotatorTests
{
    [Fact]
    public void GenerationCannotBeSharedAcrossRingsWithDifferentDeadlines()
    {
        using var ring = new VaultKeyRing(VaultKeyMaterial.Generate());
        var old = ring.Active;
        Assert.Throws<InvalidOperationException>(() => new VaultKeyRing(old));
        ring.BeginRotation(["a"]);
        Assert.Throws<InvalidOperationException>(() => new VaultKeyRing(old));
        Assert.Throws<InvalidOperationException>(() => old.ExportKey(new byte[32]));
        Assert.Throws<InvalidOperationException>(() => new VaultKeyRing(ring.Active));
        ring.Dispose();
        Assert.Throws<ObjectDisposedException>(() => new VaultKeyRing(old));
        Assert.Throws<ObjectDisposedException>(() => VaultCipher.Encrypt(ring, "value"u8, "a"));
    }

    [Fact]
    public void VerifiesFullMigrationBeforeRetirementAndSupportsNextRotation()
    {
        var clock = new FakeTimeProvider();
        using var ring = new VaultKeyRing(VaultKeyMaterial.Generate(clock: clock), clock);
        var old = ring.Active;
        var original = VaultCipher.Encrypt(ring, "value"u8, "a");
        var check = EncryptionSentinel.Seal(ring);
        var rotation = ring.BeginRotation(["a", EncryptionSentinel.Identity]);
        Assert.Equal(VaultKeyStatus.DecryptOnly, old.Status);
        Assert.Equal(VaultKeyStatus.Active, ring.Active.Status);
        Assert.Equal(2, ring.Active.Version);
        Assert.Equal(clock.GetUtcNow(), ring.Active.CreatedAt);
        Assert.NotEqual(old.KeyId, ring.Active.KeyId);
        Assert.NotEqual(old.DerivationSalt, ring.Active.DerivationSalt);
        Assert.Equal(clock.GetUtcNow().AddHours(72), ring.OverlapEndsAt);
        Assert.Throws<InvalidOperationException>(() => ring.BeginRotation(["a"]));

        var fresh = VaultCipher.Encrypt(ring, "new"u8, "b");
        Assert.Equal(rotation.ActiveKeyId, fresh.KeyId);
        var migrated = rotation.Reencrypt("a", original);
        Assert.Equal(rotation.ActiveKeyId, migrated.KeyId);
        Assert.NotEqual(original.FingerprintHmac, migrated.FingerprintHmac);
        Assert.Same(migrated, rotation.Reencrypt("a", migrated));
        Assert.Equal(VaultCipher.Decrypt(ring, original, "a"), VaultCipher.Decrypt(ring, migrated, "a"));
        Assert.ThrowsAny<CryptographicException>(() => rotation.Reencrypt("b", original));

        var rows = new Dictionary<string, EncryptedEnvelope> { ["a"] = migrated, ["b"] = fresh };
        Assert.ThrowsAny<CryptographicException>(() => rotation.VerifyAndRetire(rows));
        rows[EncryptionSentinel.Identity] = check;
        Assert.ThrowsAny<CryptographicException>(() => rotation.VerifyAndRetire(rows));
        rows[EncryptionSentinel.Identity] = rotation.Reencrypt(EncryptionSentinel.Identity, check);
        rows["b"] = fresh with { Tag = new byte[16] };
        Assert.ThrowsAny<CryptographicException>(() => rotation.VerifyAndRetire(rows));
        Assert.Equal(VaultKeyStatus.DecryptOnly, old.Status);
        EncryptionSentinel.Verify(ring, check);

        rows["b"] = fresh;
        rotation.VerifyAndRetire(rows);
        Assert.Equal(VaultKeyStatus.Retired, old.Status);
        Assert.Null(ring.OverlapEndsAt);
        Assert.ThrowsAny<CryptographicException>(() => VaultCipher.Decrypt(ring, original, "a"));
        Assert.ThrowsAny<CryptographicException>(() => EncryptionSentinel.Verify(ring, check));
        EncryptionSentinel.Verify(ring, rows[EncryptionSentinel.Identity]);
        Assert.Equal("value"u8.ToArray(), VaultCipher.Decrypt(ring, migrated, "a"));
        Assert.Throws<InvalidOperationException>(() => rotation.VerifyAndRetire(rows));
        ring.BeginRotation(rows.Keys);
        Assert.Equal(3, ring.Active.Version);
        Assert.Throws<InvalidOperationException>(() => rotation.Reencrypt("a", migrated));
    }

    [Fact]
    public void ExpiryBlocksOldReadsWithoutClaimingMigrationSucceeded()
    {
        var clock = new FakeTimeProvider();
        using var ring = new VaultKeyRing(VaultKeyMaterial.Generate(clock: clock), clock);
        var old = ring.Active;
        var row = VaultCipher.Encrypt(ring, "value"u8, "a");
        Assert.Throws<ArgumentOutOfRangeException>(() => ring.BeginRotation(["a"], TimeSpan.Zero));
        Assert.Throws<ArgumentException>(() => ring.BeginRotation(["a", "a"]));
        var rotation = ring.BeginRotation(["a"], TimeSpan.FromMinutes(5));
        clock.Advance(TimeSpan.FromMinutes(4));
        var migrated = rotation.Reencrypt("a", row);
        clock.Advance(TimeSpan.FromMinutes(1));
        Assert.ThrowsAny<CryptographicException>(() => VaultCipher.Decrypt(ring, row, "a"));
        Assert.ThrowsAny<CryptographicException>(() => rotation.Reencrypt("a", row));
        Assert.Equal("value"u8.ToArray(), VaultCipher.Decrypt(ring, migrated, "a"));
        Assert.Equal(VaultKeyStatus.DecryptOnly, old.Status);
        rotation.VerifyAndRetire(new Dictionary<string, EncryptedEnvelope> { ["a"] = migrated });
        Assert.Equal(VaultKeyStatus.Retired, old.Status);
    }
}
