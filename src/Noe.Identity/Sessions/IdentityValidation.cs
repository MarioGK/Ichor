using System.Buffers;
using System.Security.Cryptography;
using System.Text;
using Noe.Primitives;

namespace Noe.Identity.Sessions;

/// <summary>Input rules for user-visible identity fields. Rejects rather than repairs anything ambiguous.</summary>
internal static class IdentityValidation
{
    public const int MaxDisplayNameLength = 64;
    public const int MaxWorkspaceNameLength = 80;
    public const int MaxDeviceIdLength = 128;
    public const int MaxPassphraseLength = 1024;

    private static readonly string[] AvatarPalette =
    [
        "#7c5cff", "#ff6b6b", "#2ec4b6", "#ffb703", "#3a86ff", "#f15bb5", "#80ed99", "#fb8500",
    ];

    /// <summary>2–32 chars of <c>[a-z0-9_-]</c>, starting with a letter or digit; folded to lower case.</summary>
    public static bool TryNormalizeHandle(string? value, out string handle)
    {
        handle = string.Empty;
        if (value is null)
            return false;

        var trimmed = value.Trim().ToLowerInvariant();
        if (trimmed.Length is < 2 or > 32 || !char.IsAsciiLetterOrDigit(trimmed[0]))
            return false;

        foreach (char c in trimmed)
        {
            if (!char.IsAsciiLetterLower(c) && !char.IsAsciiDigit(c) && c is not '_' and not '-')
                return false;
        }

        handle = trimmed;
        return true;
    }

    /// <summary>Trimmed, 1..<paramref name="maxLength"/> chars, no control, bidi-override or unpaired surrogate characters.</summary>
    public static bool TryNormalizeLabel(string? value, int maxLength, out string label)
    {
        label = string.Empty;
        if (value is null)
            return false;

        var trimmed = value.Trim();
        if (trimmed.Length == 0 || trimmed.Length > maxLength || !IsWellFormed(trimmed))
            return false;

        foreach (char c in trimmed)
        {
            if (char.IsControl(c) || IsBidiControl(c))
                return false;
        }

        label = trimmed;
        return true;
    }

    /// <summary><c>#rrggbb</c>, folded to lower case.</summary>
    public static bool TryNormalizeAccent(string? value, out string accent)
    {
        accent = string.Empty;
        if (value is not { Length: 7 } candidate || candidate[0] != '#' || candidate.AsSpan(1).ContainsAnyExcept("0123456789abcdefABCDEF"))
            return false;

        accent = candidate.ToLowerInvariant();
        return true;
    }

    /// <summary>Opaque client device identifier: 1–128 chars, no whitespace, control or unpaired surrogate characters.</summary>
    public static bool IsValidDeviceId(string? value)
    {
        if (string.IsNullOrEmpty(value) || value.Length > MaxDeviceIdLength || !IsWellFormed(value))
            return false;

        foreach (char c in value)
        {
            if (char.IsWhiteSpace(c) || char.IsControl(c))
                return false;
        }

        return true;
    }

    public static bool IsAcceptablePassphrase(ReadOnlySpan<char> passphrase, int minLength) =>
        passphrase.Length >= minLength
        && passphrase.Length <= MaxPassphraseLength
        && !passphrase.IsWhiteSpace()
        && IsWellFormed(passphrase);

    public static string AvatarAccentFor(UserId user)
    {
        string value = user.Value;
        Span<byte> hash = stackalloc byte[SHA256.HashSizeInBytes];
        int maxByteCount = Encoding.UTF8.GetMaxByteCount(value.Length);
        if (maxByteCount <= 256)
        {
            Span<byte> buffer = stackalloc byte[maxByteCount];
            int written = Encoding.UTF8.GetBytes(value, buffer);
            SHA256.HashData(buffer[..written], hash);
        }
        else
        {
            byte[] rented = ArrayPool<byte>.Shared.Rent(maxByteCount);
            try
            {
                int written = Encoding.UTF8.GetBytes(value, rented);
                SHA256.HashData(rented.AsSpan(0, written), hash);
            }
            finally
            {
                ArrayPool<byte>.Shared.Return(rented);
            }
        }

        return AvatarPalette[hash[0] % AvatarPalette.Length];
    }

    private static bool IsWellFormed(ReadOnlySpan<char> value)
    {
        for (int i = 0; i < value.Length; i++)
        {
            if (char.IsHighSurrogate(value[i]))
            {
                if (i + 1 >= value.Length || !char.IsLowSurrogate(value[i + 1]))
                    return false;
                i++;
            }
            else if (char.IsLowSurrogate(value[i]))
            {
                return false;
            }
        }

        return true;
    }

    // Trojan-Source style reordering characters would let a display name impersonate another member.
    private static bool IsBidiControl(char c) =>
        c is >= '\u202A' and <= '\u202E' or >= '\u2066' and <= '\u2069' or '\u200E' or '\u200F' or '\u061C';
}
