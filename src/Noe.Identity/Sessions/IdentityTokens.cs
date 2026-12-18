using System.Buffers;
using System.Buffers.Text;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using Noe.Primitives;

namespace Noe.Identity.Sessions;

/// <summary>What a bearer secret authorizes. Each purpose hashes under its own label, so a secret of one kind never matches another.</summary>
public enum IdentityTokenPurpose
{
    /// <summary>Device session cookie value.</summary>
    Session,

    /// <summary>Workspace invite link token.</summary>
    Invite,

    /// <summary>Desktop shell one-use bootstrap code (§18.8).</summary>
    BootstrapCode,
}

/// <summary>
/// Bearer secrets for sessions, invites and desktop bootstrap codes: 32 CSPRNG bytes, base64url without padding (43 chars).
/// Only <see cref="Hash"/> output is ever stored. Nothing here echoes a secret in an exception message.
/// </summary>
public static class IdentityTokens
{
    /// <summary>Entropy of every issued secret in bytes (256 bits).</summary>
    public const int SecretBytes = 32;

    /// <summary>Length of the base64url text form of a secret.</summary>
    public const int SecretLength = 43;

    private static readonly byte[] SessionLabel = Encoding.ASCII.GetBytes("noe.session.v1\0");
    private static readonly byte[] InviteLabel = Encoding.ASCII.GetBytes("noe.invite.v1\0");
    private static readonly byte[] BootstrapLabel = Encoding.ASCII.GetBytes("noe.bootstrap.v1\0");

    /// <summary>Creates a fresh 256-bit secret in base64url form.</summary>
    public static string Generate()
    {
        Span<byte> bytes = stackalloc byte[SecretBytes];
        RandomNumberGenerator.Fill(bytes);
        try
        {
            return Base64Url.EncodeToString(bytes);
        }
        finally
        {
            CryptographicOperations.ZeroMemory(bytes);
        }
    }

    /// <summary>
    /// SHA-256 over a purpose label and the decoded secret. Returns <see langword="false"/> for anything that is not
    /// exactly a canonical 43-character base64url encoding of 32 bytes.
    /// </summary>
    public static bool TryHash(IdentityTokenPurpose purpose, string? token, out Sha256Digest hash)
    {
        hash = default;
        if (token is null || token.Length != SecretLength || token.AsSpan().ContainsAnyExcept(Base64UrlAlphabet))
        {
            return false;
        }

        // 43 chars carry 258 bits for 256 bits of secret: the last character's two low bits must be zero, so each
        // secret has exactly one accepted spelling.
        if ((Base64UrlAlphabet.IndexOf(token[^1]) & 0b11) != 0)
        {
            return false;
        }

        Span<byte> secret = stackalloc byte[SecretBytes];
        try
        {
            // Validated above; the catch keeps a decoder that throws instead of returning false from ever escaping.
            if (!Base64Url.TryDecodeFromChars(token, secret, out int written) || written != SecretBytes)
            {
                return false;
            }

            using var sha = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
            sha.AppendData(Label(purpose));
            sha.AppendData(secret);
            hash = new Sha256Digest(Convert.ToHexStringLower(sha.GetHashAndReset()));
            return true;
        }
        catch (FormatException)
        {
            return false;
        }
        finally
        {
            CryptographicOperations.ZeroMemory(secret);
        }
    }

    private const string Base64UrlAlphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

    /// <summary>As <see cref="TryHash"/>, throwing a <see cref="FormatException"/> that never contains the input.</summary>
    public static Sha256Digest Hash(IdentityTokenPurpose purpose, string token) =>
        TryHash(purpose, token, out var hash) ? hash : throw new FormatException("Malformed identity token.");

    /// <summary>Compares two stored digests in time independent of where they differ.</summary>
    public static bool DigestsEqual(Sha256Digest left, Sha256Digest right) =>
        CryptographicOperations.FixedTimeEquals(
            MemoryMarshal.AsBytes(left.Value.AsSpan()),
            MemoryMarshal.AsBytes(right.Value.AsSpan()));

    /// <summary>The digest sessions bind to: SHA-256 of the UTF-8 <c>User-Agent</c> header (empty when absent).</summary>
    public static Sha256Digest ComputeUserAgentDigest(string? userAgent) => Sha256Digest.Compute(userAgent ?? string.Empty);

    private static byte[] Label(IdentityTokenPurpose purpose) => purpose switch
    {
        IdentityTokenPurpose.Session => SessionLabel,
        IdentityTokenPurpose.Invite => InviteLabel,
        IdentityTokenPurpose.BootstrapCode => BootstrapLabel,
        _ => throw new ArgumentOutOfRangeException(nameof(purpose)),
    };
}

/// <summary>PBKDF2-SHA256 passphrase verifiers (§8.2 <c>password_verifier</c>): <c>pbkdf2-sha256$iterations$salt$hash</c>.</summary>
public static class PassphraseVerifier
{
    /// <summary>Iterations used by default (OWASP 2023 guidance for PBKDF2-HMAC-SHA256).</summary>
    public const int DefaultIterations = 600_000;

    /// <summary>Lowest accepted work factor. Only tests should go below <see cref="DefaultIterations"/>.</summary>
    public const int MinimumIterations = 1_000;

    private const string Prefix = "pbkdf2-sha256";
    private const int SaltBytes = 16;
    private const int HashBytes = 32;
    private const int MaxPassphraseChars = 1024;

    /// <summary>Creates a verifier for <paramref name="passphrase"/> after NFKC normalization.</summary>
    public static string Create(ReadOnlySpan<char> passphrase, int iterations)
    {
        ArgumentOutOfRangeException.ThrowIfLessThan(iterations, MinimumIterations);
        Span<byte> salt = stackalloc byte[SaltBytes];
        RandomNumberGenerator.Fill(salt);
        Span<byte> hash = stackalloc byte[HashBytes];
        try
        {
            Derive(passphrase, salt, iterations, hash);
            return string.Join('$', Prefix, iterations.ToString(System.Globalization.CultureInfo.InvariantCulture),
                Convert.ToBase64String(salt), Convert.ToBase64String(hash));
        }
        finally
        {
            CryptographicOperations.ZeroMemory(hash);
        }
    }

    /// <summary>Constant-time verification. Malformed verifiers fail closed.</summary>
    public static bool Verify(ReadOnlySpan<char> passphrase, string? verifier)
    {
        if (string.IsNullOrEmpty(verifier))
        {
            return false;
        }

        var parts = verifier.Split('$');
        if (parts.Length != 4 || parts[0] != Prefix
            || !int.TryParse(parts[1], System.Globalization.NumberStyles.None, System.Globalization.CultureInfo.InvariantCulture, out int iterations)
            || iterations < MinimumIterations)
        {
            return false;
        }

        byte[] salt;
        byte[] expected;
        try
        {
            salt = Convert.FromBase64String(parts[2]);
            expected = Convert.FromBase64String(parts[3]);
        }
        catch (FormatException)
        {
            return false;
        }

        if (salt.Length < SaltBytes || expected.Length != HashBytes)
        {
            return false;
        }

        Span<byte> actual = stackalloc byte[HashBytes];
        try
        {
            Derive(passphrase, salt, iterations, actual);
            return CryptographicOperations.FixedTimeEquals(actual, expected);
        }
        catch (ArgumentException)
        {
            // Ill-formed UTF-16 (for example a lone surrogate) cannot be normalized, so it never verifies.
            return false;
        }
        finally
        {
            CryptographicOperations.ZeroMemory(actual);
        }
    }

    private static void Derive(ReadOnlySpan<char> passphrase, ReadOnlySpan<byte> salt, int iterations, Span<byte> destination)
    {
        if (passphrase.Length > MaxPassphraseChars)
        {
            passphrase = passphrase[..MaxPassphraseChars];
        }

        // NFKC so the same passphrase typed on different keyboards/platforms verifies (NIST SP 800-63B §5.1.1.2).
        bool normalized = passphrase.IsNormalized(NormalizationForm.FormKC);
        int length = normalized ? passphrase.Length : passphrase.GetNormalizedLength(NormalizationForm.FormKC);
        char[] buffer = ArrayPool<char>.Shared.Rent(Math.Max(length, 1));
        try
        {
            int written;
            if (normalized)
            {
                passphrase.CopyTo(buffer);
                written = passphrase.Length;
            }
            else if (!passphrase.TryNormalize(buffer, out written, NormalizationForm.FormKC))
            {
                throw new ArgumentException("Passphrase normalization failed.", nameof(passphrase));
            }

            Rfc2898DeriveBytes.Pbkdf2(buffer.AsSpan(0, written), salt, destination, iterations, HashAlgorithmName.SHA256);
        }
        finally
        {
            CryptographicOperations.ZeroMemory(MemoryMarshal.AsBytes(buffer.AsSpan()));
            ArrayPool<char>.Shared.Return(buffer);
        }
    }
}
