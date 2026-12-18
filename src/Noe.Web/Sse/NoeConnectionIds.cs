using System.Diagnostics.CodeAnalysis;
using System.Globalization;

namespace Noe.Web.Sse;

/// <summary>Tab connection ids (<c>cid</c>) and the canonical <c>/sse/app</c> URL.</summary>
public static class NoeConnectionIds
{
    public const int MaxLength = 128;

    /// <summary>A fresh connection id (UUIDv7, 32 hex characters).</summary>
    public static string New() => Guid.CreateVersion7().ToString("N", CultureInfo.InvariantCulture);

    /// <summary>1–128 characters of <c>[A-Za-z0-9_.:-]</c>: safe in URLs, attributes and Datastar expressions unescaped.</summary>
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

    /// <summary>
    /// The one URL used by both <c>data-init</c> and <c>data-on:noe-reconnect__window</c>: Datastar 1.0.5's
    /// <c>requestCancellation: "auto"</c> keys in-flight requests by exact URL string (F01), so the two must match
    /// byte for byte. <paramref name="rev"/> only matters when the server has neither <c>Last-Event-ID</c> nor a
    /// retained cursor for <paramref name="cid"/>.
    /// </summary>
    public static string AppStreamUrl(string cid, long rev)
    {
        if (!IsValid(cid))
            throw new ArgumentException("Invalid connection id.", nameof(cid));

        return string.Create(CultureInfo.InvariantCulture, $"/sse/app?cid={cid}&rev={Math.Max(0, rev)}");
    }
}
