using System.Text;

namespace Noe.Compaction.Handoff;

public sealed record NativeContextUsage(int UsedTokens, int? MaxTokens = null, int? AutoCompactThreshold = null)
{
    // A different model on the same native thread inherits occupancy, but not the old limits.
    public NativeContextUsage? ForTarget(bool sameNativeThread, bool sameOwner, bool sameModel) =>
        !sameNativeThread || !sameOwner ? null : sameModel ? this : new(UsedTokens);
}

public sealed record HandoffTurn(
    string UserText,
    int? ModelContextWindow = null,
    NativeContextUsage? MeasuredUsage = null,
    int NativeContextEstimate = 0,
    int ImageCount = 0,
    int OtherAttachmentCount = 0);

public sealed class HandoffBudgetCalculator(int tokenCap = 16_000)
{
    public int TokenCap { get; } = Math.Clamp(tokenCap, 1_024, 64_000);
    public int ByteCap => Math.Min(64_000, TokenCap * 4);

    public int Calculate(HandoffTurn turn)
    {
        ArgumentOutOfRangeException.ThrowIfNegative(turn.NativeContextEstimate);
        ArgumentOutOfRangeException.ThrowIfNegative(turn.ImageCount);
        ArgumentOutOfRangeException.ThrowIfNegative(turn.OtherAttachmentCount);
        var usage = turn.MeasuredUsage;
        var window = Math.Min(turn.ModelContextWindow ?? usage?.MaxTokens ?? 128_000,
            Math.Min(usage?.MaxTokens ?? int.MaxValue, usage?.AutoCompactThreshold ?? int.MaxValue));
        var native = usage?.UsedTokens ?? turn.NativeContextEstimate;
        ArgumentOutOfRangeException.ThrowIfNegative(native);
        if (window <= 0) return 0;

        var workReserve = Math.Min(Math.Max(16_000, usage is null ? (int)Math.Ceiling(window / 4d) : 0),
            (int)Math.Ceiling(window / 2d));
        var current = JsonStringBytes(turn.UserText) + 8_192L * turn.ImageCount + 4_096L * turn.OtherAttachmentCount;

        // The cap assumes four bytes/token. At the native window edge allow only one.
        return (int)Math.Clamp(window - native - current - workReserve, 0, ByteCap);
    }

    // JSON.stringify escapes controls and lone surrogates, but writes non-ASCII scalars as UTF-8.
    internal static long JsonStringBytes(string text)
    {
        long bytes = 2L + Encoding.UTF8.GetByteCount(text);
        for (var i = 0; i < text.Length; i++)
        {
            var c = text[i];
            if (c is '"' or '\\' or '\b' or '\f' or '\n' or '\r' or '\t') bytes++;
            else if (c < ' ') bytes += 5;
            else if (char.IsSurrogatePair(text, i)) i++;
            else if (char.IsSurrogate(c)) bytes += 3; // Replace the three-byte replacement character with \uXXXX.
        }
        return bytes;
    }

    public static string LimitCommandOutput(string output, int maxChars = 2_000)
    {
        ArgumentOutOfRangeException.ThrowIfNegative(maxChars);
        return output.Length <= maxChars ? output : "[truncated]\n" + Tail(output, maxChars);
    }

    internal static string Tail(string text, int maxChars)
    {
        var start = Math.Max(0, text.Length - maxChars);
        if (start < text.Length && char.IsLowSurrogate(text[start])) start++;
        return text[start..];
    }
}
