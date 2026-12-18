using System.Net;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using Noe.Provider.Antigravity.Network;

namespace Noe.Provider.Antigravity.Mcp;

/// <summary>Overall readiness of the configured profile MCP servers.</summary>
public enum AntigravityMcpReadinessOutcome
{
    /// <summary>Every configured server reached a terminal state (READY, ERROR or DISABLED_BY_ADMIN).</summary>
    Settled,

    /// <summary>At least one configured server is initializing or not yet reported.</summary>
    Pending,

    /// <summary>The probe itself failed (redirect, non-2xx, non-JSON or malformed body, transport error).</summary>
    Failed,

    /// <summary>The bounded wait ended while servers were still pending.</summary>
    TimedOut,
}

/// <summary>One GetMcpServerStates observation, evaluated against the configured server names.</summary>
public sealed record AntigravityMcpReadinessSnapshot(
    AntigravityMcpReadinessOutcome Outcome,
    IReadOnlyList<string> PendingServers,
    IReadOnlyList<string> ReadyServers,
    IReadOnlyList<string> FailedServers,
    IReadOnlyList<string> DisabledServers,
    int? HttpStatus,
    string? Error,
    bool Retryable)
{
    public bool Settled => Outcome == AntigravityMcpReadinessOutcome.Settled;

    internal static AntigravityMcpReadinessSnapshot Failure(int? status, string error, bool retryable) =>
        new(AntigravityMcpReadinessOutcome.Failed, [], [], [], [], status, error, retryable);
}

/// <summary>Result of a bounded readiness wait.</summary>
public sealed record AntigravityMcpReadinessResult(
    AntigravityMcpReadinessOutcome Outcome,
    AntigravityMcpReadinessSnapshot LastSnapshot,
    int Attempts,
    TimeSpan Elapsed);

/// <summary>Connect-RPC MCP readiness probe for the agy language server.</summary>
public interface IMcpReadinessClient
{
    /// <summary>Issues one GetMcpServerStates call and classifies it.</summary>
    Task<AntigravityMcpReadinessSnapshot> ProbeOnceAsync(Uri baseUri, IReadOnlyList<string> serverNames, CancellationToken ct);

    /// <summary>Polls on a bounded <see cref="TimeProvider"/> schedule until settled, failed or timed out.</summary>
    Task<AntigravityMcpReadinessResult> WaitUntilSettledAsync(Uri baseUri, IReadOnlyList<string> serverNames, CancellationToken ct);
}

/// <summary>
/// POSTs <c>{}</c> to <c>/exa.language_server_pb.LanguageServerService/GetMcpServerStates</c> with
/// <c>Connect-Protocol-Version: 1</c>. Redirects are never followed (the default handler disables them and any 3xx or
/// a changed request URI is a failure), plain HTTP is loopback-only unless explicitly allowed, and the poll loop is
/// bounded by a <see cref="TimeProvider"/> deadline.
/// </summary>
public sealed class AntigravityMcpReadinessClient : IMcpReadinessClient, IDisposable
{
    private static readonly HashSet<string> TerminalStatuses = new(StringComparer.Ordinal)
    {
        ReadyStatus, ErrorStatus, DisabledStatus,
    };

    private const string ReadyStatus = "MCP_SERVER_STATUS_READY";
    private const string ErrorStatus = "MCP_SERVER_STATUS_ERROR";
    private const string DisabledStatus = "MCP_SERVER_STATUS_DISABLED_BY_ADMIN";
    private const int MaxResponseBytes = 1024 * 1024;

    private readonly HttpClient _httpClient;
    private readonly AntigravityMcpReadinessOptions _options;
    private readonly TimeProvider _timeProvider;

    /// <param name="options">Polling bounds.</param>
    /// <param name="handler">Optional handler (tests). When null a <see cref="SocketsHttpHandler"/> with redirects, proxies and cookies disabled is used.</param>
    /// <param name="timeProvider">Clock for the poll schedule and deadline.</param>
    public AntigravityMcpReadinessClient(
        AntigravityMcpReadinessOptions? options = null,
        HttpMessageHandler? handler = null,
        TimeProvider? timeProvider = null)
    {
        _options = options ?? new AntigravityMcpReadinessOptions();
        _timeProvider = timeProvider ?? TimeProvider.System;
        handler ??= new SocketsHttpHandler
        {
            AllowAutoRedirect = false,
            UseProxy = false,
            UseCookies = false,
            AutomaticDecompression = DecompressionMethods.None,
            PooledConnectionLifetime = TimeSpan.FromMinutes(2),
        };
        if (handler is HttpClientHandler clientHandler)
            clientHandler.AllowAutoRedirect = false;
        if (handler is SocketsHttpHandler socketsHandler)
            socketsHandler.AllowAutoRedirect = false;

        _httpClient = new HttpClient(handler, disposeHandler: true) { Timeout = _options.RequestTimeout };
    }

    public async Task<AntigravityMcpReadinessSnapshot> ProbeOnceAsync(Uri baseUri, IReadOnlyList<string> serverNames, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(serverNames);
        var validated = AntigravityEndpointHelper.ValidateBaseUri(baseUri, _options.AllowNonLoopbackHttp);
        var requestUri = AntigravityEndpointHelper.GetMcpServerStatesUri(validated);

        using var request = new HttpRequestMessage(HttpMethod.Post, requestUri)
        {
            Content = new StringContent("{}", Encoding.UTF8, "application/json"),
        };
        request.Content.Headers.ContentType = new MediaTypeHeaderValue("application/json");
        request.Headers.TryAddWithoutValidation("Connect-Protocol-Version", "1");

        // HttpClient.Timeout stops at the response headers (ResponseHeadersRead); this bounds the body read as well.
        using var requestTimeout = new CancellationTokenSource(_options.RequestTimeout);
        using var linked = CancellationTokenSource.CreateLinkedTokenSource(ct, requestTimeout.Token);

        HttpResponseMessage response;
        try
        {
            response = await _httpClient.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, linked.Token).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        {
            return AntigravityMcpReadinessSnapshot.Failure(null, "GetMcpServerStates request timed out.", retryable: true);
        }
        catch (HttpRequestException ex)
        {
            return AntigravityMcpReadinessSnapshot.Failure(null, $"GetMcpServerStates transport error: {ex.HttpRequestError}.", retryable: true);
        }

        using (response)
        {
            int status = (int)response.StatusCode;
            if (AntigravityEndpointHelper.IsRedirect(response.StatusCode))
                return AntigravityMcpReadinessSnapshot.Failure(status, "Redirect blocked: local Connect-RPC never follows 3xx.", retryable: false);
            if (response.RequestMessage?.RequestUri is { } finalUri && finalUri != requestUri)
                return AntigravityMcpReadinessSnapshot.Failure(status, "Redirect blocked: request URI changed in flight.", retryable: false);
            if (status >= 500)
                return AntigravityMcpReadinessSnapshot.Failure(status, $"GetMcpServerStates returned HTTP {status}.", retryable: true);
            if (status != 200)
                return AntigravityMcpReadinessSnapshot.Failure(status, $"GetMcpServerStates returned HTTP {status}.", retryable: false);

            var mediaType = response.Content.Headers.ContentType?.MediaType;
            if (!string.Equals(mediaType, "application/json", StringComparison.OrdinalIgnoreCase))
                return AntigravityMcpReadinessSnapshot.Failure(status, $"GetMcpServerStates returned non-JSON content '{mediaType ?? "<none>"}'.", retryable: false);

            byte[] body;
            try
            {
                body = await ReadBoundedAsync(response.Content, linked.Token).ConfigureAwait(false);
            }
            catch (InvalidDataException ex)
            {
                return AntigravityMcpReadinessSnapshot.Failure(status, ex.Message, retryable: false);
            }
            catch (OperationCanceledException) when (!ct.IsCancellationRequested)
            {
                return AntigravityMcpReadinessSnapshot.Failure(status, "GetMcpServerStates response body timed out.", retryable: true);
            }
            catch (Exception ex) when (ex is IOException or HttpRequestException)
            {
                // A reset or truncated body is a transient transport fault, never an exception out of the poll loop.
                return AntigravityMcpReadinessSnapshot.Failure(status, $"GetMcpServerStates response body failed: {ex.GetType().Name}.", retryable: true);
            }

            return Evaluate(body, serverNames, status);
        }
    }

    public async Task<AntigravityMcpReadinessResult> WaitUntilSettledAsync(Uri baseUri, IReadOnlyList<string> serverNames, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(serverNames);
        var start = _timeProvider.GetTimestamp();
        int attempts = 0;
        AntigravityMcpReadinessSnapshot? last = null;

        while (true)
        {
            // First poll is immediate; then the early delays, then the steady cadence.
            var delay = attempts == 0
                ? TimeSpan.Zero
                : attempts - 1 < _options.EarlyPollDelays.Count ? _options.EarlyPollDelays[attempts - 1] : _options.SteadyPollDelay;
            if (last is not null && _timeProvider.GetElapsedTime(start) + delay > _options.Timeout)
            {
                var final = last.Outcome == AntigravityMcpReadinessOutcome.Failed
                    ? AntigravityMcpReadinessOutcome.Failed
                    : AntigravityMcpReadinessOutcome.TimedOut;
                return new AntigravityMcpReadinessResult(final, last, attempts, _timeProvider.GetElapsedTime(start));
            }

            if (last is not null && delay > TimeSpan.Zero)
                await Task.Delay(delay, _timeProvider, ct).ConfigureAwait(false);

            last = await ProbeOnceAsync(baseUri, serverNames, ct).ConfigureAwait(false);
            attempts++;

            if (last.Outcome == AntigravityMcpReadinessOutcome.Settled)
                return new AntigravityMcpReadinessResult(AntigravityMcpReadinessOutcome.Settled, last, attempts, _timeProvider.GetElapsedTime(start));
            if (last.Outcome == AntigravityMcpReadinessOutcome.Failed && !last.Retryable)
                return new AntigravityMcpReadinessResult(AntigravityMcpReadinessOutcome.Failed, last, attempts, _timeProvider.GetElapsedTime(start));
        }
    }

    /// <summary>Classifies a GetMcpServerStates JSON body against the configured names (pure; used by tests and the client).</summary>
    public static AntigravityMcpReadinessSnapshot Evaluate(ReadOnlySpan<byte> body, IReadOnlyList<string> serverNames, int? httpStatus = 200)
    {
        var statuses = new Dictionary<string, string>(StringComparer.Ordinal);
        try
        {
            var reader = new Utf8JsonReader(body, new JsonReaderOptions { MaxDepth = 16 });
            using var document = JsonDocument.ParseValue(ref reader);
            var root = document.RootElement;
            if (root.ValueKind != JsonValueKind.Object)
                return AntigravityMcpReadinessSnapshot.Failure(httpStatus, "GetMcpServerStates body is not a JSON object.", retryable: false);

            if (root.TryGetProperty("states", out var states))
            {
                if (states.ValueKind != JsonValueKind.Array)
                    return AntigravityMcpReadinessSnapshot.Failure(httpStatus, "GetMcpServerStates 'states' is not an array.", retryable: false);
                foreach (var state in states.EnumerateArray())
                {
                    if (state.ValueKind != JsonValueKind.Object
                        || !state.TryGetProperty("spec", out var spec) || spec.ValueKind != JsonValueKind.Object
                        || !spec.TryGetProperty("serverName", out var nameEl) || nameEl.ValueKind != JsonValueKind.String)
                        return AntigravityMcpReadinessSnapshot.Failure(httpStatus, "GetMcpServerStates state entry is malformed.", retryable: false);
                    var status = state.TryGetProperty("status", out var statusEl) && statusEl.ValueKind == JsonValueKind.String
                        ? statusEl.GetString()!
                        : "MCP_SERVER_STATUS_UNSPECIFIED";
                    statuses[nameEl.GetString()!] = status;
                }
            }
        }
        catch (JsonException ex)
        {
            return AntigravityMcpReadinessSnapshot.Failure(httpStatus, $"GetMcpServerStates body is not valid JSON: {ex.Message}", retryable: false);
        }

        var pending = new List<string>();
        var ready = new List<string>();
        var failed = new List<string>();
        var disabled = new List<string>();
        foreach (var name in serverNames)
        {
            if (!statuses.TryGetValue(name, out var status) || !TerminalStatuses.Contains(status))
                pending.Add(name);
            else if (status == ReadyStatus)
                ready.Add(name);
            else if (status == ErrorStatus)
                failed.Add(name);
            else
                disabled.Add(name);
        }

        var outcome = pending.Count == 0 ? AntigravityMcpReadinessOutcome.Settled : AntigravityMcpReadinessOutcome.Pending;
        return new AntigravityMcpReadinessSnapshot(outcome, pending, ready, failed, disabled, httpStatus, null, Retryable: outcome == AntigravityMcpReadinessOutcome.Pending);
    }

    public void Dispose() => _httpClient.Dispose();

    private static async Task<byte[]> ReadBoundedAsync(HttpContent content, CancellationToken ct)
    {
        if (content.Headers.ContentLength is > MaxResponseBytes)
            throw new InvalidDataException("GetMcpServerStates response exceeds the size bound.");
        await using var stream = await content.ReadAsStreamAsync(ct).ConfigureAwait(false);
        using var buffer = new MemoryStream();
        var chunk = new byte[16 * 1024];
        int read;
        while ((read = await stream.ReadAsync(chunk, ct).ConfigureAwait(false)) > 0)
        {
            if (buffer.Length + read > MaxResponseBytes)
                throw new InvalidDataException("GetMcpServerStates response exceeds the size bound.");
            buffer.Write(chunk, 0, read);
        }

        return buffer.ToArray();
    }
}
