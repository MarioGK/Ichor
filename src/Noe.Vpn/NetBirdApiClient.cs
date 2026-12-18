using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Net.Sockets;
using System.Text.Json;
using System.Text.Json.Serialization.Metadata;
using Noe.Primitives;

namespace Noe.Vpn;

public sealed class NetBirdApiClient
{
    public const int MinSetupKeyExpiresInSeconds = 86400;
    public const int MaxSetupKeyExpiresInSeconds = 31536000;
    public const string OneOffSetupKeyType = "one-off";

    private const int MaxResponseBytes = 4 * 1024 * 1024;
    private const int MaxErrorBytes = 1024 * 1024;

    private readonly HttpClient _httpClient;
    private readonly NetBirdOptions _options;

    public NetBirdApiClient(HttpClient httpClient, NetBirdOptions options)
    {
        _httpClient = httpClient ?? throw new ArgumentNullException(nameof(httpClient));
        _options = options ?? throw new ArgumentNullException(nameof(options));

        if (!options.ManagementUrl.IsAbsoluteUri)
            throw new ArgumentException("NetBird management URL must be absolute.", nameof(options));

        bool isHttps = string.Equals(options.ManagementUrl.Scheme, Uri.UriSchemeHttps, StringComparison.OrdinalIgnoreCase);
        bool isLoopbackHttp = string.Equals(options.ManagementUrl.Scheme, Uri.UriSchemeHttp, StringComparison.OrdinalIgnoreCase)
            && (options.ManagementUrl.IsLoopback || string.Equals(options.ManagementUrl.Host, "localhost", StringComparison.OrdinalIgnoreCase));
        if (!isHttps && !isLoopbackHttp)
            throw new ArgumentException("NetBird management URL must use HTTPS (HTTP is allowed only for loopback).", nameof(options));

        if (httpClient.BaseAddress is null)
            httpClient.BaseAddress = EnsureTrailingSlash(options.ManagementUrl);
    }

    public static SocketsHttpHandler CreatePrimaryHandler() =>
        new()
        {
            AllowAutoRedirect = false,
            UseCookies = false,
            PooledConnectionLifetime = TimeSpan.FromMinutes(2)
        };

    internal async Task<IReadOnlyList<NetBirdProxyCluster>> GetReverseProxyClustersAsync(CancellationToken ct)
    {
        var result = await SendAndReadAsync(
            HttpMethod.Get,
            "api/reverse-proxies/clusters",
            NetBirdJsonContext.Default.ListNetBirdProxyCluster,
            ct);
        return result ?? [];
    }

    internal async Task<IReadOnlyList<NetBirdReverseProxyDomain>> GetReverseProxyDomainsAsync(CancellationToken ct)
    {
        var result = await SendAndReadAsync(
            HttpMethod.Get,
            "api/reverse-proxies/domains",
            NetBirdJsonContext.Default.ListNetBirdReverseProxyDomain,
            ct);
        return result ?? [];
    }

    internal async Task<IReadOnlyList<NetBirdProxyService>> ListReverseProxyServicesAsync(CancellationToken ct)
    {
        var result = await SendAndReadAsync(
            HttpMethod.Get,
            "api/reverse-proxies/services",
            NetBirdJsonContext.Default.ListNetBirdProxyService,
            ct);
        return result ?? [];
    }

    internal async Task<NetBirdProxyService> CreateReverseProxyServiceAsync(
        NetBirdCreateProxyServiceRequest request,
        CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(request);
        var result = await SendJsonAsync(
            HttpMethod.Post,
            "api/reverse-proxies/services",
            request,
            NetBirdJsonContext.Default.NetBirdCreateProxyServiceRequest,
            NetBirdJsonContext.Default.NetBirdProxyService,
            ct);
        return result ?? throw new InvalidDataException("NetBird returned an empty reverse proxy service response.");
    }

    internal async Task<NetBirdSetupKey> CreateSetupKeyAsync(
        NetBirdCreateSetupKeyRequest request,
        CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(request);

        if (!string.Equals(request.Type, OneOffSetupKeyType, StringComparison.Ordinal))
            throw new ArgumentException($"Setup key type must be '{OneOffSetupKeyType}'.", nameof(request));
        if (request.UsageLimit != 1)
            throw new ArgumentOutOfRangeException(nameof(request), "Setup key usage_limit must be 1.");
        if (request.Ephemeral)
            throw new ArgumentException("Sandbox setup keys must be non-ephemeral.", nameof(request));
        if (request.ExpiresIn < MinSetupKeyExpiresInSeconds || request.ExpiresIn > MaxSetupKeyExpiresInSeconds)
        {
            throw new ArgumentOutOfRangeException(
                nameof(request),
                $"NetBird OpenAPI requires expires_in between {MinSetupKeyExpiresInSeconds} and {MaxSetupKeyExpiresInSeconds} seconds.");
        }

        var result = await SendJsonAsync(
            HttpMethod.Post,
            "api/setup-keys",
            request,
            NetBirdJsonContext.Default.NetBirdCreateSetupKeyRequest,
            NetBirdJsonContext.Default.NetBirdSetupKey,
            ct);
        return result ?? throw new InvalidDataException("NetBird returned an empty setup key response.");
    }

    internal async Task<NetBirdSetupKey> RevokeSetupKeyAsync(
        string keyId,
        IReadOnlyList<string> autoGroups,
        CancellationToken ct)
    {
        NetBirdArgGuard.ValidateExternalId(keyId, nameof(keyId));
        ArgumentNullException.ThrowIfNull(autoGroups);

        var body = new NetBirdRevokeSetupKeyRequest(Revoked: true, AutoGroups: autoGroups);
        var result = await SendJsonAsync(
            HttpMethod.Put,
            $"api/setup-keys/{Uri.EscapeDataString(keyId)}",
            body,
            NetBirdJsonContext.Default.NetBirdRevokeSetupKeyRequest,
            NetBirdJsonContext.Default.NetBirdSetupKey,
            ct);
        return result ?? throw new InvalidDataException("NetBird returned an empty revoke setup key response.");
    }

    internal async Task<IReadOnlyList<NetBirdPeer>> ListPeersAsync(
        string? name = null,
        string? ip = null,
        CancellationToken ct = default)
    {
        var query = new List<string>(2);
        if (!string.IsNullOrWhiteSpace(name))
            query.Add($"name={Uri.EscapeDataString(name)}");
        if (!string.IsNullOrWhiteSpace(ip))
            query.Add($"ip={Uri.EscapeDataString(ip)}");

        string path = query.Count == 0 ? "api/peers" : $"api/peers?{string.Join('&', query)}";
        using var request = await CreateRequestAsync(HttpMethod.Get, path, ct);
        using var response = await SendCoreAsync(request, ct);
        var peers = await ReadPeersResponseAsync(response, NetBirdJsonContext.Default.ListNetBirdPeer, ct);
        foreach (var peer in peers)
            ValidatePeer(peer);
        return peers;
    }

    internal async Task<NetBirdPeer?> GetPeerByExternalIdAsync(string externalPeerId, CancellationToken ct)
    {
        NetBirdArgGuard.ValidateExternalId(externalPeerId, nameof(externalPeerId));
        using var request = await CreateRequestAsync(
            HttpMethod.Get, $"api/peers/{Uri.EscapeDataString(externalPeerId)}", ct);
        using var response = await SendCoreAsync(request, ct);
        if (response.StatusCode == HttpStatusCode.NotFound)
            return null;

        var peer = await ReadPeersResponseAsync(response, NetBirdJsonContext.Default.NetBirdPeer, ct);
        ValidatePeer(peer);
        if (!string.Equals(peer.Id, externalPeerId, StringComparison.Ordinal))
            throw new InvalidDataException("NetBird returned a different peer than requested.");
        return peer;
    }

    private static async Task<T> ReadPeersResponseAsync<T>(
        HttpResponseMessage response, JsonTypeInfo<T> type, CancellationToken ct) where T : class
    {
        if (!response.IsSuccessStatusCode)
            throw await CreateApiExceptionAsync(response, ct);
        if (response.StatusCode != HttpStatusCode.OK || response.Content.Headers.ContentRange is not null)
            throw new InvalidDataException("NetBird returned an incomplete peer response.");
        try
        {
            return await response.Content.ReadFromJsonAsync(type, ct)
                ?? throw new InvalidDataException("NetBird returned a null peer response.");
        }
        catch (JsonException ex)
        {
            throw new InvalidDataException("NetBird returned a malformed peer response.", ex);
        }
    }

    private static void ValidatePeer(NetBirdPeer? peer)
    {
        if (peer is null || string.IsNullOrWhiteSpace(peer.Name)
            || !IPAddress.TryParse(peer.Ip, out var ip) || ip.AddressFamily != AddressFamily.InterNetwork
            || ip.ToString() != peer.Ip
            || (!string.IsNullOrEmpty(peer.Ipv6)
                && (!IPAddress.TryParse(peer.Ipv6, out var ipv6) || ipv6.AddressFamily != AddressFamily.InterNetworkV6))
            || peer.Groups?.Any(g => g is null || string.IsNullOrWhiteSpace(g.Name)) == true)
            throw new InvalidDataException("NetBird returned an unmappable peer.");

        try
        {
            NetBirdArgGuard.ValidateExternalId(peer.Id, nameof(peer.Id));
        }
        catch (ArgumentException ex)
        {
            throw new InvalidDataException("NetBird returned an invalid peer ID.", ex);
        }
    }

    public async Task DeletePeerAsync(string externalPeerId, CancellationToken ct)
    {
        NetBirdArgGuard.ValidateExternalId(externalPeerId, nameof(externalPeerId));

        using var request = await CreateRequestAsync(
            HttpMethod.Delete,
            $"api/peers/{Uri.EscapeDataString(externalPeerId)}",
            ct);
        using var response = await SendCoreAsync(request, ct);

        // Per NetBird OpenAPI, DELETE /api/peers/{id} returns 200 with an empty body.
        // Treat 200, 204, and 404 as idempotent deletion success.
        if (response.StatusCode is HttpStatusCode.OK or HttpStatusCode.NoContent or HttpStatusCode.NotFound)
            return;

        throw await CreateApiExceptionAsync(response, ct);
    }

    private async Task<TResponse?> SendAndReadAsync<TResponse>(
        HttpMethod method,
        string relativePath,
        JsonTypeInfo<TResponse> responseTypeInfo,
        CancellationToken ct)
    {
        using var request = await CreateRequestAsync(method, relativePath, ct);
        using var response = await SendCoreAsync(request, ct);
        if (!response.IsSuccessStatusCode)
            throw await CreateApiExceptionAsync(response, ct);

        string payload = await response.Content.ReadAsStringAsync(ct);
        if (string.IsNullOrWhiteSpace(payload))
            return default;

        return JsonSerializer.Deserialize(payload, responseTypeInfo);
    }

    private async Task<TResponse?> SendJsonAsync<TRequest, TResponse>(
        HttpMethod method,
        string relativePath,
        TRequest body,
        JsonTypeInfo<TRequest> requestTypeInfo,
        JsonTypeInfo<TResponse> responseTypeInfo,
        CancellationToken ct)
    {
        using var request = await CreateRequestAsync(method, relativePath, ct);
        request.Content = JsonContent.Create(body, requestTypeInfo);

        using var response = await SendCoreAsync(request, ct);
        if (!response.IsSuccessStatusCode)
            throw await CreateApiExceptionAsync(response, ct);

        string payload = await response.Content.ReadAsStringAsync(ct);
        if (string.IsNullOrWhiteSpace(payload))
            return default;

        return JsonSerializer.Deserialize(payload, responseTypeInfo);
    }

    private async Task<HttpRequestMessage> CreateRequestAsync(
        HttpMethod method,
        string relativePath,
        CancellationToken ct)
    {
        var request = new HttpRequestMessage(method, BuildUri(relativePath));
        request.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("application/json"));

        if (_options.AdminTokenProvider is not null)
        {
            string? token = await _options.AdminTokenProvider(ct);
            if (!string.IsNullOrWhiteSpace(token))
            {
                NetBirdArgGuard.RejectControlOrNul(token, "AdminToken");
                request.Headers.Authorization = new AuthenticationHeaderValue("Token", token);
            }
        }

        return request;
    }

    private async Task<HttpResponseMessage> SendCoreAsync(HttpRequestMessage request, CancellationToken ct)
    {
        using var timeoutCts = new CancellationTokenSource(_options.RequestTimeout);
        using var linkedCts = CancellationTokenSource.CreateLinkedTokenSource(ct, timeoutCts.Token);
        var response = await _httpClient.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, linkedCts.Token);
        int limit = response.IsSuccessStatusCode ? MaxResponseBytes : MaxErrorBytes;
        try
        {
            // Keep the request timeout in force through the bounded read, including chunked bodies.
            await response.Content.LoadIntoBufferAsync(limit, linkedCts.Token);
            return response;
        }
        catch (HttpRequestException ex) when (ex.HttpRequestError == HttpRequestError.ConfigurationLimitExceeded)
        {
            response.Dispose();
            throw new InvalidDataException($"NetBird response exceeded the {limit} byte limit.", ex);
        }
        catch
        {
            response.Dispose();
            throw;
        }
    }

    private Uri BuildUri(string relativePath)
    {
        Uri baseUri = EnsureTrailingSlash(_options.ManagementUrl);
        return new Uri(baseUri, relativePath);
    }

    private static Uri EnsureTrailingSlash(Uri uri) =>
        uri.AbsoluteUri.EndsWith('/') ? uri : new Uri(uri.AbsoluteUri + "/");

    private static async Task<NetBirdApiException> CreateApiExceptionAsync(
        HttpResponseMessage response,
        CancellationToken ct)
    {
        string? requestId = response.Headers.TryGetValues("X-Request-Id", out var values)
            ? values.FirstOrDefault()
            : null;

        string? rawBody = null;
        string? parsedMessage = null;
        try
        {
            rawBody = await response.Content.ReadAsStringAsync(ct);
            if (!string.IsNullOrWhiteSpace(rawBody))
            {
                var error = JsonSerializer.Deserialize(rawBody, NetBirdJsonContext.Default.NetBirdErrorResponse);
                parsedMessage = error?.Message;
            }
        }
        catch (JsonException)
        {
            // Non-JSON error body is tolerated safely.
        }

        string message = !string.IsNullOrWhiteSpace(parsedMessage)
            ? parsedMessage
            : !string.IsNullOrWhiteSpace(response.ReasonPhrase)
                ? response.ReasonPhrase
                : response.StatusCode.ToString();

        var errorCode = response.StatusCode switch
        {
            HttpStatusCode.Conflict => NoeErrorCode.Conflict,
            HttpStatusCode.NotFound => NoeErrorCode.NotFound,
            HttpStatusCode.Unauthorized or HttpStatusCode.Forbidden => NoeErrorCode.PolicyDenied,
            HttpStatusCode.BadRequest or HttpStatusCode.PreconditionFailed => NoeErrorCode.ValidationFailed,
            HttpStatusCode.TooManyRequests => NoeErrorCode.RateLimited,
            _ => NoeErrorCode.ValidationFailed
        };

        if ((int)response.StatusCode is >= 300 and < 400)
        {
            message = $"Redirect ({(int)response.StatusCode}) refused to prevent credential leakage.";
            errorCode = NoeErrorCode.PolicyDenied;
        }

        return new NetBirdApiException(response.StatusCode, errorCode, message, requestId, rawBody);
    }
}
