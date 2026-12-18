using System.Buffers.Text;
using System.Security.Cryptography;
using System.Text;
using Noe.Abstractions.Policy;
using Noe.Contracts.Policy;
using Noe.Primitives;

namespace Noe.Web.Push;

/// <summary>
/// P-256 VAPID key pair encoded as unpadded RFC 4648 base64url strings.
/// Private key material is always redacted in <see cref="ToString"/>.
/// </summary>
public sealed record VapidKeyPair(string PublicKey, string PrivateKey)
{
    public override string ToString() =>
        $"VapidKeyPair {{ PublicKey = {PublicKey}, PrivateKey = [REDACTED] }}";
}

/// <summary>
/// Provides the active VAPID key pair without exposing private keys through logging or HTTP endpoints.
/// </summary>
public interface IVapidKeyProvider
{
    ValueTask<VapidKeyPair> GetOrCreateKeysAsync(CancellationToken ct = default);
    ValueTask<string> GetPublicKeyAsync(CancellationToken ct = default);
}

/// <summary>
/// Generates and validates NIST P-256 VAPID key pairs (uncompressed 65-byte public, 32-byte private).
/// </summary>
public static class VapidKeyGenerator
{
    public const int PublicKeyByteLength = 65;
    public const int CoordinateByteLength = 32;
    public const int PrivateKeyByteLength = 32;
    private const byte UncompressedPointPrefix = 0x04;

    public static VapidKeyPair Generate()
    {
        using var ecdsa = ECDsa.Create(ECCurve.NamedCurves.nistP256);
        ECParameters parameters = ecdsa.ExportParameters(includePrivateParameters: true);

        byte[] publicBytes = new byte[PublicKeyByteLength];
        byte[] privateBytes = new byte[PrivateKeyByteLength];

        try
        {
            publicBytes[0] = UncompressedPointPrefix;
            WriteLeftPadded(parameters.Q.X, publicBytes.AsSpan(1, CoordinateByteLength));
            WriteLeftPadded(parameters.Q.Y, publicBytes.AsSpan(1 + CoordinateByteLength, CoordinateByteLength));
            WriteLeftPadded(parameters.D, privateBytes);

            string publicKey = Base64Url.EncodeToString(publicBytes);
            string privateKey = Base64Url.EncodeToString(privateBytes);
            return new VapidKeyPair(publicKey, privateKey);
        }
        finally
        {
            CryptographicOperations.ZeroMemory(privateBytes);
            if (parameters.D is not null)
            {
                CryptographicOperations.ZeroMemory(parameters.D);
            }
        }
    }

    public static bool TryValidate(VapidKeyPair? keyPair, out string? error)
    {
        if (keyPair is null)
        {
            error = "Key pair cannot be null.";
            return false;
        }

        if (!TryDecodeBase64Url(keyPair.PublicKey, out byte[]? publicBytes) || publicBytes is null)
        {
            error = "Public key is not valid base64url.";
            return false;
        }

        if (publicBytes.Length != PublicKeyByteLength || publicBytes[0] != UncompressedPointPrefix)
        {
            error = "Public key must be an uncompressed 65-byte P-256 point starting with 0x04.";
            return false;
        }

        if (!TryDecodeBase64Url(keyPair.PrivateKey, out byte[]? privateBytes) || privateBytes is null)
        {
            error = "Private key is not valid base64url.";
            return false;
        }

        try
        {
            if (privateBytes.Length != PrivateKeyByteLength)
            {
                error = "Private key must be 32 bytes.";
                return false;
            }

            if (IsAllZero(privateBytes))
            {
                error = "Private key scalar cannot be zero.";
                return false;
            }

            var ecParams = new ECParameters
            {
                Curve = ECCurve.NamedCurves.nistP256,
                Q = new ECPoint
                {
                    X = publicBytes.AsSpan(1, CoordinateByteLength).ToArray(),
                    Y = publicBytes.AsSpan(1 + CoordinateByteLength, CoordinateByteLength).ToArray()
                },
                D = privateBytes.ToArray()
            };

            try
            {
                using var ecdsa = ECDsa.Create(ecParams);
                ecdsa.ValidateParameters();
            }
            catch (CryptographicException)
            {
                error = "Public and private keys do not form a valid NIST P-256 key pair.";
                return false;
            }
            finally
            {
                if (ecParams.D is not null)
                {
                    CryptographicOperations.ZeroMemory(ecParams.D);
                }
            }

            error = null;
            return true;
        }
        finally
        {
            CryptographicOperations.ZeroMemory(privateBytes);
        }
    }

    internal static bool TryDecodeBase64Url(string? input, out byte[]? bytes)
    {
        bytes = null;
        if (string.IsNullOrWhiteSpace(input))
        {
            return false;
        }

        try
        {
            bytes = Base64Url.DecodeFromChars(input.Trim());
            return true;
        }
        catch (FormatException)
        {
            return false;
        }
    }

    private static void WriteLeftPadded(byte[]? source, Span<byte> destination)
    {
        if (source is null || source.Length == 0 || source.Length > destination.Length)
        {
            throw new CryptographicException("Unexpected P-256 key component length.");
        }

        destination.Clear();
        source.CopyTo(destination[^source.Length..]);
    }

    private static bool IsAllZero(ReadOnlySpan<byte> buffer)
    {
        byte accumulator = 0;
        foreach (byte b in buffer)
        {
            accumulator |= b;
        }

        return accumulator == 0;
    }
}

file static class EcdsaValidationExtensions
{
    public static void ValidateParameters(this ECDsa ecdsa)
    {
        Span<byte> challenge = stackalloc byte[32];
        RandomNumberGenerator.Fill(challenge);
        byte[] signature = ecdsa.SignData(challenge, HashAlgorithmName.SHA256);
        if (!ecdsa.VerifyData(challenge, signature, HashAlgorithmName.SHA256))
        {
            throw new CryptographicException("P-256 key pair self-verification failed.");
        }
    }
}

/// <summary>
/// Thread-safe in-memory <see cref="IVapidKeyProvider"/> for tests and ephemeral hosts.
/// </summary>
public sealed class InMemoryVapidKeyProvider : IVapidKeyProvider
{
    private readonly Lock _gate = new();
    private VapidKeyPair? _keys;

    public InMemoryVapidKeyProvider(VapidKeyPair? initialKeys = null)
    {
        if (initialKeys is not null)
        {
            if (!VapidKeyGenerator.TryValidate(initialKeys, out string? error))
            {
                throw new ArgumentException($"Invalid initial VAPID key pair: {error}", nameof(initialKeys));
            }

            _keys = initialKeys;
        }
    }

    public ValueTask<VapidKeyPair> GetOrCreateKeysAsync(CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        return ValueTask.FromResult(GetOrCreateSync());
    }

    public ValueTask<string> GetPublicKeyAsync(CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        return ValueTask.FromResult(GetOrCreateSync().PublicKey);
    }

    private VapidKeyPair GetOrCreateSync()
    {
        lock (_gate)
        {
            _keys ??= VapidKeyGenerator.Generate();
            return _keys;
        }
    }

    public override string ToString()
    {
        lock (_gate)
        {
            return _keys is null
                ? "InMemoryVapidKeyProvider { Initialized = False }"
                : $"InMemoryVapidKeyProvider {{ Initialized = True, PublicKey = {_keys.PublicKey}, PrivateKey = [REDACTED] }}";
        }
    }
}

/// <summary>
/// Vault-backed <see cref="IVapidKeyProvider"/> seam storing the VAPID private key under <see cref="SecretScope.Global"/>
/// (plan §18.9). Private key bytes are never logged or returned from <see cref="ToString"/>.
/// </summary>
public sealed class VaultVapidKeyProvider : IVapidKeyProvider
{
    public const string DefaultPublicKeySecretName = "vapid.public_key";
    public const string DefaultPrivateKeySecretName = "vapid.private_key";

    private readonly IVaultService _vault;
    private readonly Principal _adminPrincipal;
    private readonly string _publicSecretName;
    private readonly string _privateSecretName;
    private readonly SemaphoreSlim _gate = new(1, 1);
    private VapidKeyPair? _cached;

    public VaultVapidKeyProvider(
        IVaultService vault,
        Principal adminPrincipal,
        string publicSecretName = DefaultPublicKeySecretName,
        string privateSecretName = DefaultPrivateKeySecretName)
    {
        ArgumentNullException.ThrowIfNull(vault);
        ArgumentNullException.ThrowIfNull(adminPrincipal);
        ArgumentException.ThrowIfNullOrWhiteSpace(publicSecretName);
        ArgumentException.ThrowIfNullOrWhiteSpace(privateSecretName);

        _vault = vault;
        _adminPrincipal = adminPrincipal;
        _publicSecretName = publicSecretName;
        _privateSecretName = privateSecretName;
    }

    public async ValueTask<VapidKeyPair> GetOrCreateKeysAsync(CancellationToken ct = default)
    {
        if (Volatile.Read(ref _cached) is { } existing)
        {
            return existing;
        }

        await _gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            if (_cached is not null)
            {
                return _cached;
            }

            VapidKeyPair? loaded = await TryLoadFromVaultAsync(ct).ConfigureAwait(false);
            if (loaded is not null)
            {
                Volatile.Write(ref _cached, loaded);
                return loaded;
            }

            VapidKeyPair generated = VapidKeyGenerator.Generate();
            await SaveToVaultAsync(generated, ct).ConfigureAwait(false);
            Volatile.Write(ref _cached, generated);
            return generated;
        }
        finally
        {
            _gate.Release();
        }
    }

    public async ValueTask<string> GetPublicKeyAsync(CancellationToken ct = default)
    {
        VapidKeyPair keys = await GetOrCreateKeysAsync(ct).ConfigureAwait(false);
        return keys.PublicKey;
    }

    private async ValueTask<VapidKeyPair?> TryLoadFromVaultAsync(CancellationToken ct)
    {
        NoeResult<IReadOnlyList<SecretMetadata>> list = await _vault
            .ListAsync(_adminPrincipal, SecretScope.Global, scopeId: null, ct)
            .ConfigureAwait(false);

        if (!list.IsSuccess || list.Value is null)
        {
            return null;
        }

        SecretMetadata? pubMeta = list.Value.FirstOrDefault(m => string.Equals(m.Name, _publicSecretName, StringComparison.Ordinal));
        SecretMetadata? privMeta = list.Value.FirstOrDefault(m => string.Equals(m.Name, _privateSecretName, StringComparison.Ordinal));
        if (pubMeta is null || privMeta is null)
        {
            return null;
        }

        string? pubKey = null;
        string? privKey = null;

        NoeResult<SecretMetadata> pubResult = await _vault
            .ReadAsync(_adminPrincipal, SecretScope.Global, null, pubMeta.SecretId, span => pubKey = Encoding.UTF8.GetString(span), ct)
            .ConfigureAwait(false);
        NoeResult<SecretMetadata> privResult = await _vault
            .ReadAsync(_adminPrincipal, SecretScope.Global, null, privMeta.SecretId, span => privKey = Encoding.UTF8.GetString(span), ct)
            .ConfigureAwait(false);

        if (!pubResult.IsSuccess || !privResult.IsSuccess || pubKey is null || privKey is null)
        {
            return null;
        }

        var pair = new VapidKeyPair(pubKey, privKey);
        return VapidKeyGenerator.TryValidate(pair, out _) ? pair : null;
    }

    private async ValueTask SaveToVaultAsync(VapidKeyPair keys, CancellationToken ct)
    {
        byte[] pubBytes = Encoding.UTF8.GetBytes(keys.PublicKey);
        byte[] privBytes = Encoding.UTF8.GetBytes(keys.PrivateKey);
        try
        {
            NoeResult<SecretMetadata> pubWrite = await _vault
                .WriteAsync(_adminPrincipal, SecretScope.Global, null, _publicSecretName, pubBytes, ct)
                .ConfigureAwait(false);
            if (!pubWrite.IsSuccess)
            {
                throw new InvalidOperationException($"Failed to store VAPID public key in vault: {pubWrite.Error?.Message}");
            }

            NoeResult<SecretMetadata> privWrite = await _vault
                .WriteAsync(_adminPrincipal, SecretScope.Global, null, _privateSecretName, privBytes, ct)
                .ConfigureAwait(false);
            if (!privWrite.IsSuccess)
            {
                throw new InvalidOperationException($"Failed to store VAPID private key in vault: {privWrite.Error?.Message}");
            }
        }
        finally
        {
            CryptographicOperations.ZeroMemory(privBytes);
        }
    }

    public override string ToString()
    {
        VapidKeyPair? snapshot = Volatile.Read(ref _cached);
        return snapshot is null
            ? "VaultVapidKeyProvider { Initialized = False }"
            : $"VaultVapidKeyProvider {{ Initialized = True, PublicKey = {snapshot.PublicKey}, PrivateKey = [REDACTED] }}";
    }
}
