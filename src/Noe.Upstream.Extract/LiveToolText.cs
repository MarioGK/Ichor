// Ported from CodeAlta (089bd434, BSD-2-Clause), Copyright (c) Alexandre Mutel.

using System.Text;

namespace Noe.Upstream.Extract;

/// <summary>
/// UTF-8-safe output truncation, head/tail clipping, sentence extraction, and identifier tokenization
/// utilities extracted from CodeAlta's LiveTool surface (plus <c>TruncateUtf8OnLineBoundary</c> called by
/// <c>CodeModeDiscovery</c>).
/// </summary>
public static class LiveToolText
{
    /// <summary>Default marker inserted between kept head and tail slices in <see cref="ClipHeadTailUtf8"/>.</summary>
    public const string DefaultClipMarker = "\n… [truncated] …\n";

    /// <summary>
    /// Truncates <paramref name="text"/> to at most <paramref name="maxBytes"/> UTF-8 bytes without splitting
    /// a multi-byte UTF-8 sequence or UTF-16 surrogate pair.
    /// </summary>
    public static string TruncateUtf8Bytes(string text, int maxBytes, out bool truncated)
    {
        ArgumentNullException.ThrowIfNull(text);
        ArgumentOutOfRangeException.ThrowIfNegative(maxBytes);

        if (text.Length == 0)
        {
            truncated = false;
            return string.Empty;
        }

        if (maxBytes == 0)
        {
            truncated = true;
            return string.Empty;
        }

        if (Encoding.UTF8.GetByteCount(text) <= maxBytes)
        {
            truncated = false;
            return text;
        }

        truncated = true;
        var byteCount = 0;
        var lastSafeIndex = 0;
        for (var i = 0; i < text.Length;)
        {
            var charLen = GetClusterLengthAt(text, i);
            var clusterBytes = Encoding.UTF8.GetByteCount(text.AsSpan(i, charLen));
            if (byteCount + clusterBytes > maxBytes)
            {
                break;
            }

            byteCount += clusterBytes;
            i += charLen;
            lastSafeIndex = i;
        }

        return text[..lastSafeIndex];
    }

    /// <summary>
    /// Truncates <paramref name="text"/> to at most <paramref name="maxBytes"/> UTF-8 bytes, preferring the
    /// last line boundary (<c>\n</c>) when one exists inside the budget, and never splitting a UTF-8 rune or
    /// UTF-16 surrogate pair.
    /// </summary>
    public static string TruncateUtf8OnLineBoundary(string text, int maxBytes, out bool truncated)
    {
        ArgumentNullException.ThrowIfNull(text);
        ArgumentOutOfRangeException.ThrowIfNegative(maxBytes);

        if (text.Length == 0)
        {
            truncated = false;
            return string.Empty;
        }

        if (maxBytes == 0)
        {
            truncated = true;
            return string.Empty;
        }

        if (Encoding.UTF8.GetByteCount(text) <= maxBytes)
        {
            truncated = false;
            return text;
        }

        truncated = true;
        var byteCount = 0;
        var lastSafeIndex = 0;
        var lastNewlineIndex = -1;

        for (var i = 0; i < text.Length;)
        {
            var charLen = GetClusterLengthAt(text, i);
            var clusterBytes = Encoding.UTF8.GetByteCount(text.AsSpan(i, charLen));
            if (byteCount + clusterBytes > maxBytes)
            {
                break;
            }

            byteCount += clusterBytes;
            i += charLen;
            lastSafeIndex = i;
            if (charLen == 1 && text[i - 1] == '\n')
            {
                lastNewlineIndex = i;
            }
        }

        var cut = lastNewlineIndex > 0 ? lastNewlineIndex : lastSafeIndex;
        return text[..cut].TrimEnd();
    }

    /// <summary>
    /// Clips the middle of <paramref name="text"/> so the returned head + <paramref name="marker"/> + tail
    /// fits within <paramref name="maxBytes"/> UTF-8 bytes without splitting any UTF-8 rune or surrogate pair.
    /// </summary>
    public static string ClipHeadTailUtf8(
        string text,
        int maxBytes,
        out bool truncated,
        string marker = DefaultClipMarker)
    {
        ArgumentNullException.ThrowIfNull(text);
        ArgumentNullException.ThrowIfNull(marker);
        ArgumentOutOfRangeException.ThrowIfNegative(maxBytes);

        if (text.Length == 0)
        {
            truncated = false;
            return string.Empty;
        }

        if (maxBytes == 0)
        {
            truncated = true;
            return string.Empty;
        }

        if (Encoding.UTF8.GetByteCount(text) <= maxBytes)
        {
            truncated = false;
            return text;
        }

        var markerBytes = Encoding.UTF8.GetByteCount(marker);
        if (markerBytes >= maxBytes)
        {
            return TruncateUtf8Bytes(text, maxBytes, out truncated);
        }

        truncated = true;
        var budget = maxBytes - markerBytes;
        var headBudget = budget / 2;
        var tailBudget = budget - headBudget;

        var headEnd = 0;
        var headBytes = 0;
        while (headEnd < text.Length)
        {
            var charLen = GetClusterLengthAt(text, headEnd);
            var clusterBytes = Encoding.UTF8.GetByteCount(text.AsSpan(headEnd, charLen));
            if (headBytes + clusterBytes > headBudget)
            {
                break;
            }

            headBytes += clusterBytes;
            headEnd += charLen;
        }

        var tailStart = text.Length;
        var tailBytes = 0;
        while (tailStart > headEnd)
        {
            var charLen = GetClusterLengthBefore(text, tailStart);
            var start = tailStart - charLen;
            var clusterBytes = Encoding.UTF8.GetByteCount(text.AsSpan(start, charLen));
            if (tailBytes + clusterBytes > tailBudget)
            {
                break;
            }

            tailBytes += clusterBytes;
            tailStart = start;
        }

        return string.Concat(text.AsSpan(0, headEnd), marker, text.AsSpan(tailStart));
    }

    /// <summary>
    /// Truncates <paramref name="text"/> to at most <paramref name="maxChars"/> UTF-16 code units, appending
    /// <paramref name="ellipsis"/> when truncated and never splitting a surrogate pair.
    /// </summary>
    public static string TruncateChars(string text, int maxChars, string ellipsis = "…")
    {
        ArgumentNullException.ThrowIfNull(text);
        ArgumentNullException.ThrowIfNull(ellipsis);
        ArgumentOutOfRangeException.ThrowIfNegative(maxChars);

        if (text.Length <= maxChars)
        {
            return text;
        }

        if (maxChars == 0)
        {
            return string.Empty;
        }

        if (maxChars <= ellipsis.Length)
        {
            return ellipsis[..maxChars];
        }

        var limit = maxChars - ellipsis.Length;
        if (limit > 0 && char.IsHighSurrogate(text[limit - 1]) && char.IsLowSurrogate(text[limit]))
        {
            limit--;
        }

        return text[..limit] + ellipsis;
    }

    /// <summary>Extracts the first sentence or bounded summary line from descriptive tool text.</summary>
    public static string FirstSentence(string text, int maxSentenceLength = 160, int hardLimit = 200)
    {
        ArgumentNullException.ThrowIfNull(text);
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(maxSentenceLength);
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(hardLimit);

        var trimmed = text.Replace('\n', ' ').Replace('\r', ' ').Trim();
        var end = trimmed.IndexOf(". ", StringComparison.Ordinal);
        if (end > 0 && end < maxSentenceLength)
        {
            return trimmed[..(end + 1)];
        }

        return trimmed.Length > hardLimit ? TruncateChars(trimmed, hardLimit) : trimmed;
    }

    /// <summary>
    /// Splits an identifier or phrase into lowercase search tokens across camelCase, PascalCase,
    /// snake_case, kebab-case, and letter/digit boundaries, plus compound joined tokens.
    /// </summary>
    public static string[] TokenizeIdentifier(string text)
    {
        if (string.IsNullOrEmpty(text))
        {
            return [];
        }

        var tokens = new List<string>();
        var index = 0;
        while (index < text.Length)
        {
            if (!char.IsLetterOrDigit(text[index]))
            {
                index++;
                continue;
            }

            var first = tokens.Count;
            while (index < text.Length && (char.IsLetterOrDigit(text[index]) || text[index] is '_' or '-'))
            {
                if (text[index] is '_' or '-')
                {
                    index++;
                    continue;
                }

                var start = index++;
                while (index < text.Length && char.IsLetterOrDigit(text[index]))
                {
                    var previous = text[index - 1];
                    var current = text[index];
                    if (char.IsDigit(previous) != char.IsDigit(current)
                        || (char.IsUpper(current)
                            && (char.IsLower(previous) || (index + 1 < text.Length && char.IsLower(text[index + 1])))))
                    {
                        break;
                    }

                    index++;
                }

                tokens.Add(text[start..index].ToLowerInvariant());
            }

            if (tokens.Count > first + 1)
            {
                tokens.Add(string.Concat(tokens.Skip(first)));
            }
        }

        return [.. tokens];
    }

    /// <summary>Escapes literal braces for command-line help template formatters.</summary>
    public static string EscapeHelpTemplate(string text)
    {
        ArgumentNullException.ThrowIfNull(text);
        return text.Replace("{", "{{", StringComparison.Ordinal).Replace("}", "}}", StringComparison.Ordinal);
    }

    private static int GetClusterLengthAt(string text, int index)
        => char.IsHighSurrogate(text[index]) && index + 1 < text.Length && char.IsLowSurrogate(text[index + 1])
            ? 2
            : 1;

    private static int GetClusterLengthBefore(string text, int endExclusive)
        => endExclusive >= 2 && char.IsLowSurrogate(text[endExclusive - 1]) && char.IsHighSurrogate(text[endExclusive - 2])
            ? 2
            : 1;
}
