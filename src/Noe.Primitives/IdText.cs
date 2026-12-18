using System.Buffers.Binary;
using System.Security.Cryptography;
using System.Text;

namespace Noe.Primitives;

internal enum IdFormat { Opaque, Sandbox, Incarnation, Digest, Git }

// All entry points, including JSON property names, use the same validation and normalization.
internal readonly record struct IdText
{
    private readonly string? _value;
    public string Value => _value ?? string.Empty;

    private IdText(string value) => _value = value;

    public static IdText Require(string value, IdFormat format)
    {
        ArgumentNullException.ThrowIfNull(value);
        return TryParse(value, format, out var text)
            ? text : throw new ArgumentException($"Invalid {format} identifier.", nameof(value));
    }

    public static bool TryParse(string? value, IdFormat format, out IdText result)
    {
        result = default;
        if (string.IsNullOrEmpty(value))
            return false;

        var valid = format switch
        {
            IdFormat.Sandbox => value.Length <= 63 && !value.AsSpan().ContainsAnyExcept("abcdefghijklmnopqrstuvwxyz0123456789"),
            IdFormat.Incarnation => value.Length == 16 && IsHex(value),
            IdFormat.Digest => value.Length == 64 && IsHex(value),
            IdFormat.Git => value.Length is 40 or 64 && IsHex(value),
            _ => IsOpaque(value)
        };
        if (!valid)
            return false;

        result = new(format is IdFormat.Incarnation or IdFormat.Digest or IdFormat.Git
            ? value.ToLowerInvariant() : value);
        return true;
    }

    private static bool IsHex(string value) => !value.AsSpan().ContainsAnyExcept("0123456789ABCDEFabcdef");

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

    // A big-endian byte count before each UTF-8 component prevents ambiguous concatenations.
    public static string HashParts(params string[] parts)
    {
        using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        Span<byte> length = stackalloc byte[4];
        foreach (string part in parts)
        {
            byte[] bytes = Utf8.GetBytes(part);
            BinaryPrimitives.WriteInt32BigEndian(length, bytes.Length);
            hash.AppendData(length);
            hash.AppendData(bytes);
        }
        return Convert.ToHexStringLower(hash.GetHashAndReset());
    }
}
