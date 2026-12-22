using System.Text;
using Jint;
using Jint.Native;
using Jint.Runtime;

namespace Noe.Events.Runtime;

internal sealed partial class GuardHost
{
    /// <summary>
    /// <c>expandedLength(s, kind)</c>: an upper bound on the length of what one native call makes of the string
    /// <paramref name="arguments"/>[0]: <c>kind</c> 1 URI encoding, 2 <c>escape</c>, 3 case mapping, 4 to 7
    /// normalization to NFC, NFD, NFKC, NFKD (an already normalized string is returned as is).
    /// </summary>
    public JsValue ExpandedLength(JsValue self, JsValue[] arguments)
    {
        var text = arguments.Length > 0 && arguments[0].IsString() ? arguments[0].AsString() : string.Empty;
        var kind = arguments.Length > 1 ? (int)TypeConverter.ToInteger(arguments[1]) : 0;
        if (kind is >= 4 and <= 7)
        {
            var form = kind switch
            {
                4 => NormalizationForm.FormC,
                5 => NormalizationForm.FormD,
                6 => NormalizationForm.FormKC,
                _ => NormalizationForm.FormKD,
            };
            try
            {
                if (text.IsNormalized(form))
                {
                    return text.Length;
                }
            }
            catch (ArgumentException)
            {
                // A lone surrogate: bounded below like any other non-ASCII code unit.
            }
        }

        long length = 0;
        for (var i = 0; i < text.Length; i++)
        {
            if ((i & CheckMask) == CheckMask)
            {
                _engine.Constraints.Check();
            }

            var c = text[i];
            length += kind switch
            {
                1 => c < 0x80 ? 3 : c < 0x800 ? 6 : 9,
                2 => c < 0x100 ? 3 : 6,
                3 => c < 0x80 ? 1 : 3,
                4 or 5 => c < 0x80 ? 1 : 4,
                _ => c < 0x80 ? 1 : 18,
            };
        }

        return length;
    }

    /// <summary>
    /// <c>replaceAllLength(s, search, base, back, quote, exact)</c>: the length of <c>s.replaceAll(search, template)</c>
    /// for a template whose substitution at match position p is <c>base + back * p + quote * (s.length - p -
    /// search.length)</c> characters (<c>back</c> and <c>quote</c> count its <c>$`</c> and <c>$'</c>). Unless
    /// <c>exact</c>, counting stops once a length that only grows exceeds the single allocation limit.
    /// </summary>
    public JsValue ReplaceAllLength(JsValue self, JsValue[] arguments)
    {
        var text = arguments[0].AsString();
        var search = arguments[1].AsString();
        double @base = arguments[2].AsNumber(), back = arguments[3].AsNumber(), quote = arguments[4].AsNumber();
        var stopEarly = !arguments[5].AsBoolean() && @base >= search.Length;
        var advance = Math.Max(search.Length, 1);
        double total = text.Length;
        var matches = 0;
        for (var p = text.IndexOf(search, StringComparison.Ordinal); p >= 0 && !(stopEarly && total > _maxChars);
             p = p + advance > text.Length ? -1 : text.IndexOf(search, p + advance, StringComparison.Ordinal))
        {
            total += @base - search.Length + (back * p) + (quote * (text.Length - p - search.Length));
            if (++matches % 65536 == 0)
            {
                _engine.Constraints.Check();
            }
        }

        return total;
    }
}
