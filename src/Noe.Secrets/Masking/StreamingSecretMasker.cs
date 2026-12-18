using System.Security.Cryptography;
using System.Runtime.InteropServices;
using System.Text;

namespace Noe.Secrets.Masking;

/// <summary>Use one instance per ordered stream. Flush only at end of stream.</summary>
public sealed class StreamingSecretMasker
{
    private readonly string[] _secrets;
    private readonly char[] _carry;
    private int _count;
    private int _covered;

    public StreamingSecretMasker(IEnumerable<string> secrets)
    {
        _secrets = secrets.Where(s => s is { Length: >= 4 }).Distinct(StringComparer.Ordinal)
            .OrderByDescending(s => s.Length).ToArray();
        _carry = new char[_secrets.Length == 0 ? 0 : _secrets[0].Length - 1];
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
