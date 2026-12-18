using System.Buffers.Binary;
using System.Buffers.Text;
using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using Noe.Primitives;

namespace Noe.Identity.Shares;

internal readonly record struct ParsedShareToken(
    ShareSnapshotId SnapshotId,
    int Version,
    long ExpiresAtMs,
    byte[] Nonce,
    byte[] Mac,
    Sha256Digest TokenDigest);

/// <summary>
/// Encodes, signs, parses, and constant-time verifies HMAC-SHA256 share capability tokens.
/// Token format: <c>snap_&lt;snapshotId&gt;.&lt;version&gt;.&lt;expiresAtMs&gt;.&lt;nonceB64Url&gt;.&lt;macB64Url&gt;</c>.
/// </summary>
internal static class ShareSnapshotTokenCodec
{
    public const string TokenPrefix = "snap_";
    public const int NonceSizeBytes = 32;
    public const int MacSizeBytes = 32;
    public const int MinKeySizeBytes = 32;
    private const int CanonicalBase64UrlLength32 = 43; // ceil(32 * 4 / 3) without padding
    private static readonly byte[] DomainTag = "Noe.ShareSnapshot.Token.v1"u8.ToArray();

    public static (string Token, Sha256Digest TokenDigest) Issue(
        ReadOnlySpan<byte> signingKey,
        ShareSnapshotId snapshotId,
        WorkspaceId workspaceId,
        Sha256Digest contentDigest,
        int version,
        DateTimeOffset expiresAt)
    {
        if (signingKey.Length < MinKeySizeBytes)
        {
            throw new CryptographicException($"Share signing key must be at least {MinKeySizeBytes} bytes.");
        }

        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(version);

        long expiresAtMs = expiresAt.ToUnixTimeMilliseconds();
        Span<byte> nonce = stackalloc byte[NonceSizeBytes];
        Span<byte> mac = stackalloc byte[MacSizeBytes];

        try
        {
            RandomNumberGenerator.Fill(nonce);
            ComputeMac(signingKey, snapshotId, workspaceId, contentDigest, version, nonce, expiresAtMs, mac);

            string nonceEncoded = Base64Url.EncodeToString(nonce);
            string macEncoded = Base64Url.EncodeToString(mac);

            string token = string.Create(
                CultureInfo.InvariantCulture,
                $"{TokenPrefix}{snapshotId.Value}.{version}.{expiresAtMs}.{nonceEncoded}.{macEncoded}");

            Sha256Digest tokenDigest = ComputeTokenDigest(token);
            return (token, tokenDigest);
        }
        finally
        {
            CryptographicOperations.ZeroMemory(nonce);
            CryptographicOperations.ZeroMemory(mac);
        }
    }

    public static bool TryParse(string? token, int maxTokenLength, out ParsedShareToken parsed)
    {
        parsed = default;
        if (string.IsNullOrEmpty(token) || token.Length > maxTokenLength)
        {
            return false;
        }

        if (!token.StartsWith(TokenPrefix, StringComparison.Ordinal))
        {
            return false;
        }

        ReadOnlySpan<char> body = token.AsSpan(TokenPrefix.Length);
        Span<Range> segments = stackalloc Range[6];
        int count = body.Split(segments, '.');
        if (count != 5)
        {
            return false;
        }

        ReadOnlySpan<char> snapshotSpan = body[segments[0]];
        ReadOnlySpan<char> versionSpan = body[segments[1]];
        ReadOnlySpan<char> expiresSpan = body[segments[2]];
        ReadOnlySpan<char> nonceSpan = body[segments[3]];
        ReadOnlySpan<char> macSpan = body[segments[4]];

        if (!ShareSnapshotId.TryParse(snapshotSpan, out var snapshotId))
        {
            return false;
        }

        if (!int.TryParse(versionSpan, NumberStyles.None, CultureInfo.InvariantCulture, out int version) || version <= 0)
        {
            return false;
        }

        if (!long.TryParse(expiresSpan, NumberStyles.AllowLeadingSign, CultureInfo.InvariantCulture, out long expiresAtMs))
        {
            return false;
        }

        // Canonical format guard for expiresAtMs (reject "+123", "00123", "-0", etc.)
        if (!expiresSpan.SequenceEqual(expiresAtMs.ToString(CultureInfo.InvariantCulture)))
        {
            return false;
        }

        if (nonceSpan.Length != CanonicalBase64UrlLength32 || macSpan.Length != CanonicalBase64UrlLength32)
        {
            return false;
        }

        byte[] nonce = new byte[NonceSizeBytes];
        byte[] mac = new byte[MacSizeBytes];
        if (!TryDecodeCanonical32(nonceSpan, nonce) || !TryDecodeCanonical32(macSpan, mac))
        {
            return false;
        }

        Sha256Digest tokenDigest = ComputeTokenDigest(token);
        parsed = new ParsedShareToken(snapshotId, version, expiresAtMs, nonce, mac, tokenDigest);
        return true;
    }

    private static bool TryDecodeCanonical32(ReadOnlySpan<char> encoded, Span<byte> destination)
    {
        if (encoded.Length != CanonicalBase64UrlLength32 || !Base64Url.IsValid(encoded))
        {
            return false;
        }

        try
        {
            if (!Base64Url.TryDecodeFromChars(encoded, destination, out int written) || written != 32)
            {
                return false;
            }

            Span<char> roundTrip = stackalloc char[CanonicalBase64UrlLength32];
            if (!Base64Url.TryEncodeToChars(destination, roundTrip, out int charsWritten) ||
                charsWritten != CanonicalBase64UrlLength32)
            {
                return false;
            }

            return encoded.SequenceEqual(roundTrip);
        }
        catch (FormatException)
        {
            return false;
        }
    }

    public static bool VerifyMac(
        ReadOnlySpan<byte> signingKey,
        ShareSnapshotId snapshotId,
        WorkspaceId workspaceId,
        Sha256Digest contentDigest,
        int version,
        ReadOnlySpan<byte> nonce,
        long expiresAtMs,
        ReadOnlySpan<byte> providedMac)
    {
        if (signingKey.Length < MinKeySizeBytes ||
            nonce.Length != NonceSizeBytes ||
            providedMac.Length != MacSizeBytes)
        {
            return false;
        }

        Span<byte> expectedMac = stackalloc byte[MacSizeBytes];
        try
        {
            ComputeMac(signingKey, snapshotId, workspaceId, contentDigest, version, nonce, expiresAtMs, expectedMac);
            return CryptographicOperations.FixedTimeEquals(expectedMac, providedMac);
        }
        finally
        {
            CryptographicOperations.ZeroMemory(expectedMac);
        }
    }

    public static bool VerifyDigest(Sha256Digest storedDigest, Sha256Digest presentedDigest)
    {
        Span<byte> storedBytes = stackalloc byte[32];
        Span<byte> presentedBytes = stackalloc byte[32];

        try
        {
            bool a = Convert.FromHexString(storedDigest.Value, storedBytes, out _, out int storedWritten) == System.Buffers.OperationStatus.Done
                && storedWritten == 32;
            bool b = Convert.FromHexString(presentedDigest.Value, presentedBytes, out _, out int presentedWritten) == System.Buffers.OperationStatus.Done
                && presentedWritten == 32;

            bool eq = CryptographicOperations.FixedTimeEquals(storedBytes, presentedBytes);
            return a & b & eq;
        }
        finally
        {
            CryptographicOperations.ZeroMemory(storedBytes);
            CryptographicOperations.ZeroMemory(presentedBytes);
        }
    }

    public static Sha256Digest ComputeTokenDigest(string token) => Sha256Digest.Compute(token);

    private static void ComputeMac(
        ReadOnlySpan<byte> signingKey,
        ShareSnapshotId snapshotId,
        WorkspaceId workspaceId,
        Sha256Digest contentDigest,
        int version,
        ReadOnlySpan<byte> nonce,
        long expiresAtMs,
        Span<byte> destination)
    {
        using var hmac = IncrementalHash.CreateHMAC(HashAlgorithmName.SHA256, signingKey);
        AppendLengthPrefixed(hmac, DomainTag);
        AppendLengthPrefixed(hmac, snapshotId.Value);
        AppendLengthPrefixed(hmac, workspaceId.Value);
        AppendLengthPrefixed(hmac, contentDigest.Value);

        Span<byte> intBuf = stackalloc byte[sizeof(int)];
        BinaryPrimitives.WriteInt32BigEndian(intBuf, version);
        hmac.AppendData(intBuf);

        AppendLengthPrefixed(hmac, nonce);

        Span<byte> longBuf = stackalloc byte[sizeof(long)];
        BinaryPrimitives.WriteInt64BigEndian(longBuf, expiresAtMs);
        hmac.AppendData(longBuf);

        hmac.GetHashAndReset(destination);
    }

    private static void AppendLengthPrefixed(IncrementalHash hash, ReadOnlySpan<byte> data)
    {
        Span<byte> len = stackalloc byte[sizeof(int)];
        BinaryPrimitives.WriteInt32BigEndian(len, data.Length);
        hash.AppendData(len);
        hash.AppendData(data);
    }

    private static void AppendLengthPrefixed(IncrementalHash hash, string text)
    {
        int byteCount = Encoding.UTF8.GetByteCount(text);
        if (byteCount <= 256)
        {
            Span<byte> buffer = stackalloc byte[byteCount];
            Encoding.UTF8.GetBytes(text, buffer);
            AppendLengthPrefixed(hash, buffer);
            return;
        }

        byte[] rented = Encoding.UTF8.GetBytes(text);
        AppendLengthPrefixed(hash, rented);
    }
}
