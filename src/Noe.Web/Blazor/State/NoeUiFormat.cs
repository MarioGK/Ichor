using System.Globalization;

namespace Noe.Web.Blazor.State;

/// <summary>Small, allocation-light display helpers shared by the Blazor components.</summary>
public static class NoeUiFormat
{
    public static string Monogram(string? name)
    {
        var parts = (name ?? string.Empty).Split([' ', '-', '_', '.'], StringSplitOptions.RemoveEmptyEntries);
        return parts.Length switch
        {
            0 => "?",
            1 => parts[0][..Math.Min(2, parts[0].Length)].ToUpperInvariant(),
            _ => string.Concat(char.ToUpperInvariant(parts[0][0]), char.ToUpperInvariant(parts[1][0]))
        };
    }

    /// <summary>
    /// Returns a safe <c>#rrggbb</c> project accent or the theme accent. Violet / lavender hues (270–330°) are banned by
    /// the design system and fall back to the theme accent.
    /// </summary>
    public static string SafeAccent(string? accent)
    {
        if (accent is not { Length: 7 } || accent[0] != '#' || accent.AsSpan(1).ContainsAnyExcept("0123456789abcdefABCDEF"))
            return "var(--noe-accent)";

        return IsBannedViolet(accent.AsSpan(1)) ? "var(--noe-accent)" : accent.ToLowerInvariant();
    }

    /// <summary>
    /// True when a <c>rrggbb</c> color is a chromatic violet / lavender: OKLCH hue 270–330° with chroma above 0.03
    /// (the design system bans these; neutral greys and the #3d9cff / #0960bd blues, hue ≈ 255°, are allowed).
    /// </summary>
    public static bool IsBannedViolet(ReadOnlySpan<char> rrggbb)
    {
        if (rrggbb.Length != 6 || rrggbb.ContainsAnyExcept("0123456789abcdefABCDEF"))
            return false;

        var (chroma, hue) = Oklch(
            int.Parse(rrggbb[..2], NumberStyles.HexNumber, CultureInfo.InvariantCulture),
            int.Parse(rrggbb[2..4], NumberStyles.HexNumber, CultureInfo.InvariantCulture),
            int.Parse(rrggbb[4..], NumberStyles.HexNumber, CultureInfo.InvariantCulture));
        return chroma > 0.03 && hue is >= 270 and <= 330;
    }

    private static (double Chroma, double Hue) Oklch(int red, int green, int blue)
    {
        static double Linear(int channel)
        {
            var c = channel / 255d;
            return c <= 0.04045 ? c / 12.92 : Math.Pow((c + 0.055) / 1.055, 2.4);
        }

        double r = Linear(red), g = Linear(green), b = Linear(blue);
        var l = Math.Cbrt((0.4122214708 * r) + (0.5363325363 * g) + (0.0514459929 * b));
        var m = Math.Cbrt((0.2119034982 * r) + (0.6806995451 * g) + (0.1073969566 * b));
        var s = Math.Cbrt((0.0883024619 * r) + (0.2817188376 * g) + (0.6299787005 * b));
        var labA = (1.9779984951 * l) - (2.4285922050 * m) + (0.4505937099 * s);
        var labB = (0.0259040371 * l) + (0.7827717662 * m) - (0.8086757660 * s);
        var hue = Math.Atan2(labB, labA) * 180 / Math.PI;
        return (Math.Sqrt((labA * labA) + (labB * labB)), hue < 0 ? hue + 360 : hue);
    }

    public static string Relative(DateTimeOffset at, DateTimeOffset now)
    {
        var span = now - at;
        if (span < TimeSpan.FromSeconds(45))
            return "just now";
        if (span < TimeSpan.FromMinutes(60))
            return string.Create(CultureInfo.InvariantCulture, $"{(int)span.TotalMinutes}m ago");
        if (span < TimeSpan.FromHours(24))
            return string.Create(CultureInfo.InvariantCulture, $"{(int)span.TotalHours}h ago");
        return at.ToString("MMM d", CultureInfo.InvariantCulture);
    }

    public static string Bytes(long bytes) => bytes switch
    {
        < 1024 => string.Create(CultureInfo.InvariantCulture, $"{bytes} B"),
        < 1024 * 1024 => string.Create(CultureInfo.InvariantCulture, $"{bytes / 1024d:0.#} KB"),
        _ => string.Create(CultureInfo.InvariantCulture, $"{bytes / (1024d * 1024d):0.#} MB")
    };

    public static string TierLabel(Noe.Contracts.Ui.VoiceInputTier tier) => tier switch
    {
        Noe.Contracts.Ui.VoiceInputTier.ModelAudio => "Model Audio",
        Noe.Contracts.Ui.VoiceInputTier.BrowserStt => "Browser STT",
        Noe.Contracts.Ui.VoiceInputTier.HomeLabSttProxy => "HomeLab Proxy",
        _ => "Voice unavailable"
    };

    public static string TierToken(Noe.Contracts.Ui.VoiceInputTier tier) => tier switch
    {
        Noe.Contracts.Ui.VoiceInputTier.ModelAudio => "model-audio",
        Noe.Contracts.Ui.VoiceInputTier.BrowserStt => "browser-stt",
        Noe.Contracts.Ui.VoiceInputTier.HomeLabSttProxy => "homelab-proxy",
        _ => "unavailable"
    };

    public static string ShortSha(string? sha) => string.IsNullOrEmpty(sha) ? string.Empty : sha[..Math.Min(7, sha.Length)];
}
