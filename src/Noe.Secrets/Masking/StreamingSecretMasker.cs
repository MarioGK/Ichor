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
/// <see cref="MinEncodedFormLength"/> characters is also masked in its JSON-escaped, base64, base64url and
/// URL-encoded forms, so a tool that re-encodes a value cannot smuggle it past the mask.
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

        var forms = new List<string>(8) { secret };
        var bytes = Encoding.UTF8.GetBytes(secret);
        try
        {
            forms.Add(JsonEncodedText.Encode(secret).Value);
            forms.Add(JsonEncodedText.Encode(secret, JavaScriptEncoder.UnsafeRelaxedJsonEscaping).Value);
            var base64 = Convert.ToBase64String(bytes);
            forms.Add(base64);
            forms.Add(base64.TrimEnd('='));
            forms.Add(Base64Url.EncodeToString(bytes));
            forms.Add(Uri.EscapeDataString(secret));
            forms.Add(WebUtility.UrlEncode(secret));
        }
        finally
        {
            CryptographicOperations.ZeroMemory(bytes);
        }

        return forms.Distinct(StringComparer.Ordinal).ToArray();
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
