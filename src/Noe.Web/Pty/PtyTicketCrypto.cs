using System.Buffers.Text;
using System.Security.Cryptography;
using System.Text;
using Noe.Primitives;

namespace Noe.Web.Pty;

/// <summary>
/// CSPRNG generation and canonical base64url + SHA-256 hashing for single-use PTY WebSocket tickets.
/// Mirrors <c>Noe.Identity.Sessions.IdentityTokens</c>: 32 random bytes encoded as 43 unpadded base64url chars,
/// rejecting non-canonical encodings without throwing and never embedding plaintext in exceptions or logs.
/// </summary>
public static class PtyTicketCrypto
{
    public const int SecretBytes = 32;
    public const int CanonicalTicketLength = 43;

    private const string Base64UrlAlphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    private static readonly byte[] DomainLabel = Encoding.ASCII.GetBytes("noe.pty.ticket.v1\0");

    /// <summary>Generates a fresh 256-bit canonical base64url ticket and its SHA-256 digest.</summary>
    public static (string Ticket, Sha256Digest Hash) GenerateTicketAndHash()
    {
        Span<byte> secret = stackalloc byte[SecretBytes];
        RandomNumberGenerator.Fill(secret);
        try
        {
            string ticket = Base64Url.EncodeToString(secret);
            Sha256Digest hash = ComputeDigestFromSecret(secret);
            return (ticket, hash);
        }
        finally
        {
            CryptographicOperations.ZeroMemory(secret);
        }
    }

    /// <summary>
    /// Validates canonical 43-character unpadded base64url encoding of a 32-byte secret and computes its SHA-256 digest.
    /// Returns <see langword="false"/> without throwing for any malformed, overlong, padded, or non-canonical input.
    /// </summary>
    public static bool TryComputeHash(string? rawTicket, int maxTicketLength, out Sha256Digest hash)
    {
        hash = default;
        if (string.IsNullOrEmpty(rawTicket)
            || rawTicket.Length > maxTicketLength
            || rawTicket.Length != CanonicalTicketLength)
        {
            return false;
        }

        ReadOnlySpan<char> span = rawTicket.AsSpan();
        if (span.ContainsAnyExcept(Base64UrlAlphabet))
        {
            return false;
        }

        // 43 base64url chars encode 258 bits for 256 secret bits; the final character's two least-significant bits must be 0
        // so every 32-byte secret has exactly one canonical textual representation.
        int lastValue = Base64UrlAlphabet.IndexOf(span[^1]);
        if (lastValue < 0 || (lastValue & 0b11) != 0)
        {
            return false;
        }

        Span<byte> secret = stackalloc byte[SecretBytes];
        try
        {
            if (!Base64Url.TryDecodeFromChars(span, secret, out int bytesWritten) || bytesWritten != SecretBytes)
            {
                return false;
            }

            hash = ComputeDigestFromSecret(secret);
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

    private static Sha256Digest ComputeDigestFromSecret(ReadOnlySpan<byte> secret)
    {
        Span<byte> input = stackalloc byte[DomainLabel.Length + SecretBytes];
        Span<byte> digest = stackalloc byte[32];
        try
        {
            DomainLabel.CopyTo(input);
            secret.CopyTo(input[DomainLabel.Length..]);
            SHA256.HashData(input, digest);
            return new Sha256Digest(Convert.ToHexStringLower(digest));
        }
        finally
        {
            CryptographicOperations.ZeroMemory(input);
            CryptographicOperations.ZeroMemory(digest);
        }
    }
}
