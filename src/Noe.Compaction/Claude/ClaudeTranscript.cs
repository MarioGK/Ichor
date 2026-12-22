using System.Buffers;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using static Noe.Compaction.Claude.TranscriptFailure;

namespace Noe.Compaction.Claude;

internal sealed partial class ClaudeTranscript
{
    private static readonly UTF8Encoding StrictUtf8 = new(false, true);
    private static readonly JsonDocumentOptions ParseOptions = new() { AllowDuplicateProperties = false };

    private readonly string? _rawText;
    private readonly ReadOnlyMemory<byte> _rawUtf8;

    public List<ClaudeRow> Rows { get; }
    public List<ClaudeRow> Chain { get; }

    public ClaudeTranscript(string jsonl, Guid sessionId, IReadOnlySet<string> versions, bool live = false)
    {
        _rawText = jsonl;
        int initialCap = Math.Clamp(jsonl.Length / 512, 16, 4096);
        Rows = new List<ClaudeRow>(initialCap);
        var byId = new Dictionary<Guid, ClaudeRow>(initialCap);
        string? cachedVersion = null;
        ClaudeRow? lastChain = null;

        byte[] rented = ArrayPool<byte>.Shared.Rent(4096);
        try
        {
            int pos = 0;
            int lineIndex = 0;
            int totalLen = jsonl.Length;
            while (true)
            {
                int nl = jsonl.IndexOf('\n', pos);
                bool isLast = nl < 0;
                int lineLen = isLast ? totalLen - pos : nl - pos;
                if (isLast && lineLen == 0)
                    break;

                var lineSpan = jsonl.AsSpan(pos, lineLen);
                int maxBytes = StrictUtf8.GetMaxByteCount(lineLen);
                if (maxBytes > rented.Length)
                {
                    ArrayPool<byte>.Shared.Return(rented);
                    rented = ArrayPool<byte>.Shared.Rent(maxBytes);
                }

                int byteCount = StrictUtf8.GetBytes(lineSpan, rented);
                var row = ParseLine(
                    rented.AsMemory(0, byteCount),
                    lineIndex,
                    pos,
                    lineLen,
                    live,
                    isLast,
                    sessionId,
                    versions,
                    ref cachedVersion);
                if (row is null)
                    break;

                // When the line contains non-ASCII characters, UTF-8 byte offsets do not equal UTF-16 char offsets;
                // materialize the small timestamp string while the UTF-8 buffer is still hot in cache.
                if (byteCount != lineLen && row.CachedTimestamp is null && row.TimestampSliceLength >= 0)
                {
                    row.SetCachedTimestamp(StrictUtf8.GetString(rented.AsSpan(row.TimestampSliceStart, row.TimestampSliceLength)));
                }

                AddRow(row, byId, ref lastChain);

                if (isLast)
                    break;
                pos = nl + 1;
                lineIndex++;
            }
        }
        finally
        {
            ArrayPool<byte>.Shared.Return(rented);
        }

        Chain = BuildChain(byId, lastChain);
    }

    public ClaudeTranscript(ReadOnlyMemory<byte> utf8Jsonl, Guid sessionId, IReadOnlySet<string> versions, bool live = false)
    {
        _rawUtf8 = utf8Jsonl;
        var span = utf8Jsonl.Span;
        var validatedSpan = live ? span[..(span.LastIndexOf((byte)'\n') + 1)] : span;
        Require(System.Text.Unicode.Utf8.IsValid(validatedSpan), FallbackReason.InvalidTranscript);
        int initialCap = Math.Clamp(span.Length / 512, 16, 4096);
        Rows = new List<ClaudeRow>(initialCap);
        var byId = new Dictionary<Guid, ClaudeRow>(initialCap);
        string? cachedVersion = null;
        ClaudeRow? lastChain = null;

        int pos = 0;
        int lineIndex = 0;
        int totalLen = span.Length;
        while (true)
        {
            int relNl = span.Slice(pos).IndexOf((byte)'\n');
            bool isLast = relNl < 0;
            int lineLen = isLast ? totalLen - pos : relNl;
            if (isLast && lineLen == 0)
                break;

            var lineMemory = utf8Jsonl.Slice(pos, lineLen);
            if (live && isLast && !System.Text.Unicode.Utf8.IsValid(lineMemory.Span))
            {
                // Match partial-JSON tolerance below: skip an unfinished live trailing object cut mid-character.
                Require(StartsWithBrace(lineMemory.Span), FallbackReason.InvalidTranscript);
                break;
            }

            var row = ParseLine(
                lineMemory,
                lineIndex,
                pos,
                lineLen,
                live,
                isLast,
                sessionId,
                versions,
                ref cachedVersion);
            if (row is null)
                break;

            AddRow(row, byId, ref lastChain);

            if (isLast)
                break;
            pos += lineLen + 1;
            lineIndex++;
        }

        Chain = BuildChain(byId, lastChain);
    }

    private static ClaudeRow? ParseLine(
        ReadOnlyMemory<byte> lineMemory,
        int lineIndex,
        int rawStart,
        int rawLength,
        bool live,
        bool isLast,
        Guid sessionId,
        IReadOnlySet<string> versions,
        ref string? cachedVersion)
    {
        var row = ClaudeRow.TryParseFast(
            lineMemory.Span,
            lineIndex,
            rawStart,
            rawLength,
            sessionId,
            versions,
            ref cachedVersion);
        if (row is not null)
            return row;

        JsonDocument doc;
        try
        {
            doc = JsonDocument.Parse(lineMemory, ParseOptions);
        }
        catch (JsonException) when (live && isLast && StartsWithBrace(lineMemory.Span))
        {
            // Only a read-only preview may run ahead of the final newline.
            return null;
        }

        using (doc)
        {
            return ClaudeRow.Parse(doc.RootElement, lineIndex, rawStart, rawLength, sessionId, versions, ref cachedVersion);
        }
    }

    private void AddRow(ClaudeRow row, Dictionary<Guid, ClaudeRow> byId, ref ClaudeRow? lastChain)
    {
        if (row.Parent is { } parent)
            Require(byId.TryGetValue(parent, out var previous) && (row.Sidechain || !previous.Sidechain));
        if (row.Id != Guid.Empty)
            Require(byId.TryAdd(row.Id, row));
        Rows.Add(row);
        if (row.IsChain)
            lastChain = row;
    }

    private static List<ClaudeRow> BuildChain(Dictionary<Guid, ClaudeRow> byId, ClaudeRow? lastChain)
    {
        var chain = new List<ClaudeRow>();
        // Parents must precede their children, so the walk cannot cycle.
        for (var row = lastChain; row != null;
             row = row.Parent is { } id ? byId[id] : null)
        {
            row.IsActive = true;
            chain.Add(row);
        }
        Require(chain.Count > 0);
        chain.Reverse();
        return chain;
    }

    private static bool StartsWithBrace(ReadOnlySpan<byte> line)
    {
        int i = 0;
        while (i < line.Length)
        {
            byte b = line[i];
            if (b == (byte)'{')
                return true;
            if (b <= 0x20 && char.IsWhiteSpace((char)b))
            {
                i++;
                continue;
            }
            if (b >= 0x80 && Rune.DecodeFromUtf8(line.Slice(i), out var rune, out int consumed) == OperationStatus.Done &&
                Rune.IsWhiteSpace(rune))
            {
                i += consumed;
                continue;
            }
            return false;
        }
        return false;
    }

    internal JsonObject ParseRowObject(ClaudeRow row)
    {
        if (_rawText is not null)
            return JsonNode.Parse(_rawText.Substring(row.RawStart, row.RawLength), documentOptions: ParseOptions)!.AsObject();
        return JsonNode.Parse(_rawUtf8.Span.Slice(row.RawStart, row.RawLength), documentOptions: ParseOptions)!.AsObject();
    }

    internal string? GetTimestamp(ClaudeRow row)
    {
        if (row.CachedTimestamp is { } cached)
            return cached;
        if (row.TimestampSliceLength < 0)
            return null;

        string value = _rawText is not null
            ? _rawText.Substring(row.RawStart + row.TimestampSliceStart, row.TimestampSliceLength)
            : StrictUtf8.GetString(_rawUtf8.Span.Slice(row.RawStart + row.TimestampSliceStart, row.TimestampSliceLength));
        row.SetCachedTimestamp(value);
        return value;
    }

    public ClaudeRow CutPoint()
    {
        Dictionary<string, string?>? firstCallByMessage = null;
        HashSet<string>? parallel = null;
        bool hasOffChainCall = false;

        foreach (var row in Rows)
        {
            if (row.Sidechain || row.MessageId is null || row.CallCount == 0)
                continue;
            if (!row.IsActive && row.IsChain)
                hasOffChainCall = true;

            firstCallByMessage ??= new Dictionary<string, string?>(StringComparer.Ordinal);
            var calls = row.Calls;
            for (int i = 0; i < calls.Count; i++)
            {
                var callId = calls[i];
                if (!firstCallByMessage.TryGetValue(row.MessageId, out var first))
                {
                    firstCallByMessage.Add(row.MessageId, callId);
                }
                else if (first is null)
                {
                    parallel!.Add(callId);
                }
                else if (!string.Equals(first, callId, StringComparison.Ordinal))
                {
                    parallel ??= new HashSet<string>(StringComparer.Ordinal);
                    parallel.Add(first);
                    parallel.Add(callId);
                    firstCallByMessage[row.MessageId] = null;
                }
            }
        }

        HashSet<string>? messages = null;
        if (hasOffChainCall)
        {
            messages = new HashSet<string>(StringComparer.Ordinal);
            foreach (var r in Chain)
            {
                if (r.MessageId is not null)
                    messages.Add(r.MessageId);
            }
        }

        HashSet<string>? pending = null;
        HashSet<string>? seen = null;
        ClaudeRow? cut = null;
        foreach (var row in Rows)
        {
            if (row.IsBoundary || row.IsSummary)
                cut = null;
            if (!row.IsChain)
                continue;

            if (row.CallCount > 0 && row.MessageId is not null &&
                (row.IsActive || (messages is not null && messages.Contains(row.MessageId))))
            {
                pending ??= new HashSet<string>(StringComparer.Ordinal);
                seen ??= new HashSet<string>(StringComparer.Ordinal);
                var calls = row.Calls;
                for (int i = 0; i < calls.Count; i++)
                {
                    var id = calls[i];
                    Require(seen.Add(id));
                    pending.Add(id);
                }
            }

            if (row.ResultCount > 0 && pending is { Count: > 0 })
            {
                var results = row.Results;
                for (int i = 0; i < results.Count; i++)
                    pending.Remove(results[i]);
            }

            if (row.IsActive && (pending is null || pending.Count == 0) && row.Completed &&
                !OverlapsParallel(parallel, row))
            {
                cut = row;
            }
        }

        return cut ?? throw new TranscriptFailure(FallbackReason.NoCut);
    }

    private static bool OverlapsParallel(HashSet<string>? parallel, ClaudeRow row)
    {
        if (parallel is null || row.ResultCount == 0)
            return false;
        var results = row.Results;
        for (int i = 0; i < results.Count; i++)
        {
            if (parallel.Contains(results[i]))
                return true;
        }
        return false;
    }
}
