using System.Globalization;
using System.Text;
using System.Text.RegularExpressions;

namespace Noe.Web.Components.Models;

public static partial class NoeDisplayHelpers
{
    public static string? JoinClasses(params string?[] classes)
    {
        StringBuilder? sb = null;
        string? first = null;

        foreach (var item in classes)
        {
            if (string.IsNullOrWhiteSpace(item))
            {
                continue;
            }

            var trimmed = item.Trim();
            if (first is null)
            {
                first = trimmed;
                continue;
            }

            sb ??= new StringBuilder(first);
            sb.Append(' ').Append(trimmed);
        }

        return sb?.ToString() ?? first;
    }

    public static string StatusKey(NoeBotStatus status) => status switch
    {
        NoeBotStatus.Working => "working",
        NoeBotStatus.Waiting => "waiting",
        NoeBotStatus.Failed => "failed",
        _ => "idle"
    };

    public static string StatusLabel(NoeBotStatus status) => status switch
    {
        NoeBotStatus.Working => "Working",
        NoeBotStatus.Waiting => "Waiting",
        NoeBotStatus.Failed => "Failed",
        _ => "Idle"
    };

    public static string SpecialistKey(NoeSpecialistRole role) => role switch
    {
        NoeSpecialistRole.Pm => "pm",
        NoeSpecialistRole.Coding => "coding",
        NoeSpecialistRole.Qa => "qa",
        _ => "review"
    };

    public static string SpecialistLabel(NoeSpecialistRole role) => role switch
    {
        NoeSpecialistRole.Pm => "PM",
        NoeSpecialistRole.Coding => "Coding",
        NoeSpecialistRole.Qa => "QA",
        _ => "Review"
    };

    public static string SpecialistIcon(NoeSpecialistRole role) => role switch
    {
        NoeSpecialistRole.Pm => "layers",
        NoeSpecialistRole.Coding => "file-code",
        NoeSpecialistRole.Qa => "check-circle",
        _ => "eye"
    };

    public static string? NormalizeHexColor(string? hex)
    {
        if (string.IsNullOrWhiteSpace(hex))
        {
            return null;
        }

        var trimmed = hex.Trim();
        if (!HexColorRegex().IsMatch(trimmed))
        {
            return null;
        }

        if (trimmed.Length == 4)
        {
            return string.Create(7, trimmed, static (span, src) =>
            {
                span[0] = '#';
                span[1] = char.ToLowerInvariant(src[1]);
                span[2] = char.ToLowerInvariant(src[1]);
                span[3] = char.ToLowerInvariant(src[2]);
                span[4] = char.ToLowerInvariant(src[2]);
                span[5] = char.ToLowerInvariant(src[3]);
                span[6] = char.ToLowerInvariant(src[3]);
            });
        }

        return trimmed.ToLowerInvariant();
    }

    public static string AccentContrast(string hex)
    {
        var normalized = NormalizeHexColor(hex);
        if (normalized is null)
        {
            return "#000000";
        }

        var r = Linearize(int.Parse(normalized.AsSpan(1, 2), NumberStyles.HexNumber, CultureInfo.InvariantCulture) / 255.0);
        var g = Linearize(int.Parse(normalized.AsSpan(3, 2), NumberStyles.HexNumber, CultureInfo.InvariantCulture) / 255.0);
        var b = Linearize(int.Parse(normalized.AsSpan(5, 2), NumberStyles.HexNumber, CultureInfo.InvariantCulture) / 255.0);
        var luminance = (0.2126 * r) + (0.7152 * g) + (0.0722 * b);

        var contrastWithBlack = (luminance + 0.05) / 0.05;
        var contrastWithWhite = 1.05 / (luminance + 0.05);
        return contrastWithBlack >= contrastWithWhite ? "#000000" : "#ffffff";
    }

    public static string? BuildAccentStyle(string? accentHex, string? contrastHex = null)
    {
        var normalizedAccent = NormalizeHexColor(accentHex);
        if (normalizedAccent is null)
        {
            return null;
        }

        if (normalizedAccent == "#3d9cff" && contrastHex is null)
        {
            return "--noe-accent:var(--noe-accent-blue, #3d9cff);--noe-accent-contrast:var(--noe-accent-blue-contrast, #000000)";
        }

        var normalizedContrast = NormalizeHexColor(contrastHex) ?? AccentContrast(normalizedAccent);
        return $"--noe-accent:{normalizedAccent};--noe-accent-contrast:{normalizedContrast}";
    }

    public static string? SanitizeUrl(string? url)
    {
        if (string.IsNullOrWhiteSpace(url))
        {
            return null;
        }

        var trimmed = url.Trim();
        if (HasControlCharOrBackslash(trimmed))
        {
            return null;
        }

        if (trimmed.StartsWith('/') && !trimmed.StartsWith("//", StringComparison.Ordinal))
        {
            return trimmed;
        }

        if (trimmed.StartsWith('#') ||
            trimmed.StartsWith('?') ||
            trimmed.StartsWith("./", StringComparison.Ordinal) ||
            trimmed.StartsWith("../", StringComparison.Ordinal))
        {
            return trimmed;
        }

        if (Uri.TryCreate(trimmed, UriKind.Absolute, out var uri) &&
            (string.Equals(uri.Scheme, Uri.UriSchemeHttp, StringComparison.OrdinalIgnoreCase) ||
             string.Equals(uri.Scheme, Uri.UriSchemeHttps, StringComparison.OrdinalIgnoreCase) ||
             string.Equals(uri.Scheme, "mailto", StringComparison.OrdinalIgnoreCase)))
        {
            return trimmed;
        }

        return null;
    }

    public static string EscapeJsSingleQuoted(string value) =>
        value
            .Replace("\\", "\\\\", StringComparison.Ordinal)
            .Replace("'", "\\'", StringComparison.Ordinal)
            .Replace("\r", string.Empty, StringComparison.Ordinal)
            .Replace("\n", string.Empty, StringComparison.Ordinal);

    public static string BuildDatastarAction(string verb, string? path, string? options = null)
    {
        var safePath = SanitizeActionPath(path);
        if (safePath is null)
        {
            return string.Empty;
        }

        var escaped = EscapeJsSingleQuoted(safePath);
        return string.IsNullOrWhiteSpace(options)
            ? $"@{verb}('{escaped}')"
            : $"@{verb}('{escaped}', {options})";
    }

    public static string? SanitizeActionPath(string? path)
    {
        if (string.IsNullOrWhiteSpace(path))
        {
            return null;
        }

        var trimmed = path.Trim();
        if (!trimmed.StartsWith('/') || trimmed.StartsWith("//", StringComparison.Ordinal) || HasControlCharOrBackslash(trimmed))
        {
            return null;
        }

        return trimmed;
    }

    public static string FormatTokens(long tokens)
    {
        if (tokens < 0)
        {
            tokens = 0;
        }

        return tokens switch
        {
            >= 1_000_000 => $"{(tokens / 1_000_000.0).ToString("0.0", CultureInfo.InvariantCulture)}M",
            >= 10_000 => $"{(tokens / 1_000.0).ToString("0.0", CultureInfo.InvariantCulture)}k",
            _ => tokens.ToString("N0", CultureInfo.InvariantCulture)
        };
    }

    public static string FormatUsd(decimal amount)
    {
        var abs = Math.Abs(amount);
        var sign = amount < 0 ? "-" : string.Empty;
        if (abs == 0m)
        {
            return "$0.00";
        }

        return abs < 1m
            ? $"{sign}${abs.ToString("0.000", CultureInfo.InvariantCulture)}"
            : $"{sign}${abs.ToString("0.00", CultureInfo.InvariantCulture)}";
    }

    public static string FormatDuration(TimeSpan duration)
    {
        if (duration < TimeSpan.Zero)
        {
            duration = TimeSpan.Zero;
        }

        if (duration.TotalSeconds < 1)
        {
            return $"{Math.Round(duration.TotalMilliseconds).ToString("0", CultureInfo.InvariantCulture)}ms";
        }

        if (duration.TotalMinutes < 1)
        {
            return $"{duration.TotalSeconds.ToString("0.0", CultureInfo.InvariantCulture)}s";
        }

        var mins = (int)duration.TotalMinutes;
        var secs = duration.Seconds;
        return $"{mins.ToString(CultureInfo.InvariantCulture)}m {secs.ToString(CultureInfo.InvariantCulture)}s";
    }

    public static string ShortSha(string? sha, int length = 7)
    {
        if (string.IsNullOrWhiteSpace(sha))
        {
            return string.Empty;
        }

        var trimmed = sha.Trim();
        return trimmed.Length <= length ? trimmed : trimmed[..length];
    }

    public static string GetInitials(string? label, string? explicitInitials = null)
    {
        if (!string.IsNullOrWhiteSpace(explicitInitials))
        {
            var cleaned = explicitInitials.Trim();
            return cleaned.Length > 3 ? cleaned[..3].ToUpperInvariant() : cleaned.ToUpperInvariant();
        }

        if (string.IsNullOrWhiteSpace(label))
        {
            return "?";
        }

        var parts = label.TrimStart().TrimStart('@').Split([' ', '-', '_', '.'], StringSplitOptions.RemoveEmptyEntries);
        if (parts.Length == 0)
        {
            return "?";
        }

        if (parts.Length == 1)
        {
            var word = parts[0];
            return word.Length == 1
                ? word.ToUpperInvariant()
                : word[..2].ToUpperInvariant();
        }

        return string.Concat(char.ToUpperInvariant(parts[0][0]), char.ToUpperInvariant(parts[1][0]));
    }

    private static bool HasControlCharOrBackslash(string value)
    {
        foreach (var ch in value)
        {
            if (char.IsControl(ch) || ch == '\\')
            {
                return true;
            }
        }

        return false;
    }

    private static double Linearize(double channel) =>
        channel <= 0.04045
            ? channel / 12.92
            : Math.Pow((channel + 0.055) / 1.055, 2.4);

    [GeneratedRegex(@"^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$")]
    private static partial Regex HexColorRegex();
}
