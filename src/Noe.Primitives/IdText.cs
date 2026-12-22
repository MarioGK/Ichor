using System.Buffers;
using System.Buffers.Binary;
using System.Security.Cryptography;
using System.Text;

namespace Noe.Primitives;

internal enum IdFormat { Opaque, Sandbox, Incarnation, Digest, Git }

// All entry points, including JSON property names, use the same validation and normalization.
internal readonly record struct IdText
{
    private const int StackAllocByteThreshold = 512;

    private static readonly SearchValues<char> SandboxChars =
        SearchValues.Create("abcdefghijklmnopqrstuvwxyz0123456789");

    private static readonly SearchValues<char> HexChars =
        SearchValues.Create("0123456789ABCDEFabcdef");

    private static readonly SearchValues<char> UpperHexChars =
        SearchValues.Create("ABCDEF");

    private readonly string? _value;
    public string Value => _value ?? string.Empty;

    private IdText(string value) => _value = value;

    internal static IdText FromValidated(string value) => new(value);

    public static IdText Require(string value, IdFormat format)
    {
        ArgumentNullException.ThrowIfNull(value);
        return TryParse(value, format, out var text)
            ? text : throw new ArgumentException($"Invalid {format} identifier.", nameof(value));
    }

    public static bool IsValid(ReadOnlySpan<char> value, IdFormat format)
    {
        if (value.IsEmpty)
            return false;

        return format switch
        {
            IdFormat.Sandbox => value.Length <= 63 && !value.ContainsAnyExcept(SandboxChars),
            IdFormat.Incarnation => value.Length == 16 && IsHex(value),
            IdFormat.Digest => value.Length == 64 && IsHex(value),
            IdFormat.Git => value.Length is 40 or 64 && IsHex(value),
            _ => IsOpaque(value),
        };
    }

    public static bool TryParse(string? value, IdFormat format, out IdText result)
    {
        result = default;
        if (value is null || !IsValid(value.AsSpan(), format))
            return false;

        result = new(NormalizeIfHex(value, format));
        return true;
    }

    public static bool TryParse(ReadOnlySpan<char> value, IdFormat format, out IdText result)
    {
        result = default;
        if (!IsValid(value, format))
            return false;

        result = new(MaterializeNormalized(value, format));
        return true;
    }

    private static bool RequiresLowercaseHex(IdFormat format) =>
        format is IdFormat.Incarnation or IdFormat.Digest or IdFormat.Git;

    private static string NormalizeIfHex(string value, IdFormat format)
    {
        if (!RequiresLowercaseHex(format) || !value.AsSpan().ContainsAny(UpperHexChars))
            return value;

        return ToLowerAsciiHex(value.AsSpan());
    }

    private static string MaterializeNormalized(ReadOnlySpan<char> value, IdFormat format)
    {
        if (RequiresLowercaseHex(format) && value.ContainsAny(UpperHexChars))
            return ToLowerAsciiHex(value);

        return value.ToString();
    }

    private static string ToLowerAsciiHex(ReadOnlySpan<char> value)
    {
        // Valid hex identifiers are at most 64 chars (Digest / Git SHA-256).
        Span<char> lower = stackalloc char[value.Length];
        for (int i = 0; i < value.Length; i++)
        {
            char c = value[i];
            lower[i] = c is >= 'A' and <= 'F' ? (char)(c | 0x20) : c;
        }
        return new string(lower);
    }

    private static bool IsHex(ReadOnlySpan<char> value) => !value.ContainsAnyExcept(HexChars);

    public static bool IsOpaque(ReadOnlySpan<char> value)
    {
        if (value.IsEmpty)
            return false;

        for (int i = 0; i < value.Length; i++)
        {
            if (char.IsWhiteSpace(value[i]) || char.IsControl(value[i]))
                return false;
            if (char.IsSurrogate(value[i]))
            {
                if (i + 1 >= value.Length || !char.IsSurrogatePair(value[i], value[i + 1]))
                    return false;
                i++;
            }
        }
        return true;
    }

    internal static readonly Encoding Utf8 = new UTF8Encoding(false, true);

    public static string NewRandomHex(int byteCount)
    {
        ArgumentOutOfRangeException.ThrowIfLessThanOrEqual(byteCount, 0);
        ArgumentOutOfRangeException.ThrowIfGreaterThan(byteCount, 64);
        Span<byte> bytes = stackalloc byte[byteCount];
        RandomNumberGenerator.Fill(bytes);
        return Convert.ToHexStringLower(bytes);
    }

    public static string ComputeSha256Hex(ReadOnlySpan<byte> bytes)
    {
        Span<byte> hash = stackalloc byte[SHA256.HashSizeInBytes];
        SHA256.HashData(bytes, hash);
        return Convert.ToHexStringLower(hash);
    }

    public static string ComputeSha256Hex(string text)
    {
        ArgumentNullException.ThrowIfNull(text);
        int byteCount = Utf8.GetByteCount(text.AsSpan());
        if (byteCount <= StackAllocByteThreshold)
        {
            Span<byte> bytes = stackalloc byte[byteCount];
            int written = Utf8.GetBytes(text.AsSpan(), bytes);
            return ComputeSha256Hex(bytes[..written]);
        }

        byte[] rented = ArrayPool<byte>.Shared.Rent(byteCount);
        try
        {
            int written = Utf8.GetBytes(text.AsSpan(), rented.AsSpan(0, byteCount));
            return ComputeSha256Hex(rented.AsSpan(0, written));
        }
        finally
        {
            ArrayPool<byte>.Shared.Return(rented);
        }
    }

    // A big-endian byte count before each UTF-8 component prevents ambiguous concatenations.
    public static string HashParts(params ReadOnlySpan<string> parts)
    {
        Span<byte> hash = stackalloc byte[SHA256.HashSizeInBytes];
        HashLengthPrefixedSha256(parts, hash);
        return Convert.ToHexStringLower(hash);
    }

    public static void HashLengthPrefixedSha256(ReadOnlySpan<string> parts, Span<byte> destination)
    {
        int totalBytes = 0;
        bool fitsOnStack = true;
        for (int i = 0; i < parts.Length; i++)
        {
            string part = parts[i];
            ArgumentNullException.ThrowIfNull(part);
            int partBytes = Utf8.GetByteCount(part.AsSpan());
            if (partBytes > StackAllocByteThreshold - 4 || totalBytes > StackAllocByteThreshold - 4 - partBytes)
            {
                fitsOnStack = false;
                break;
            }
            totalBytes += 4 + partBytes;
        }

        if (fitsOnStack)
        {
            Span<byte> buffer = stackalloc byte[totalBytes];
            int offset = 0;
            for (int i = 0; i < parts.Length; i++)
            {
                int written = Utf8.GetBytes(parts[i].AsSpan(), buffer[(offset + 4)..]);
                BinaryPrimitives.WriteInt32BigEndian(buffer.Slice(offset, 4), written);
                offset += 4 + written;
            }
            SHA256.HashData(buffer[..offset], destination);
            return;
        }

        using var incremental = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        Span<byte> lengthPrefix = stackalloc byte[4];
        Span<byte> stackChunk = stackalloc byte[StackAllocByteThreshold];
        for (int i = 0; i < parts.Length; i++)
        {
            string part = parts[i];
            ArgumentNullException.ThrowIfNull(part);
            int byteCount = Utf8.GetByteCount(part.AsSpan());
            BinaryPrimitives.WriteInt32BigEndian(lengthPrefix, byteCount);
            incremental.AppendData(lengthPrefix);

            if (byteCount == 0)
                continue;

            if (byteCount <= stackChunk.Length)
            {
                int written = Utf8.GetBytes(part.AsSpan(), stackChunk);
                incremental.AppendData(stackChunk[..written]);
            }
            else
            {
                byte[] rented = ArrayPool<byte>.Shared.Rent(byteCount);
                try
                {
                    int written = Utf8.GetBytes(part.AsSpan(), rented.AsSpan(0, byteCount));
                    incremental.AppendData(rented.AsSpan(0, written));
                }
                finally
                {
                    ArrayPool<byte>.Shared.Return(rented);
                }
            }
        }

        incremental.GetHashAndReset(destination);
    }
}
