using System.Buffers;
using System.Net.Http.Headers;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace Noe.Provider.OpenCode;

/// <summary>One reusable UTF-8 request buffer per client. Overlapping sends get independent buffers.</summary>
internal sealed class OpenCodeJsonContent
{
    private static readonly JsonSerializerOptions Options = new()
    {
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
    };

    private Buffer? _available;

    public Buffer Serialize(object payload)
    {
        var buffer = Interlocked.Exchange(ref _available, null) ?? new Buffer(this);
        buffer.Write(payload);
        return buffer;
    }

    internal sealed class Buffer(OpenCodeJsonContent owner) : IDisposable
    {
        private readonly ArrayBufferWriter<byte> _bytes = new();
        private Utf8JsonWriter? _writer;

        internal void Write(object payload)
        {
            _writer ??= new Utf8JsonWriter(_bytes);
            JsonSerializer.Serialize(_writer, payload, Options);
        }

        public HttpContent CreateContent() => new ReadOnlyMemoryContent(_bytes.WrittenMemory)
        {
            Headers = { ContentType = new MediaTypeHeaderValue("application/json") { CharSet = "utf-8" } },
        };

        public void Dispose()
        {
            // Called after the request is disposed. Avoid retaining large prompts or their contents.
            _bytes.Clear();
            if (_bytes.Capacity <= 64 * 1024)
            {
                _writer!.Reset();
                Interlocked.CompareExchange(ref owner._available, this, null);
            }
        }
    }
}
