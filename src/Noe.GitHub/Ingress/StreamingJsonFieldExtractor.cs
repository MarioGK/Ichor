using System.Buffers;
using System.Collections.Frozen;
using System.Text;
using System.Text.Json;

namespace Noe.GitHub.Ingress;

internal readonly record struct CapturedValue(JsonTokenType Kind, string? Text)
{
    public bool IsTrue => Kind == JsonTokenType.True;

    public long? AsInt64 => Kind == JsonTokenType.Number && long.TryParse(Text, System.Globalization.NumberStyles.Integer,
        System.Globalization.CultureInfo.InvariantCulture, out var value) ? value : null;

    public string? AsString => Kind == JsonTokenType.String ? Text : null;
}

/// <summary>Scalars captured at requested JSON paths (<c>a.b</c>, arrays as <c>a[].b</c>).</summary>
internal sealed class JsonFieldCapture
{
    public Dictionary<string, CapturedValue> Scalars { get; } = new(StringComparer.Ordinal);

    public Dictionary<string, List<CapturedValue>> Arrays { get; } = new(StringComparer.Ordinal);

    /// <summary>A token exceeded the buffer cap; fields after it were not extracted.</summary>
    public bool Truncated { get; set; }

    public CapturedValue? Get(string path) => Scalars.TryGetValue(path, out var value) ? value : null;

    public string? String(string path) => Get(path)?.AsString;

    public long? Int64(string path) => Get(path)?.AsInt64;

    public bool? Bool(string path) => Get(path) is { } value
        ? value.Kind switch { JsonTokenType.True => true, JsonTokenType.False => false, _ => null }
        : null;

    public bool Has(string path) => Scalars.ContainsKey(path);
}

/// <summary>The set of paths to capture, with the container prefixes that lead to them precomputed.</summary>
internal sealed class JsonFieldPlan
{
    public JsonFieldPlan(IEnumerable<string> scalarPaths, IEnumerable<string> arrayPaths)
    {
        Scalars = scalarPaths.ToFrozenSet(StringComparer.Ordinal);
        ArrayItems = arrayPaths.ToFrozenSet(StringComparer.Ordinal);
        var containers = new HashSet<string>(StringComparer.Ordinal);
        foreach (var path in Scalars.Concat(ArrayItems))
        {
            for (int i = 0; i < path.Length; i++)
            {
                if (path[i] != '.' && !(path[i] == '[' && i + 1 < path.Length && path[i + 1] == ']'))
                    continue;
                var prefix = path[..i];
                containers.Add(prefix);
                if (path[i] == '[')
                    containers.Add(prefix + "[]");
            }

            if (path.EndsWith("[]", StringComparison.Ordinal))
                containers.Add(path[..^2]);
        }

        Containers = containers.ToFrozenSet(StringComparer.Ordinal);
    }

    public FrozenSet<string> Scalars { get; }

    public FrozenSet<string> ArrayItems { get; }

    public FrozenSet<string> Containers { get; }
}

/// <summary>
/// Forward-only field extraction over a JSON stream with <see cref="Utf8JsonReader"/> and a refillable pooled buffer.
/// Memory is bounded by the largest single token (capped), not by the document, so a 25 MB push payload is
/// validated and scanned without materializing a DOM. Subtrees that lead to no requested path are skipped without
/// allocating their property names.
/// </summary>
internal static class StreamingJsonFieldExtractor
{
    private const int MaxArrayValues = 100;

    public static async ValueTask<JsonFieldCapture> ExtractAsync(
        Stream stream, JsonFieldPlan plan, int maxTokenBytes, int maxStringChars, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(stream);
        ArgumentNullException.ThrowIfNull(plan);
        var parser = new ParserState(plan, maxStringChars);
        var state = new JsonReaderState(new JsonReaderOptions { CommentHandling = JsonCommentHandling.Disallow, MaxDepth = 128 });
        byte[] buffer = ArrayPool<byte>.Shared.Rent(64 * 1024);
        int filled = 0;
        bool final = false;
        try
        {
            while (true)
            {
                if (!final)
                {
                    int read = await stream.ReadAsync(buffer.AsMemory(filled), ct).ConfigureAwait(false);
                    if (read == 0)
                        final = true;
                    else
                        filled += read;
                }

                int consumed = ProcessBlock(buffer.AsSpan(0, filled), final, ref state, parser);
                if (final)
                {
                    if (!parser.SawRoot || parser.Depth != 0)
                        throw new JsonException("The payload is not a complete JSON object.");
                    break;
                }

                int leftover = filled - consumed;
                if (leftover > 0 && consumed > 0)
                    Buffer.BlockCopy(buffer, consumed, buffer, 0, leftover);
                filled = leftover;
                if (filled == buffer.Length)
                {
                    if (buffer.Length >= maxTokenBytes)
                    {
                        parser.Capture.Truncated = true;
                        break;
                    }

                    var grown = ArrayPool<byte>.Shared.Rent(Math.Min(maxTokenBytes, buffer.Length * 2));
                    Buffer.BlockCopy(buffer, 0, grown, 0, filled);
                    ArrayPool<byte>.Shared.Return(buffer);
                    buffer = grown;
                }
            }
        }
        finally
        {
            ArrayPool<byte>.Shared.Return(buffer);
        }

        return parser.Capture;
    }

    private static int ProcessBlock(ReadOnlySpan<byte> data, bool isFinal, ref JsonReaderState state, ParserState parser)
    {
        var reader = new Utf8JsonReader(data, isFinal, state);
        while (reader.Read())
            parser.Handle(ref reader);
        state = reader.CurrentState;
        return checked((int)reader.BytesConsumed);
    }

    private struct Frame
    {
        public bool IsArray;
        public string? Path;
        public string? PendingProperty;
    }

    private sealed class ParserState(JsonFieldPlan plan, int maxStringChars)
    {
        private Frame[] _frames = new Frame[16];

        public JsonFieldCapture Capture { get; } = new();

        public int Depth { get; private set; }

        public bool SawRoot { get; private set; }

        public void Handle(ref Utf8JsonReader reader)
        {
            switch (reader.TokenType)
            {
                case JsonTokenType.StartObject:
                case JsonTokenType.StartArray:
                    Push(ref reader, reader.TokenType == JsonTokenType.StartArray);
                    break;
                case JsonTokenType.EndObject:
                case JsonTokenType.EndArray:
                    Depth--;
                    break;
                case JsonTokenType.PropertyName:
                    ref var owner = ref _frames[Depth - 1];
                    owner.PendingProperty = owner.Path is null ? null : SafeGetString(ref reader);
                    break;
                case JsonTokenType.String:
                case JsonTokenType.Number:
                case JsonTokenType.True:
                case JsonTokenType.False:
                case JsonTokenType.Null:
                    if (Depth == 0)
                        throw new JsonException("The payload root must be a JSON object.");
                    CaptureValue(ref reader, ValuePath(in _frames[Depth - 1]));
                    break;
            }
        }

        private void Push(ref Utf8JsonReader reader, bool isArray)
        {
            string? path;
            if (Depth == 0)
            {
                if (SawRoot || isArray)
                    throw new JsonException("The payload root must be a single JSON object.");
                SawRoot = true;
                path = string.Empty;
            }
            else
            {
                path = ValuePath(in _frames[Depth - 1]);
                if (path is not null && !plan.Containers.Contains(path))
                    path = null;
            }

            if (Depth == _frames.Length)
                Array.Resize(ref _frames, _frames.Length * 2);
            _frames[Depth++] = new Frame { IsArray = isArray, Path = path };
        }

        private static string? ValuePath(in Frame frame)
        {
            if (frame.Path is null)
                return null;
            if (frame.IsArray)
                return frame.Path + "[]";
            if (frame.PendingProperty is null)
                return null;
            return frame.Path.Length == 0 ? frame.PendingProperty : frame.Path + "." + frame.PendingProperty;
        }

        private void CaptureValue(ref Utf8JsonReader reader, string? path)
        {
            if (path is null)
                return;
            bool scalar = plan.Scalars.Contains(path);
            bool arrayItem = !scalar && plan.ArrayItems.Contains(path);
            if (!scalar && !arrayItem)
                return;
            if (scalar && Capture.Scalars.ContainsKey(path))
                return;

            var value = reader.TokenType switch
            {
                JsonTokenType.String => new CapturedValue(JsonTokenType.String, Cap(SafeGetString(ref reader))),
                JsonTokenType.Number => new CapturedValue(JsonTokenType.Number, Encoding.UTF8.GetString(reader.ValueSpan)),
                _ => new CapturedValue(reader.TokenType, null),
            };

            if (scalar)
            {
                Capture.Scalars[path] = value;
                return;
            }

            if (!Capture.Arrays.TryGetValue(path, out var list))
                Capture.Arrays[path] = list = [];
            if (list.Count < MaxArrayValues)
                list.Add(value);
        }

        // Escaped lone surrogates cannot be decoded. Treat such a value as absent rather than refusing the delivery.
        private static string? SafeGetString(ref Utf8JsonReader reader)
        {
            try
            {
                return reader.GetString();
            }
            catch (InvalidOperationException)
            {
                return null;
            }
        }

        private string? Cap(string? value)
        {
            if (value is null || value.Length <= maxStringChars)
                return value;
            int end = char.IsHighSurrogate(value[maxStringChars - 1]) ? maxStringChars - 1 : maxStringChars;
            return value[..end];
        }
    }
}
