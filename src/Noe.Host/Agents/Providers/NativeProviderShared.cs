using System.Buffers;
using System.Collections.Frozen;
using System.Globalization;
using System.Net;
using System.Net.Http.Headers;
using System.Text.Json;

namespace Noe.Host.Agents.Providers;

/// <summary>Single process-wide pooled <see cref="SocketsHttpHandler"/> shared across native HTTP model providers and quota probes.</summary>
internal static class NativeProviderHttpPool
{
    private static readonly Lazy<SocketsHttpHandler> s_shared = new(static () => new SocketsHttpHandler
    {
        AllowAutoRedirect = false,
        UseCookies = false,
        EnableMultipleHttp2Connections = true,
        PooledConnectionLifetime = TimeSpan.FromMinutes(10),
        PooledConnectionIdleTimeout = TimeSpan.FromMinutes(2),
        ConnectTimeout = TimeSpan.FromSeconds(15),
        KeepAlivePingDelay = TimeSpan.FromSeconds(30),
        KeepAlivePingTimeout = TimeSpan.FromSeconds(15),
        KeepAlivePingPolicy = HttpKeepAlivePingPolicy.WithActiveRequests,
        AutomaticDecompression = DecompressionMethods.All,
    });

    public static SocketsHttpHandler Shared => s_shared.Value;
}

/// <summary>Counts streamed bytes and fails closed past the configured cap.</summary>
internal sealed class BoundedReadStream(Stream inner, long maxBytes, string? errorMessage = null, bool leaveOpen = false) : Stream
{
    private long _read;

    public override bool CanRead => true;
    public override bool CanSeek => false;
    public override bool CanWrite => false;
    public override long Length => throw new NotSupportedException();
    public override long Position { get => _read; set => throw new NotSupportedException(); }

    public override async ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default) =>
        Count(await inner.ReadAsync(buffer, cancellationToken).ConfigureAwait(false));

    public override Task<int> ReadAsync(byte[] buffer, int offset, int count, CancellationToken cancellationToken) =>
        ReadAsync(buffer.AsMemory(offset, count), cancellationToken).AsTask();

    public override int Read(byte[] buffer, int offset, int count) => Count(inner.Read(buffer, offset, count));

    public override void Flush()
    {
    }

    public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
    public override void SetLength(long value) => throw new NotSupportedException();
    public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();

    protected override void Dispose(bool disposing)
    {
        if (disposing && !leaveOpen)
        {
            inner.Dispose();
        }

        base.Dispose(disposing);
    }

    public override async ValueTask DisposeAsync()
    {
        if (!leaveOpen)
        {
            await inner.DisposeAsync().ConfigureAwait(false);
        }

        await base.DisposeAsync().ConfigureAwait(false);
    }

    private int Count(int n)
    {
        _read += n;
        if (_read > maxBytes)
        {
            throw new NoeModelException(NoeModelErrorKind.Other,
                errorMessage ?? $"The model stream exceeded {maxBytes / (1024 * 1024)} MB.");
        }

        return n;
    }
}

/// <summary>Shared HTTP retry, bounded reading, attachment loading, and stream error mapping for native HTTP providers.</summary>
internal static class NativeProviderHttp
{
    private static readonly IReadOnlyDictionary<NoeContentPart.File, byte[]> s_emptyFiles =
        FrozenDictionary<NoeContentPart.File, byte[]>.Empty;

    public static MediaTypeWithQualityHeaderValue EventStreamMediaType { get; } = new("text/event-stream");

    public static MediaTypeWithQualityHeaderValue JsonMediaType { get; } = new("application/json");

    /// <summary>Sends with bounded jittered retries. The returned token source belongs to the winning attempt and then guards the stream.</summary>
    public static async Task<(HttpResponseMessage Response, CancellationTokenSource Timeout)> SendWithRetryAsync(
        HttpMessageInvoker invoker,
        NativeProviderOptions options,
        TimeProvider time,
        Func<HttpRequestMessage> createRequest,
        Func<HttpResponseMessage, CancellationToken, Task<NoeModelException>> readFailure,
        CancellationToken ct,
        bool failFastOnRateLimit = false)
    {
        var attempts = Math.Max(1, options.MaxAttempts);
        for (var attempt = 1; ; attempt++)
        {
            NoeModelException failure;
            var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
            timeout.CancelAfter(options.IdleTimeout);
            var keep = false;
            try
            {
                using var message = createRequest();
                var response = await invoker.SendAsync(message, timeout.Token).ConfigureAwait(false);
                if (response.IsSuccessStatusCode)
                {
                    keep = true;
                    return (response, timeout);
                }

                using (response)
                {
                    failure = await readFailure(response, timeout.Token).ConfigureAwait(false);
                }
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested)
            {
                throw;
            }
            catch (OperationCanceledException ex)
            {
                failure = new NoeModelException(NoeModelErrorKind.Transient,
                    $"The model provider did not respond within {options.IdleTimeout.TotalSeconds:0.#}s.", inner: ex) { Cause = NoeFailureCause.Timeout };
            }
            catch (HttpRequestException ex)
            {
                failure = new NoeModelException(NoeModelErrorKind.Transient,
                    $"Could not reach the model provider ({ex.HttpRequestError}).", inner: ex);
            }
            finally
            {
                if (!keep)
                {
                    timeout.Dispose();
                }
            }

            if ((failFastOnRateLimit && failure.Kind == NoeModelErrorKind.RateLimited) ||
                failure.Kind is not (NoeModelErrorKind.Transient or NoeModelErrorKind.RateLimited) || attempt >= attempts)
            {
                throw failure;
            }

            var backoff = failure.RetryAfter is { } wait && wait > TimeSpan.Zero
                ? wait
                : options.BaseRetryDelay * Math.Pow(2, attempt - 1) * (0.8 + (Random.Shared.NextDouble() * 0.4));
            if (backoff > options.MaxRetryDelay)
            {
                if (failure.RetryAfter is not null)
                {
                    throw failure; // The provider asks for a longer pause than we hold a turn open for.
                }

                backoff = options.MaxRetryDelay;
            }

            await Task.Delay(backoff, time, ct).ConfigureAwait(false);
        }
    }

    public static TimeSpan? GetRetryAfter(HttpResponseMessage response, TimeProvider time) =>
        response.Headers.RetryAfter is { } ra
            ? ra.Delta ?? (ra.Date is { } d ? d - time.GetUtcNow() : null)
            : null;

    /// <summary>Reads up to <paramref name="maxBytes"/> of an HTTP error body using <see cref="ArrayPool{T}.Shared"/>.</summary>
    public static async Task<T> ReadFailureAsync<T>(
        HttpResponseMessage response,
        int maxBytes,
        Func<ReadOnlyMemory<byte>, T> parse,
        T fallback,
        CancellationToken ct)
    {
        var rented = ArrayPool<byte>.Shared.Rent(Math.Max(1, maxBytes));
        try
        {
            await using var stream = await response.Content.ReadAsStreamAsync(ct).ConfigureAwait(false);
            var read = 0;
            int n;
            while (read < maxBytes && (n = await stream.ReadAsync(rented.AsMemory(read, maxBytes - read), ct).ConfigureAwait(false)) > 0)
            {
                read += n;
            }

            return parse(rented.AsMemory(0, read));
        }
        catch (Exception ex) when (ex is IOException or HttpRequestException or JsonException)
        {
            return fallback;
        }
        finally
        {
            ArrayPool<byte>.Shared.Return(rented);
        }
    }

    /// <summary>Reads an HTTP JSON response with a strict streaming byte cap before buffering into memory.</summary>
    public static async Task<JsonDocument?> ReadBoundedJsonAsync(HttpResponseMessage response, int maxBytes, CancellationToken ct)
    {
        if (response.Content.Headers.ContentLength is > 0 && response.Content.Headers.ContentLength > maxBytes)
        {
            return null;
        }

        var chunk = ArrayPool<byte>.Shared.Rent(16 * 1024);
        try
        {
            await using var stream = await response.Content.ReadAsStreamAsync(ct).ConfigureAwait(false);
            var writer = new ArrayBufferWriter<byte>(Math.Min(maxBytes, 16 * 1024));
            int read;
            while ((read = await stream.ReadAsync(chunk.AsMemory(0, 16 * 1024), ct).ConfigureAwait(false)) > 0)
            {
                if (writer.WrittenCount + read > maxBytes)
                {
                    return null;
                }

                chunk.AsSpan(0, read).CopyTo(writer.GetSpan(read));
                writer.Advance(read);
            }

            return JsonDocument.Parse(writer.WrittenMemory);
        }
        finally
        {
            ArrayPool<byte>.Shared.Return(chunk);
        }
    }

    public static Exception MapStreamFailure(Exception ex, TimeSpan idleTimeout, CancellationToken ct) => ex switch
    {
        OperationCanceledException when ct.IsCancellationRequested => new OperationCanceledException(ct),
        OperationCanceledException => new NoeModelException(NoeModelErrorKind.Transient,
            $"The model stream was idle for more than {idleTimeout.TotalSeconds:0.#}s.", inner: ex) { Cause = NoeFailureCause.Timeout },
        JsonException => new NoeModelException(NoeModelErrorKind.Other, "The model stream sent a malformed event.", inner: ex),
        _ => new NoeModelException(NoeModelErrorKind.Transient, "The model stream was interrupted.", inner: ex),
    };

    /// <summary>Reads all distinct user file attachments up front; returns a static empty map on text-only turns.</summary>
    public static async Task<IReadOnlyDictionary<NoeContentPart.File, byte[]>> ReadAttachmentFilesAsync(
        NoeModelRequest request, CancellationToken ct)
    {
        Dictionary<NoeContentPart.File, byte[]>? files = null;
        foreach (var message in request.Messages)
        {
            foreach (var part in message.Parts)
            {
                if (part is not NoeContentPart.File file || files?.ContainsKey(file) == true)
                {
                    continue;
                }

                try
                {
                    var info = new FileInfo(file.Path);
                    if (info.Length > NativeMedia.MaxFileBytes)
                    {
                        throw new NoeModelException(NoeModelErrorKind.InvalidRequest,
                            $"'{file.Name}' is larger than {NativeMedia.MaxFileBytes / (1024 * 1024)} MB.");
                    }

                    (files ??= []).Add(file, await File.ReadAllBytesAsync(file.Path, ct).ConfigureAwait(false));
                }
                catch (IOException ex)
                {
                    throw new NoeModelException(NoeModelErrorKind.InvalidRequest, $"'{file.Name}' could not be read.", inner: ex);
                }
                catch (UnauthorizedAccessException ex)
                {
                    throw new NoeModelException(NoeModelErrorKind.InvalidRequest, $"'{file.Name}' could not be read.", inner: ex);
                }
            }
        }

        return files ?? s_emptyFiles;
    }
}

/// <summary>Shared safe JSON element property accessors used across decoders and quota readers.</summary>
internal static class ProviderJson
{
    public static string? Str(JsonElement e, string name) =>
        e.ValueKind == JsonValueKind.Object && e.TryGetProperty(name, out var p) && p.ValueKind == JsonValueKind.String
            ? p.GetString()
            : null;

    public static string? Text(JsonElement e, string name, bool rejectControl = false)
    {
        var raw = Str(e, name);
        if (string.IsNullOrWhiteSpace(raw) || (rejectControl && raw.Any(char.IsControl)))
        {
            return null;
        }

        return raw.Trim();
    }

    public static long Num(JsonElement e, string name) =>
        e.ValueKind == JsonValueKind.Object && e.TryGetProperty(name, out var p) && p.ValueKind == JsonValueKind.Number &&
        p.TryGetInt64(out var v)
            ? v
            : 0;

    public static double? Double(JsonElement e, string name) =>
        e.ValueKind == JsonValueKind.Object && e.TryGetProperty(name, out var p) && p.ValueKind == JsonValueKind.Number &&
        p.TryGetDouble(out var v) && double.IsFinite(v)
            ? v
            : null;

    public static bool HasNum(JsonElement e, string name) =>
        e.ValueKind == JsonValueKind.Object && e.TryGetProperty(name, out var p) && p.ValueKind == JsonValueKind.Number;

    public static JsonElement Obj(JsonElement e, string name) =>
        e.ValueKind == JsonValueKind.Object && e.TryGetProperty(name, out var p) && p.ValueKind == JsonValueKind.Object
            ? p
            : default;

    public static JsonElement Prop(JsonElement e, string name) =>
        e.ValueKind == JsonValueKind.Object && e.TryGetProperty(name, out var p) ? p : default;

    public static DateTimeOffset? Time(JsonElement e, string name)
    {
        if (e.ValueKind != JsonValueKind.Object || !e.TryGetProperty(name, out var value))
        {
            return null;
        }

        if (value.ValueKind == JsonValueKind.Number && value.TryGetInt64(out var epoch) && epoch > 0)
        {
            return epoch > 100_000_000_000
                ? epoch < 253402300799999 ? DateTimeOffset.FromUnixTimeMilliseconds(epoch) : null
                : DateTimeOffset.FromUnixTimeSeconds(epoch);
        }

        return value.ValueKind == JsonValueKind.String &&
               DateTimeOffset.TryParse(value.GetString(), CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var at)
            ? at.ToUniversalTime()
            : null;
    }
}
