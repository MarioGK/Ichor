using System.Net;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;

namespace Noe.Provider.OpenCode.Probe;

/// <summary>
/// Direct HTTP probe for OpenCode v1 (<c>/global/health</c>) and v2 (<c>/api/info</c>) servers.
/// Strictly validates <c>application/json</c> Content-Type and response payload shape so SPA HTML
/// <c>200 OK</c> fallback pages are never misclassified as OpenCode servers (Astra H15).
/// </summary>
public sealed class OpenCodeVersionProbe : IDisposable
{
    public const string V2InfoPath = "/api/info";
    public const string V1HealthPath = "/global/health";
    public const string BasicAuthUsername = "opencode";
    public const int MaxProbeResponseBytes = 64 * 1024;

    private static readonly string[] ProbeEndpoints = [V2InfoPath, V1HealthPath];

    private readonly HttpClient _httpClient;
    private readonly bool _ownsHttpClient;
    private readonly TimeProvider _timeProvider;

    /// <summary>
    /// Creates a probe backed by a default <see cref="SocketsHttpHandler"/> with <c>AllowAutoRedirect = false</c>.
    /// </summary>
    public OpenCodeVersionProbe(TimeProvider? timeProvider = null)
        : this(CreateDefaultHandler(), disposeHandler: true, timeProvider)
    {
    }

    /// <summary>
    /// Creates a probe using an injected <see cref="HttpMessageHandler"/> (e.g. for replay/unit tests).
    /// Note: callers supplying a custom handler should keep <c>AllowAutoRedirect = false</c>; non-200
    /// responses including 3xx redirects are also explicitly rejected by classification.
    /// </summary>
    public OpenCodeVersionProbe(
        HttpMessageHandler handler,
        bool disposeHandler = false,
        TimeProvider? timeProvider = null)
    {
        ArgumentNullException.ThrowIfNull(handler);
        _httpClient = new HttpClient(handler, disposeHandler)
        {
            Timeout = Timeout.InfiniteTimeSpan,
        };
        _ownsHttpClient = true;
        _timeProvider = timeProvider ?? TimeProvider.System;
    }

    // A default adapter shares the probe's warm connection pool for REST and SSE.
    internal HttpClient HttpClient => _httpClient;

    /// <summary>
    /// Creates the direct transport used by OpenCode probes, REST and event streams.
    /// </summary>
    public static SocketsHttpHandler CreateDefaultHandler() => new()
    {
        AllowAutoRedirect = false,
        UseCookies = false,
        UseProxy = false,
        EnableMultipleHttp2Connections = true,
        PooledConnectionLifetime = TimeSpan.FromMinutes(15),
        PooledConnectionIdleTimeout = TimeSpan.FromMinutes(2),
        ConnectTimeout = TimeSpan.FromSeconds(5),
        AutomaticDecompression = DecompressionMethods.None,
    };

    /// <summary>
    /// Creates the UTF-8 Basic authorization header value expected by OpenCode 1.x and 2.x.
    /// </summary>
    public static AuthenticationHeaderValue CreateBasicAuthHeader(string password)
    {
        ArgumentNullException.ThrowIfNull(password);
        var encoded = Convert.ToBase64String(Encoding.UTF8.GetBytes($"{BasicAuthUsername}:{password}"));
        return new AuthenticationHeaderValue("Basic", encoded);
    }

    internal async Task<OpenCodeProbeResult> ProbeWhenReadyAsync(
        string serverUrl, OpenCodeProbeOptions options, CancellationToken cancellationToken)
    {
        // A local listener can announce its URL just before it starts accepting connections.
        // Only retry transport failures during attachment, never a rejected HTTP response.
        var start = _timeProvider.GetTimestamp();
        var result = await ProbeServerAsync(serverUrl, options, cancellationToken).ConfigureAwait(false);
        if (result.Status != OpenCodeProbeStatus.Unreachable || !new Uri(serverUrl).IsLoopback)
        {
            return result;
        }

        var budget = options.RequestTimeout > TimeSpan.Zero ? options.RequestTimeout : TimeSpan.FromSeconds(5);
        for (var delayMs = 20; delayMs <= 160 && result.Status == OpenCodeProbeStatus.Unreachable; delayMs *= 2)
        {
            var delay = TimeSpan.FromMilliseconds(delayMs);
            if (_timeProvider.GetElapsedTime(start) + delay >= budget)
            {
                break;
            }

            await Task.Delay(delay, _timeProvider, cancellationToken).ConfigureAwait(false);
            var remaining = budget - _timeProvider.GetElapsedTime(start);
            if (remaining <= TimeSpan.Zero)
            {
                break;
            }

            result = await ProbeServerAsync(serverUrl, options with { RequestTimeout = remaining }, cancellationToken)
                .ConfigureAwait(false);
        }

        return result;
    }

    /// <summary>
    /// Probes an OpenCode HTTP server at <paramref name="serverUrl"/> by checking <c>/api/info</c>
    /// and then <c>/global/health</c>. Never echoes URLs or credentials in error details.
    /// </summary>
    public async Task<OpenCodeProbeResult> ProbeServerAsync(
        string serverUrl,
        OpenCodeProbeOptions? options = null,
        CancellationToken cancellationToken = default)
    {
        if (string.IsNullOrWhiteSpace(serverUrl) ||
            !Uri.TryCreate(serverUrl.Trim(), UriKind.Absolute, out var baseUri) ||
            (baseUri.Scheme != Uri.UriSchemeHttp && baseUri.Scheme != Uri.UriSchemeHttps))
        {
            return OpenCodeProbeResult.Failed(
                OpenCodeProbeStatus.InvalidUrl,
                "The OpenCode server URL is not a valid http:// or https:// URL.");
        }

        if (!string.IsNullOrEmpty(baseUri.UserInfo))
        {
            return OpenCodeProbeResult.Failed(
                OpenCodeProbeStatus.InvalidUrl,
                "The OpenCode server URL must not contain embedded credentials.");
        }

        var timeout = options?.RequestTimeout ?? TimeSpan.FromSeconds(5);
        if (timeout <= TimeSpan.Zero)
        {
            timeout = TimeSpan.FromSeconds(5);
        }

        AuthenticationHeaderValue? authHeader = !string.IsNullOrEmpty(options?.ServerPassword)
            ? CreateBasicAuthHeader(options.ServerPassword)
            : null;

        foreach (var endpointPath in ProbeEndpoints)
        {
            var endpointUri = BuildEndpointUri(baseUri, endpointPath);
            using var request = new HttpRequestMessage(HttpMethod.Get, endpointUri);
            request.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("application/json"));
            if (authHeader is not null)
            {
                request.Headers.Authorization = authHeader;
            }

            using var timeoutCts = new CancellationTokenSource(timeout, _timeProvider);
            using var linkedCts = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken, timeoutCts.Token);

            HttpResponseMessage response;
            try
            {
                response = await _httpClient
                    .SendAsync(request, HttpCompletionOption.ResponseHeadersRead, linkedCts.Token)
                    .ConfigureAwait(false);
            }
            catch (OperationCanceledException) when (!cancellationToken.IsCancellationRequested && timeoutCts.IsCancellationRequested)
            {
                return OpenCodeProbeResult.Failed(
                    OpenCodeProbeStatus.TimedOut,
                    "Timed out while checking the OpenCode server version.");
            }
            catch (OperationCanceledException)
            {
                throw;
            }
            catch (HttpRequestException)
            {
                return OpenCodeProbeResult.Failed(
                    OpenCodeProbeStatus.Unreachable,
                    "Couldn't reach the OpenCode server.");
            }

            using (response)
            {
                string? body;
                try
                {
                    body = await OpenCodeHttpHelpers.TryReadBoundedStringAsync(response.Content, MaxProbeResponseBytes, linkedCts.Token)
                        .ConfigureAwait(false);
                }
                catch (OperationCanceledException) when (!cancellationToken.IsCancellationRequested && timeoutCts.IsCancellationRequested)
                {
                    return OpenCodeProbeResult.Failed(
                        OpenCodeProbeStatus.TimedOut,
                        "Timed out while checking the OpenCode server version.");
                }
                catch (OperationCanceledException)
                {
                    throw;
                }
                catch (HttpRequestException)
                {
                    return OpenCodeProbeResult.Failed(
                        OpenCodeProbeStatus.Unreachable,
                        "Couldn't reach the OpenCode server.");
                }

                if (body is null)
                {
                    return OpenCodeProbeResult.Failed(
                        OpenCodeProbeStatus.NotOpenCode,
                        "The server response exceeded the maximum allowed probe payload size.");
                }

                var contentType = response.Content.Headers.ContentType?.ToString();
                var classified = ClassifyResponse(endpointPath, response.StatusCode, contentType, body);

                if (classified.Status == OpenCodeProbeStatus.Unauthorized)
                {
                    return classified;
                }

                if (classified.IsSuccess)
                {
                    return classified;
                }
            }
        }

        return OpenCodeProbeResult.Failed(
            OpenCodeProbeStatus.NotOpenCode,
            "The server did not identify itself as OpenCode.");
    }

    /// <summary>
    /// Classifies a single probe HTTP response against strict Content-Type and JSON schema requirements.
    /// </summary>
    public static OpenCodeProbeResult ClassifyResponse(
        string endpointPath,
        HttpStatusCode statusCode,
        string? contentType,
        string? body)
    {
        if (statusCode == HttpStatusCode.Unauthorized)
        {
            return OpenCodeProbeResult.Failed(
                OpenCodeProbeStatus.Unauthorized,
                "401 Unauthorized: the OpenCode server rejected the password.");
        }

        // Reject all non-200 responses (including 3xx redirects, 404, 5xx).
        if (statusCode != HttpStatusCode.OK)
        {
            return OpenCodeProbeResult.Failed(
                OpenCodeProbeStatus.NotOpenCode,
                "The server did not identify itself as OpenCode.");
        }

        // CRITICAL (Astra H15): Cross-version paths serve SPA HTML 200 OK; require strict application/json.
        if (!IsApplicationJsonContentType(contentType) || string.IsNullOrWhiteSpace(body))
        {
            return OpenCodeProbeResult.Failed(
                OpenCodeProbeStatus.NotOpenCode,
                "The server did not return an application/json OpenCode payload.");
        }

        JsonDocument document;
        try
        {
            document = JsonDocument.Parse(body);
        }
        catch (JsonException)
        {
            return OpenCodeProbeResult.Failed(
                OpenCodeProbeStatus.NotOpenCode,
                "The server returned malformed JSON.");
        }

        using (document)
        {
            if (document.RootElement.ValueKind != JsonValueKind.Object)
            {
                return OpenCodeProbeResult.Failed(
                    OpenCodeProbeStatus.NotOpenCode,
                    "The server JSON payload was not an object.");
            }

            return endpointPath switch
            {
                V2InfoPath => ClassifyApiInfoPayload(document.RootElement),
                V1HealthPath => ClassifyGlobalHealthPayload(document.RootElement),
                _ => OpenCodeProbeResult.Failed(
                    OpenCodeProbeStatus.NotOpenCode,
                    "Unsupported OpenCode probe endpoint."),
            };
        }
    }

    /// <summary>
    /// Classifies <c>opencode --version</c> CLI stdout output.
    /// </summary>
    public static OpenCodeProbeResult ClassifyCliVersionOutput(string? stdout)
    {
        if (!OpenCodeSemanticVersion.TryExtractFromCliOutput(stdout, out var version))
        {
            return OpenCodeProbeResult.Failed(
                OpenCodeProbeStatus.NotOpenCode,
                "Unable to determine OpenCode version from `opencode --version` output.");
        }

        var generation = version.Major >= 2 ? OpenCodeGeneration.V2 : OpenCodeGeneration.V1;
        return OpenCodeProbeResult.Succeeded(generation, version);
    }

    private static OpenCodeProbeResult ClassifyApiInfoPayload(JsonElement root)
    {
        // OpenCode 2.x /api/info requires { "version": string, "pid": integer }.
        if (!root.TryGetProperty("version", out var versionElement) ||
            versionElement.ValueKind != JsonValueKind.String)
        {
            return OpenCodeProbeResult.Failed(
                OpenCodeProbeStatus.NotOpenCode,
                "The /api/info payload is missing a string version field.");
        }

        if (!root.TryGetProperty("pid", out var pidElement) ||
            pidElement.ValueKind != JsonValueKind.Number ||
            !pidElement.TryGetInt32(out var pid) ||
            pid <= 0)
        {
            return OpenCodeProbeResult.Failed(
                OpenCodeProbeStatus.NotOpenCode,
                "The /api/info payload is missing a valid integer pid field.");
        }

        if (!OpenCodeSemanticVersion.TryParse(versionElement.GetString(), out var version))
        {
            return OpenCodeProbeResult.Failed(
                OpenCodeProbeStatus.NotOpenCode,
                "The /api/info payload contained an invalid semantic version.");
        }

        var generation = version.Major >= 2 ? OpenCodeGeneration.V2 : OpenCodeGeneration.V1;
        return OpenCodeProbeResult.Succeeded(generation, version, serverPid: pid, matchedEndpoint: V2InfoPath);
    }

    private static OpenCodeProbeResult ClassifyGlobalHealthPayload(JsonElement root)
    {
        // OpenCode 1.x /global/health requires { "healthy": true, "version": string }.
        if (!root.TryGetProperty("healthy", out var healthyElement) ||
            healthyElement.ValueKind != JsonValueKind.True)
        {
            return OpenCodeProbeResult.Failed(
                OpenCodeProbeStatus.NotOpenCode,
                "The /global/health payload did not report healthy=true.");
        }

        if (!root.TryGetProperty("version", out var versionElement) ||
            versionElement.ValueKind != JsonValueKind.String)
        {
            return OpenCodeProbeResult.Failed(
                OpenCodeProbeStatus.NotOpenCode,
                "The /global/health payload is missing a string version field.");
        }

        if (!OpenCodeSemanticVersion.TryParse(versionElement.GetString(), out var version))
        {
            return OpenCodeProbeResult.Failed(
                OpenCodeProbeStatus.NotOpenCode,
                "The /global/health payload contained an invalid semantic version.");
        }

        var generation = version.Major >= 2 ? OpenCodeGeneration.V2 : OpenCodeGeneration.V1;
        return OpenCodeProbeResult.Succeeded(generation, version, serverPid: null, matchedEndpoint: V1HealthPath);
    }

    private static bool IsApplicationJsonContentType(string? contentType)
    {
        if (string.IsNullOrWhiteSpace(contentType))
        {
            return false;
        }

        var semicolonIndex = contentType.IndexOf(';');
        var mediaType = (semicolonIndex >= 0 ? contentType[..semicolonIndex] : contentType).Trim();
        return string.Equals(mediaType, "application/json", StringComparison.OrdinalIgnoreCase);
    }

    private static Uri BuildEndpointUri(Uri baseUri, string endpointPath)
    {
        var builder = new UriBuilder(baseUri)
        {
            Query = string.Empty,
            Fragment = string.Empty,
        };
        var trimmedPath = builder.Path.TrimEnd('/');
        builder.Path = $"{trimmedPath}{endpointPath}";
        return builder.Uri;
    }

    public void Dispose()
    {
        if (_ownsHttpClient)
        {
            _httpClient.Dispose();
        }
    }
}
