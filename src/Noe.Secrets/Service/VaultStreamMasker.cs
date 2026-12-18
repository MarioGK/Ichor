using System.Text;
using Noe.Secrets.Masking;

namespace Noe.Secrets.Service;

/// <summary>
/// One per ordered stream. Each new batch of registrations masks the output of earlier batches,
/// retaining their split-chunk state. Flush ends the stream and releases all earlier registrations.
/// </summary>
public sealed class VaultStreamMasker(VaultService vault)
{
    private readonly HashSet<string> _seen = new(StringComparer.Ordinal);
    private readonly List<StreamingSecretMasker> _stages = [];
    private readonly List<string> _short = [];
    private string _tail = string.Empty;
    private long _revision = -1;

    public string ProcessChunk(ReadOnlySpan<char> chunk) => Process(chunk, final: false);

    public string Flush()
    {
        var output = Process([], final: true);
        _seen.Clear();
        _stages.Clear();
        _short.Clear();
        _revision = -1;
        return output;
    }

    private string Process(ReadOnlySpan<char> chunk, bool final)
    {
        if (vault.MasksSince(ref _revision) is { } registrations)
        {
            var added = registrations.Where(_seen.Add).ToArray();
            _short.AddRange(added.Where(s => s.Length < 4));
            if (added.Any(s => s.Length >= 4))
                _stages.Add(new StreamingSecretMasker(added));
        }

        string? output = null;
        foreach (var stage in _stages)
        {
            output = stage.ProcessChunk(chunk);
            if (final)
                output += stage.Flush();
            chunk = output;
        }
        return _short.Count == 0 ? output ?? chunk.ToString() : MaskShort(chunk, final);
    }

    // D09 intentionally filters values shorter than four characters. Retain up to two characters
    // for those literals, so even a three-character value split over three chunks is redacted.
    private string MaskShort(ReadOnlySpan<char> chunk, bool final)
    {
        var buffer = string.Concat(_tail, chunk);
        var output = new StringBuilder(buffer.Length);
        var i = 0;
        while (i < buffer.Length && (final || buffer.Length - i >= 3))
        {
            var length = 0;
            foreach (var secret in _short)
                if (secret.Length > length && buffer.AsSpan(i).StartsWith(secret, StringComparison.Ordinal))
                    length = secret.Length;
            if (length > 0)
            {
                output.Append("***");
                i += length;
            }
            else
                output.Append(buffer[i++]);
        }
        _tail = buffer[i..];
        return output.ToString();
    }
}
