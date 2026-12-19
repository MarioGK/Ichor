using System.Diagnostics.CodeAnalysis;
using System.Globalization;

namespace Noe.Web.Sse;

/// <summary>Connection and command identifier helpers (<c>cid</c>, idempotency keys, device ids).</summary>
public static class NoeConnectionIds
{
    public const int MaxLength = 128;

    /// <summary>A fresh identifier (UUIDv7, 32 hex characters).</summary>
    public static string New() => Guid.CreateVersion7().ToString("N", CultureInfo.InvariantCulture);

    /// <summary>1–128 characters of <c>[A-Za-z0-9_.:-]</c>: safe in URLs and HTML attributes unescaped.</summary>
    public static bool IsValid([NotNullWhen(true)] string? cid)
    {
        if (string.IsNullOrEmpty(cid) || cid.Length > MaxLength)
            return false;

        foreach (char c in cid)
        {
            if (!(char.IsAsciiLetterOrDigit(c) || c is '-' or '_' or '.' or ':'))
                return false;
        }

        return true;
    }
}
