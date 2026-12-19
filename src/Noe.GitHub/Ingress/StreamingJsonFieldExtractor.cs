using System.Buffers;
using System.Buffers.Text;
using System.Collections.Frozen;
using System.Numerics;
using System.Runtime.CompilerServices;
using System.Text;
using System.Text.Json;

namespace Noe.GitHub.Ingress;

internal readonly record struct CapturedValue(JsonTokenType Kind, string? Text, long? Int64Value = null)
{
    public bool IsTrue => Kind == JsonTokenType.True;

    public long? AsInt64 => Kind == JsonTokenType.Number
        ? Int64Value ?? (long.TryParse(Text, System.Globalization.NumberStyles.Integer,
            System.Globalization.CultureInfo.InvariantCulture, out var value) ? value : null)
        : null;

    public string? AsString => Kind == JsonTokenType.String ? Text : null;
}

/// <summary>Scalars captured at requested JSON paths (<c>a.b</c>, arrays as <c>a[].b</c>).</summary>
internal sealed class JsonFieldCapture
{
    private Dictionary<string, List<CapturedValue>>? _arrays;

    public Dictionary<string, CapturedValue> Scalars { get; } = new(StringComparer.Ordinal);

    public Dictionary<string, List<CapturedValue>> Arrays => _arrays ??= new(StringComparer.Ordinal);

    /// <summary>A token exceeded the buffer cap; fields after it were not extracted.</summary>
    public bool Truncated { get; set; }

    public CapturedValue? Get(string path) => Scalars.TryGetValue(path, out var value) ? value : null;

    public string? String(string path) => Get(path)?.AsString;

    public long? Int64(string path) => Get(path)?.AsInt64;

    public bool? Bool(string path) => Get(path) is { } value
        ? value.Kind switch { JsonTokenType.True => true, JsonTokenType.False => false, _ => null }
        : null;

    public bool Has(string path) => Scalars.ContainsKey(path);

    internal bool TryGetArray(string path, out List<CapturedValue>? values)
    {
        if (_arrays is not null)
            return _arrays.TryGetValue(path, out values);
        values = null;
        return false;
    }
}

/// <summary>The set of paths to capture, with the container prefixes and UTF-8 property trie precompiled.</summary>
internal sealed class JsonFieldPlan
{
    public JsonFieldPlan(IEnumerable<string> scalarPaths, IEnumerable<string> arrayPaths)
    {
        Scalars = scalarPaths.ToFrozenSet(StringComparer.Ordinal);
        ArrayItems = arrayPaths.ToFrozenSet(StringComparer.Ordinal);

        var containers = new HashSet<string>(StringComparer.Ordinal);
        var rootBuilder = new NodeBuilder();

        foreach (var path in Scalars)
        {
            CollectContainers(path, containers);
            var target = InsertPath(rootBuilder, path);
            target.TargetPath = path;
            target.IsScalarTarget = true;
        }

        foreach (var path in ArrayItems)
        {
            CollectContainers(path, containers);
            var target = InsertPath(rootBuilder, path);
            target.TargetPath ??= path;
            target.IsArrayItemTarget = true;
        }

        Containers = containers.ToFrozenSet(StringComparer.Ordinal);
        Root = rootBuilder.Build();
    }

    public FrozenSet<string> Scalars { get; }

    public FrozenSet<string> ArrayItems { get; }

    public FrozenSet<string> Containers { get; }

    internal Node Root { get; }

    private static void CollectContainers(string path, HashSet<string> containers)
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

    private static NodeBuilder InsertPath(NodeBuilder root, string path)
    {
        var current = root;
        int i = 0;
        while (i < path.Length)
        {
            if (path[i] == '.')
            {
                i++;
                continue;
            }

            if (path[i] == '[' && i + 1 < path.Length && path[i + 1] == ']')
            {
                current = current.GetOrCreateArrayElement();
                i += 2;
                continue;
            }

            int next = i;
            while (next < path.Length
                && path[next] != '.'
                && !(path[next] == '[' && next + 1 < path.Length && path[next + 1] == ']'))
            {
                next++;
            }

            current = current.GetOrCreateProperty(path[i..next]);
            i = next;
        }

        return current;
    }

    internal readonly struct PropertyEdge(byte[] utf8Name, Node target)
    {
        public readonly byte[] Utf8Name = utf8Name;
        public readonly Node Target = target;
    }

    internal sealed class Node
    {
        private readonly PropertyEdge[] _edges;
        private readonly PropertyEdge[]? _hashTable;
        private readonly int _hashMask;

        public Node(string? targetPath, bool isScalarTarget, bool isArrayItemTarget, PropertyEdge[] edges, Node? arrayElement)
        {
            TargetPath = targetPath;
            IsScalarTarget = isScalarTarget;
            IsArrayItemTarget = isArrayItemTarget;
            _edges = edges;
            ArrayElement = arrayElement;

            if (edges.Length > 4)
            {
                int size = (int)BitOperations.RoundUpToPowerOf2((uint)(edges.Length * 2));
                int mask = size - 1;
                var table = new PropertyEdge[size];
                foreach (var edge in edges)
                {
                    int slot = (int)(HashUtf8(edge.Utf8Name) & (uint)mask);
                    while (table[slot].Utf8Name is not null)
                        slot = (slot + 1) & mask;
                    table[slot] = edge;
                }

                _hashTable = table;
                _hashMask = mask;
            }
        }

        public string? TargetPath { get; }

        public bool IsScalarTarget { get; }

        public bool IsArrayItemTarget { get; }

        public Node? ArrayElement { get; }

        public bool HasProperties => _edges.Length > 0;

        [MethodImpl(MethodImplOptions.AggressiveInlining)]
        public Node? TryGetProperty(ReadOnlySpan<byte> utf8Name)
        {
            if (_hashTable is { } table)
            {
                int slot = (int)(HashUtf8(utf8Name) & (uint)_hashMask);
                while (true)
                {
                    ref readonly var edge = ref table[slot];
                    var key = edge.Utf8Name;
                    if (key is null)
                        return null;
                    if (utf8Name.SequenceEqual(key))
                        return edge.Target;
                    slot = (slot + 1) & _hashMask;
                }
            }

            var edges = _edges;
            for (int i = 0; i < edges.Length; i++)
            {
                ref readonly var edge = ref edges[i];
                if (utf8Name.SequenceEqual(edge.Utf8Name))
                    return edge.Target;
            }

            return null;
        }

        [MethodImpl(MethodImplOptions.AggressiveInlining)]
        private static uint HashUtf8(ReadOnlySpan<byte> span)
        {
            uint hash = 2166136261u ^ (uint)span.Length;
            for (int i = 0; i < span.Length; i++)
                hash = (hash ^ span[i]) * 16777619u;
            return hash;
        }
    }

    private sealed class NodeBuilder
    {
        public string? TargetPath;
        public bool IsScalarTarget;
        public bool IsArrayItemTarget;
        public Dictionary<string, NodeBuilder>? Properties;
        public NodeBuilder? ArrayElement;

        public NodeBuilder GetOrCreateProperty(string name)
        {
            Properties ??= new Dictionary<string, NodeBuilder>(StringComparer.Ordinal);
            if (!Properties.TryGetValue(name, out var child))
                Properties[name] = child = new NodeBuilder();
            return child;
        }

        public NodeBuilder GetOrCreateArrayElement() => ArrayElement ??= new NodeBuilder();

        public Node Build()
        {
            PropertyEdge[] edges;
            if (Properties is { Count: > 0 })
            {
                edges = new PropertyEdge[Properties.Count];
                int i = 0;
                foreach (var (name, child) in Properties)
                    edges[i++] = new PropertyEdge(Encoding.UTF8.GetBytes(name), child.Build());
            }
            else
            {
                edges = [];
            }

            return new Node(TargetPath, IsScalarTarget, IsArrayItemTarget, edges, ArrayElement?.Build());
        }
    }
}

/// <summary>
/// Forward-only field extraction over a JSON stream with <see cref="Utf8JsonReader"/> and a refillable pooled buffer.
/// Memory is bounded by the largest single token (capped), not by the document, so a 25 MB push payload is
/// validated and scanned without materializing a DOM. Watched paths are matched directly against UTF-8 property spans
/// in a precompiled trie, and subtrees that lead to no requested path are skipped without allocating property names.
/// </summary>
internal static class StreamingJsonFieldExtractor
{
    private const int MaxArrayValues = 100;

    private static readonly JsonReaderOptions ReaderOptions = new()
    {
        CommentHandling = JsonCommentHandling.Disallow,
        MaxDepth = 128,
    };

    public static ValueTask<JsonFieldCapture> ExtractAsync(
        Stream stream, JsonFieldPlan plan, int maxTokenBytes, int maxStringChars, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(stream);
        ArgumentNullException.ThrowIfNull(plan);

        if (stream.GetType() == typeof(MemoryStream))
        {
            var ms = (MemoryStream)stream;
            if (ms.TryGetBuffer(out var segment))
            {
                if (ct.IsCancellationRequested)
                    return ValueTask.FromCanceled<JsonFieldCapture>(ct);

                long pos = ms.Position;
                long remaining = ms.Length - pos;
                if (remaining >= 0 && remaining <= maxTokenBytes)
                {
                    try
                    {
                        var span = segment.AsSpan(checked((int)pos), checked((int)remaining));
                        ms.Position = ms.Length;
                        return ValueTask.FromResult(ExtractSpan(span, plan, maxStringChars));
                    }
                    catch (JsonException ex)
                    {
                        return ValueTask.FromException<JsonFieldCapture>(ex);
                    }
                }
            }
        }

        return ExtractStreamAsync(stream, plan, maxTokenBytes, maxStringChars, ct);
    }

    private static JsonFieldCapture ExtractSpan(ReadOnlySpan<byte> data, JsonFieldPlan plan, int maxStringChars)
    {
        var parser = new ParserState(plan, maxStringChars);
        var reader = new Utf8JsonReader(data, isFinalBlock: true, new JsonReaderState(ReaderOptions));
        while (reader.Read())
            parser.Handle(ref reader);
        if (!parser.SawRoot || parser.Depth != 0)
            throw new JsonException("The payload is not a complete JSON object.");
        return parser.Capture;
    }

    private static async ValueTask<JsonFieldCapture> ExtractStreamAsync(
        Stream stream, JsonFieldPlan plan, int maxTokenBytes, int maxStringChars, CancellationToken ct)
    {
        var parser = new ParserState(plan, maxStringChars);
        var state = new JsonReaderState(ReaderOptions);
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

                int consumed = ProcessBlock(buffer.AsSpan(0, filled), final, ref state, ref parser);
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

    private static int ProcessBlock(ReadOnlySpan<byte> data, bool isFinal, ref JsonReaderState state, ref ParserState parser)
    {
        var reader = new Utf8JsonReader(data, isFinal, state);
        while (reader.Read())
            parser.Handle(ref reader);
        state = reader.CurrentState;
        return checked((int)reader.BytesConsumed);
    }

    private struct Frame
    {
        public JsonFieldPlan.Node Node;
        public JsonFieldPlan.Node? PendingChild;
        public bool IsArray;
    }

    [InlineArray(8)]
    private struct InlineFrames
    {
        private Frame _element0;
    }

    private struct ParserState(JsonFieldPlan plan, int maxStringChars)
    {
        private readonly JsonFieldPlan _plan = plan;
        private readonly int _maxStringChars = maxStringChars;
        private InlineFrames _inlineFrames;
        private Frame[]? _overflowFrames;
        private int _skipDepth;

        public JsonFieldCapture Capture { get; } = new();

        public int Depth { get; private set; }

        public bool SawRoot { get; private set; }

        public void Handle(ref Utf8JsonReader reader)
        {
            var tokenType = reader.TokenType;
            if (_skipDepth > 0)
            {
                if (tokenType is JsonTokenType.StartObject or JsonTokenType.StartArray)
                {
                    _skipDepth++;
                    Depth++;
                }
                else if (tokenType is JsonTokenType.EndObject or JsonTokenType.EndArray)
                {
                    _skipDepth--;
                    Depth--;
                }

                return;
            }

            switch (tokenType)
            {
                case JsonTokenType.StartObject:
                case JsonTokenType.StartArray:
                    Push(tokenType == JsonTokenType.StartArray);
                    break;
                case JsonTokenType.EndObject:
                case JsonTokenType.EndArray:
                    Depth--;
                    break;
                case JsonTokenType.PropertyName:
                {
                    int ownerIndex = Depth - 1;
                    ref Frame owner = ref ((uint)ownerIndex < 8 ? ref _inlineFrames[ownerIndex] : ref _overflowFrames![ownerIndex - 8]);
                    owner.PendingChild = !reader.ValueIsEscaped
                        ? owner.Node.TryGetProperty(reader.ValueSpan)
                        : MatchEscapedProperty(ref reader, owner.Node);
                    break;
                }
                case JsonTokenType.String:
                case JsonTokenType.Number:
                case JsonTokenType.True:
                case JsonTokenType.False:
                case JsonTokenType.Null:
                {
                    if (Depth == 0)
                        throw new JsonException("The payload root must be a JSON object.");
                    int parentIndex = Depth - 1;
                    ref Frame parent = ref ((uint)parentIndex < 8 ? ref _inlineFrames[parentIndex] : ref _overflowFrames![parentIndex - 8]);
                    var target = parent.IsArray ? parent.Node.ArrayElement : parent.PendingChild;
                    if (target?.TargetPath is not null)
                        CaptureValue(ref reader, target);
                    break;
                }
            }
        }

        private void Push(bool isArray)
        {
            if (Depth == 0)
            {
                if (SawRoot || isArray)
                    throw new JsonException("The payload root must be a single JSON object.");
                SawRoot = true;
                _inlineFrames[0] = new Frame { Node = _plan.Root, IsArray = false };
                Depth = 1;
                return;
            }

            int parentIndex = Depth - 1;
            ref Frame parent = ref ((uint)parentIndex < 8 ? ref _inlineFrames[parentIndex] : ref _overflowFrames![parentIndex - 8]);
            var child = parent.IsArray ? parent.Node.ArrayElement : parent.PendingChild;
            bool descend = child is not null && (isArray ? child.ArrayElement is not null : child.HasProperties);
            if (!descend)
            {
                _skipDepth = 1;
                Depth++;
                return;
            }

            var nextFrame = new Frame { Node = child!, IsArray = isArray };
            if ((uint)Depth < 8)
            {
                _inlineFrames[Depth] = nextFrame;
            }
            else
            {
                int overflowIndex = Depth - 8;
                if (_overflowFrames is null)
                    _overflowFrames = new Frame[Math.Max(8, overflowIndex + 1)];
                else if (overflowIndex >= _overflowFrames.Length)
                    Array.Resize(ref _overflowFrames, Math.Max(_overflowFrames.Length * 2, overflowIndex + 1));
                _overflowFrames[overflowIndex] = nextFrame;
            }

            Depth++;
        }

        private readonly void CaptureValue(ref Utf8JsonReader reader, JsonFieldPlan.Node target)
        {
            var path = target.TargetPath!;
            bool scalar = target.IsScalarTarget;
            bool arrayItem = !scalar && target.IsArrayItemTarget;
            if (!scalar && !arrayItem)
                return;
            if (scalar && Capture.Scalars.ContainsKey(path))
                return;

            var value = reader.TokenType switch
            {
                JsonTokenType.String => new CapturedValue(JsonTokenType.String, Cap(SafeGetString(ref reader))),
                JsonTokenType.Number => CaptureNumber(reader.ValueSpan),
                _ => new CapturedValue(reader.TokenType, null),
            };

            if (scalar)
            {
                Capture.Scalars[path] = value;
                return;
            }

            var arrays = Capture.Arrays;
            if (!arrays.TryGetValue(path, out var list))
                arrays[path] = list = [];
            if (list.Count < MaxArrayValues)
                list.Add(value);
        }

        private static CapturedValue CaptureNumber(ReadOnlySpan<byte> span)
        {
            if (Utf8Parser.TryParse(span, out long parsed, out int consumed) && consumed == span.Length)
                return new CapturedValue(JsonTokenType.Number, null, parsed);
            return new CapturedValue(JsonTokenType.Number, Encoding.UTF8.GetString(span));
        }

        private static JsonFieldPlan.Node? MatchEscapedProperty(ref Utf8JsonReader reader, JsonFieldPlan.Node node)
        {
            var text = SafeGetString(ref reader);
            if (text is null)
                return null;
            int maxBytes = Encoding.UTF8.GetMaxByteCount(text.Length);
            if (maxBytes <= 256)
            {
                Span<byte> utf8 = stackalloc byte[256];
                int written = Encoding.UTF8.GetBytes(text, utf8);
                return node.TryGetProperty(utf8[..written]);
            }

            return node.TryGetProperty(Encoding.UTF8.GetBytes(text));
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

        private readonly string? Cap(string? value)
        {
            if (value is null || value.Length <= _maxStringChars)
                return value;
            int end = char.IsHighSurrogate(value[_maxStringChars - 1]) ? _maxStringChars - 1 : _maxStringChars;
            return value[..end];
        }
    }
}
