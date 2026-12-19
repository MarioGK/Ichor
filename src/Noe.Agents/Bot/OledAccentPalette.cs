using System.Security.Cryptography;
using System.Text;
using Noe.Primitives;

namespace Noe.Agents.Bot;

/// <summary>
/// The 10 vibrant assignable OLED accent tokens defined in <c>src/Noe.Web/wwwroot/css/tokens.css</c>.
/// </summary>
public sealed record OledAccentEntry(string Token, string Hex, string ContrastHex);

public static class OledAccentPalette
{
    public static IReadOnlyList<OledAccentEntry> All { get; } =
    [
        new("--noe-accent-cobalt", "#588bff", "#000000"),
        new("--noe-accent-blue", "#3d9cff", "#000000"),
        new("--noe-accent-cyan", "#22d3ee", "#000000"),
        new("--noe-accent-mint", "#2ee59d", "#000000"),
        new("--noe-accent-lime", "#a3e635", "#000000"),
        new("--noe-accent-yellow", "#ffe14d", "#000000"),
        new("--noe-accent-orange", "#ff8a3d", "#000000"),
        new("--noe-accent-red", "#ff4f5e", "#000000"),
        new("--noe-accent-pink", "#ff3ea5", "#000000"),
        new("--noe-accent-coral", "#ff795f", "#000000"),
    ];

    private static readonly Dictionary<string, OledAccentEntry> ByToken =
        All.ToDictionary(entry => entry.Token, StringComparer.OrdinalIgnoreCase);

    private static readonly Dictionary<string, OledAccentEntry> ByHex =
        All.ToDictionary(entry => entry.Hex, StringComparer.OrdinalIgnoreCase);

    /// <summary>
    /// Deterministically maps a <see cref="ProjectId"/> to one of the 10 OLED accent tokens.
    /// </summary>
    public static string ForProject(ProjectId projectId)
    {
        ArgumentException.ThrowIfNullOrEmpty(projectId.Value);
        var hash = SHA256.HashData(Encoding.UTF8.GetBytes(projectId.Value));
        var index = BitConverter.ToUInt32(hash, 0) % (uint)All.Count;
        return All[(int)index].Token;
    }

    /// <summary>
    /// Resolves a token name (<c>--noe-accent-cobalt</c>) or hex color (<c>#588bff</c>) to its canonical palette entry.
    /// </summary>
    public static bool TryResolve(string? accentToken, out OledAccentEntry? entry)
    {
        entry = null;
        if (string.IsNullOrWhiteSpace(accentToken))
            return false;

        // Keep existing assignments usable without returning retired tokens to new callers.
        var trimmed = accentToken.Trim();
        trimmed = trimmed.ToLowerInvariant() switch
        {
            "violet" or "--noe-accent-violet" or "#7c5cff" or "#5e3be0" => "--noe-accent-cobalt",
            "fuchsia" or "--noe-accent-fuchsia" or "#e879f9" or "#9619a3" => "--noe-accent-coral",
            _ => trimmed
        };
        return ByToken.TryGetValue(trimmed, out entry) || ByHex.TryGetValue(trimmed, out entry);
    }

    public static bool IsValid(string? accentToken) => TryResolve(accentToken, out _);

    /// <summary>
    /// Returns the canonical token name for an explicit palette token/hex, or falls back deterministically
    /// to <see cref="ForProject"/> when omitted. Returns <c>false</c> when a non-empty value is not in the palette.
    /// </summary>
    public static bool TryNormalizeOrDefault(ProjectId projectId, string? accentToken, out string normalizedToken)
    {
        if (string.IsNullOrWhiteSpace(accentToken))
        {
            normalizedToken = ForProject(projectId);
            return true;
        }

        if (TryResolve(accentToken, out var entry) && entry is not null)
        {
            normalizedToken = entry.Token;
            return true;
        }

        normalizedToken = string.Empty;
        return false;
    }
}
