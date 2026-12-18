using System.Security.Cryptography;
using System.Text.Json;
using Noe.Secrets.Crypto;

namespace Noe.UnitTests.Secrets;

public class KeyWrapperTests
{
    [Theory]
    [InlineData(WrappingKdf.Argon2id)]
    [InlineData(WrappingKdf.Pbkdf2Sha256)]
    public void RewrapsSameRandomGenerationWithFreshSaltAndAuthenticatesPassword(WrappingKdf kdf)
    {
        const string password = "não é a chave 🔑";
        using var original = new VaultKeyRing(VaultKeyMaterial.Generate(7));
        var row = VaultCipher.Encrypt(original, "value"u8, "custom:42");
        var first = KeyWrapper.Wrap(original.Active, password, kdf);
        var next = KeyWrapper.Wrap(original.Active, password, kdf);
        Assert.Equal(32, first.WrappingSalt.Length);
        Assert.NotEqual(first.DerivationSalt, first.WrappingSalt);
        Assert.NotEqual(first.WrappingSalt, next.WrappingSalt);
        Assert.NotEqual(first.Nonce, next.Nonce);
        Assert.NotEqual(first.Ciphertext, next.Ciphertext);

        var persisted = JsonSerializer.Deserialize<WrappedVaultKey>(JsonSerializer.Serialize(first))!;
        using var restored = new VaultKeyRing(KeyWrapper.Unwrap(persisted, password));
        Assert.Equal(original.Active.KeyId, restored.Active.KeyId);
        Assert.Equal(original.Active.CreatedAt, restored.Active.CreatedAt);
        Assert.Equal(7, restored.Active.Version);
        Assert.Equal(original.Active.DerivationSalt, restored.Active.DerivationSalt);
        Assert.Equal("value"u8.ToArray(), VaultCipher.Decrypt(restored, row, "custom:42"));
        Assert.Throws<AuthenticationTagMismatchException>(() => KeyWrapper.Unwrap(first, "wrong"));
    }

    [Fact]
    public void AuthenticatesWrappedMetadataAndRejectsInvalidProfiles()
    {
        using var key = VaultKeyMaterial.Generate();
        Assert.Throws<ArgumentException>(() => KeyWrapper.Wrap(key, ""));
        var wrapped = KeyWrapper.Wrap(key, "password", WrappingKdf.Pbkdf2Sha256);
        foreach (var invalid in new[]
        {
            wrapped with { Version = 10 }, wrapped with { DerivationSalt = new byte[32] },
            wrapped with { WrappingSalt = new byte[32] }, wrapped with { Tag = new byte[16] },
            wrapped with { Kdf = (WrappingKdf)999 }, wrapped with { WrappingSalt = [] }
        })
            Assert.ThrowsAny<CryptographicException>(() => KeyWrapper.Unwrap(invalid, "password"));
    }
}
