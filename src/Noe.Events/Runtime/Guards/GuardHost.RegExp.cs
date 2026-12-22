using System.Buffers;
using System.Diagnostics;
using Jint;
using Jint.Native;
using Jint.Native.Symbol;

namespace Noe.Events.Runtime;

internal sealed partial class GuardHost
{
    // regExpInfo bits; the prelude's PLAIN, GLOBAL, … constants mirror them. The capture count sits above them.
    private const int RegExpPlainBit = 1;
    private const int RegExpGlobal = 2;
    private const int RegExpSticky = 4;
    private const int RegExpUnicode = 8;
    private const int RegExpDotNet = 16;
    private const int RegExpCaseFold = 32;
    private const int RegExpCaptures = 64;
    private const int RegExpSpecies = 128;
    private const int RegExpLookaround = 256;
    private const int RegExpCaptureUnit = 512;

    private static readonly JsString ExecKey = new("exec");

    // RegExp.prototype[Symbol.replace] reads "flags", whose getter reads every flag getter.
    private static readonly JsString[] FlagKeys =
    [
        new("flags"), new("hasIndices"), new("global"), new("ignoreCase"), new("multiline"), new("dotAll"),
        new("unicode"), new("unicodeSets"), new("sticky"),
    ];

    // The characters that make Jint match a case-insensitive, non-Unicode pattern on its own engine (see
    // JsRegExp.NeedsCaseFoldingFallback; the pattern-side analysis is skipped, which only says "fallback" more often).
    private static readonly SearchValues<char> CaseFoldingTriggers = SearchValues.Create("\u0130\u0131\u017F\u212A");

    /// <summary>
    /// <c>regExpInfo(rx, S)</c>: 0 unless <paramref name="arguments"/>[0] is a RegExp whose native methods run no
    /// script (an own <c>lastIndex</c> only, the original prototype, its <c>exec</c> and flag getters untouched);
    /// then PLAIN, GLOBAL, STICKY, UNICODE (u or v), DOTNET when Jint matches it with .NET's engine (otherwise with
    /// its own), CASEFOLD when a case-insensitive non-Unicode match of S may fall back to Jint's own engine,
    /// CAPTURES, SPECIES when SpeciesConstructor(rx, %RegExp%) and the RegExp constructor's IsRegExp read only
    /// original data properties, and LOOKAROUND when its source may hold a lookaround (an over-approximation: any
    /// <c>(?=</c>, <c>(?!</c>, <c>(?&lt;=</c> or <c>(?&lt;!</c>, escaped or in a class too); plus 512 times the
    /// capture count (exact on .NET's engine, an over-count otherwise).
    /// </summary>
    public JsValue RegExpInfo(JsValue self, JsValue[] arguments)
    {
        if (arguments.Length == 0 || arguments[0] is not JsRegExp regex || !IsPlainRegExp(regex))
        {
            return 0;
        }

        var subject = arguments.Length > 1 && arguments[1].IsString() ? arguments[1].AsString() : string.Empty;
        var parse = regex.ParseResult;
        var dotNet = parse.Regex is not null;
        long captures = dotNet
            ? parse.AdditionalData is Array groups ? groups.Length : Math.Max(regex.Value.GetGroupNumbers().Length - 1, 1)
            : CaptureCandidates(regex.Source);
        var info = RegExpPlainBit;
        info |= regex.Global ? RegExpGlobal : 0;
        info |= regex.Sticky ? RegExpSticky : 0;
        info |= regex.FullUnicode ? RegExpUnicode : 0;
        info |= dotNet ? RegExpDotNet : 0;
        info |= regex.IgnoreCase && !regex.FullUnicode && subject.AsSpan().ContainsAny(CaseFoldingTriggers) ? RegExpCaseFold : 0;
        info |= captures > 0 ? RegExpCaptures : 0;
        info |= IsData(_regExpPrototype, ConstructorKey, _regExpConstructor)
            && IsGetter(_regExpConstructor, GlobalSymbolRegistry.Species, _regExpSpecies)
            && _regExpPrototype.GetOwnProperty(GlobalSymbolRegistry.Match).IsDataDescriptor() ? RegExpSpecies : 0;
        info |= HasLookaround(regex.Source) ? RegExpLookaround : 0;
        return info + ((double)captures * RegExpCaptureUnit);
    }

    /// <summary>
    /// <c>regExpCount(rx, S, max)</c>: how many matches .NET's engine finds for the plain RegExp
    /// <paramref name="arguments"/>[0] in S, counting stops past <c>max</c>; -1 when Jint does not match it with
    /// .NET's engine. Enumerated without allocating a match, under the RegExp's timeout, checking the runtime's
    /// constraints as it goes (FX-EVSEC6 A-M1).
    /// </summary>
    public JsValue RegExpCount(JsValue self, JsValue[] arguments)
    {
        if (arguments.Length < 3 || arguments[0] is not JsRegExp regex || !IsPlainRegExp(regex) || regex.ParseResult.Regex is null
            || !arguments[1].IsString())
        {
            return -1;
        }

        const long maxCountMs = 150;
        var max = arguments[2].IsNumber() ? arguments[2].AsNumber() : 0;
        if (double.IsNaN(max) || max < 0)
        {
            return -1;
        }

        var deadline = Stopwatch.GetTimestamp() + (Stopwatch.Frequency * maxCountMs / 1000);
        long count = 0;
        foreach (var _ in regex.Value.EnumerateMatches(arguments[1].AsString()))
        {
            if (++count > max || Stopwatch.GetTimestamp() >= deadline)
            {
                return max + 1;
            }

            if (count <= 64 || (count & 255) == 0)
            {
                _engine.Constraints.Check();
            }
        }

        return Stopwatch.GetTimestamp() >= deadline ? max + 1 : count;
    }

    private static bool HasLookaround(string source) =>
        source.Contains("(?=", StringComparison.Ordinal) || source.Contains("(?!", StringComparison.Ordinal)
        || source.Contains("(?<=", StringComparison.Ordinal) || source.Contains("(?<!", StringComparison.Ordinal);

    private bool IsPlainRegExp(JsRegExp regex)
    {
        if (!ReferenceEquals(regex.Prototype, _regExpPrototype) || regex.GetOwnPropertyKeys().Count != 1
            || !IsData(_regExpPrototype, ExecKey, _exec))
        {
            return false;
        }

        for (var i = 0; i < FlagKeys.Length; i++)
        {
            if (_flagGetters[i] is null || !IsGetter(_regExpPrototype, FlagKeys[i], _flagGetters[i]))
            {
                return false;
            }
        }

        return true;
    }

    // Every "(" that is not "(?" or is "(?<" not followed by "=" or "!": escaped and class parentheses count too.
    private static long CaptureCandidates(string source)
    {
        long count = 0;
        for (var i = source.IndexOf('('); i >= 0; i = source.IndexOf('(', i + 1))
        {
            if (i + 1 >= source.Length || source[i + 1] != '?'
                || (i + 3 < source.Length && source[i + 2] == '<' && source[i + 3] is not ('=' or '!')))
            {
                count++;
            }
        }

        return count;
    }
}
