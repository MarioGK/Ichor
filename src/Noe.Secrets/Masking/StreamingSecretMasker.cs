using System.Buffers.Text;
using System.Net;
using System.Security.Cryptography;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;

namespace Noe.Secrets.Masking;

/// <summary>
/// Use one instance per ordered stream. Flush only at end of stream. Every secret of at least
/// <see cref="MinEncodedFormLength"/> characters is also masked in its JSON-escaped (including <c>\/</c> and
/// lowercase <c>\u00xx</c>), base64, base64url and URL-encoded (upper- and lowercase <c>%XX</c>) forms, so a tool
/// that re-encodes a value cannot smuggle it past the mask.
/// </summary>
public sealed class StreamingSecretMasker
{
    /// <summary>Shorter values get no encoded forms: their encodings are too likely to collide with ordinary text.</summary>
    public const int MinEncodedFormLength = 6;

    private readonly string[] _secrets;
    private readonly char[] _carry;
    private int _count;
    private int _covered;

    public StreamingSecretMasker(IEnumerable<string> secrets)
    {
        _secrets = secrets.Where(s => s is { Length: >= 4 }).SelectMany(WithEncodedForms)
            .Where(s => s is { Length: >= 4 }).Distinct(StringComparer.Ordinal)
            .OrderByDescending(s => s.Length).ToArray();
        _carry = new char[_secrets.Length == 0 ? 0 : _secrets[0].Length - 1];
    }

    /// <summary>The value itself followed by the encoded forms a tool commonly emits it in (T15-M3).</summary>
    public static IReadOnlyList<string> WithEncodedForms(string secret)
    {
        ArgumentNullException.ThrowIfNull(secret);
        if (secret.Length < MinEncodedFormLength)
            return [secret];

        var forms = new List<string>(24) { secret };
        var bytes = Encoding.UTF8.GetBytes(secret);
        try
        {
            AddJsonForms(forms, secret);
            var base64 = Convert.ToBase64String(bytes);
            forms.Add(base64);
            forms.Add(base64.TrimEnd('='));
            forms.Add(Base64Url.EncodeToString(bytes));
            foreach (var percent in (ReadOnlySpan<string>)[Uri.EscapeDataString(secret), WebUtility.UrlEncode(secret)])
            {
                forms.Add(percent);
                // Many encoders emit lowercase hex (%2f); only the escape digits change case (R-RET15A M4).
                forms.Add(LowercasePercentHex(percent));
            }
        }
        finally
        {
            CryptographicOperations.ZeroMemory(bytes);
        }

        return forms.Distinct(StringComparer.Ordinal).ToArray();
    }

    /// <summary>
    /// JSON spellings of <paramref name="secret"/> across common encoders (R-RET15A M4): System.Text.Json's default
    /// (escapes <c>+ &lt; &gt; &amp; '</c> and non-ASCII) and relaxed escaping, an HTML-safe profile that escapes only
    /// <c>&lt; &gt; &amp;</c> (as Go does), each with upper- and lowercase <c>\uXXXX</c> hex and with <c>/</c> left raw or
    /// written as <c>\/</c> (as PHP and others do).
    /// </summary>
    private static void AddJsonForms(List<string> forms, string secret)
    {
        var relaxed = JsonEncodedText.Encode(secret, JavaScriptEncoder.UnsafeRelaxedJsonEscaping).Value;
        // Relaxed output never contains these characters inside an escape sequence, so a plain replace is exact.
        var htmlSafe = relaxed.Replace("<", "\\u003C", StringComparison.Ordinal)
            .Replace(">", "\\u003E", StringComparison.Ordinal)
            .Replace("&", "\\u0026", StringComparison.Ordinal);
        foreach (var json in (ReadOnlySpan<string>)[JsonEncodedText.Encode(secret).Value, relaxed, htmlSafe])
        {
            foreach (var cased in (ReadOnlySpan<string>)[json, LowercaseJsonUnicodeHex(json)])
            {
                forms.Add(cased);
                // '/' is never part of an escape sequence in these outputs.
                forms.Add(cased.Replace("/", "\\/", StringComparison.Ordinal));
            }
        }
    }

    /// <summary>Lowercases the hex digits of every <c>%XX</c> escape and leaves every other character exact.</summary>
    private static string LowercasePercentHex(string encoded)
    {
        var chars = encoded.ToCharArray();
        for (var i = 0; i + 2 < chars.Length; i++)
        {
            if (chars[i] == '%' && char.IsAsciiHexDigit(chars[i + 1]) && char.IsAsciiHexDigit(chars[i + 2]))
            {
                chars[i + 1] = char.ToLowerInvariant(chars[i + 1]);
                chars[i + 2] = char.ToLowerInvariant(chars[i + 2]);
                i += 2;
            }
        }

        return new string(chars);
    }

    /// <summary>
    /// Lowercases the hex digits of every <c>\uXXXX</c> escape. Other escapes such as <c>\\</c> are skipped whole, so
    /// an escaped backslash followed by literal text is never mistaken for a unicode escape.
    /// </summary>
    private static string LowercaseJsonUnicodeHex(string json)
    {
        var chars = json.ToCharArray();
        for (var i = 0; i < chars.Length; i++)
        {
            if (chars[i] != '\\' || i + 1 >= chars.Length)
                continue;
            if (chars[i + 1] == 'u' && i + 5 < chars.Length)
            {
                for (var j = i + 2; j <= i + 5; j++)
                    chars[j] = char.ToLowerInvariant(chars[j]);
                i += 5;
            }
            else
            {
                i++;
            }
        }

        return new string(chars);
    }

    public string ProcessChunk(ReadOnlySpan<char> chunk) => Process(chunk, false);

    public string Flush() => Process([], true);

    private string Process(ReadOnlySpan<char> chunk, bool final)
    {
        if (_secrets.Length == 0)
            return chunk.ToString();

        var buffer = new char[checked(_count + chunk.Length)];
        try
        {
            _carry.AsSpan(0, _count).CopyTo(buffer);
            chunk.CopyTo(buffer.AsSpan(_count));
            var limit = final ? buffer.Length : Math.Max(0, buffer.Length - _carry.Length);
            var result = new StringBuilder(limit);
            for (var i = 0; i < limit; i++)
            {
                // Even within a match, check for another secret extending past its end.
                foreach (var secret in _secrets)
                {
                    if (buffer.AsSpan(i).StartsWith(secret, StringComparison.Ordinal))
                    {
                        if (_covered == 0)
                            result.Append("***");
                        _covered = Math.Max(_covered, secret.Length);
                        break;
                    }
                }
                if (_covered > 0)
                    _covered--;
                else
                    result.Append(buffer[i]);
            }

            _count = buffer.Length - limit;
            buffer.AsSpan(limit).CopyTo(_carry);
            CryptographicOperations.ZeroMemory(MemoryMarshal.AsBytes(_carry.AsSpan(_count)));
            return result.ToString();
        }
        finally
        {
            CryptographicOperations.ZeroMemory(MemoryMarshal.AsBytes(buffer.AsSpan()));
        }
    }
}
