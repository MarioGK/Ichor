using System.Net;
using System.Net.Http.Headers;
using System.Text.Json;
using Noe.Contracts.Ui;
using Noe.Identity.Sessions;
using Noe.Primitives;

namespace Noe.Web.Projections.Live;

/// <summary>Outcome of an unsaved credential check. <see cref="Error"/> is null when the key was accepted.</summary>
public sealed record ProviderProbeResult(IReadOnlyList<string> Models, string? Error);

/// <summary>
/// Verifies an unsaved provider API key by listing models on the provider's official endpoint. Listing models is free:
/// no completion is requested. Only fixed HTTPS endpoints are contacted, redirects are refused, nothing is persisted or
/// logged, and error messages never echo the key or the provider's response body.
/// </summary>
public sealed class ProviderConnectionProbe : IDisposable
{
    public const int MaxResponseBytes = 2 * 1024 * 1024;
    public const int MaxSecretLength = 4096;
    public const int MaxModels = 2000;
    private const int MaxModelIdLength = 200;
    private static readonly TimeSpan Deadline = TimeSpan.FromSeconds(15);

    private readonly IIdentityStore? _identity;
    private readonly HttpClient _http;

    /// <summary>DI constructor. Without an identity store every check fails closed.</summary>
    public ProviderConnectionProbe(IIdentityStore? identity = null)
        : this(identity, new SocketsHttpHandler
        {
            AllowAutoRedirect = false,
            UseCookies = false,
            AutomaticDecompression = DecompressionMethods.None,
            PooledConnectionLifetime = TimeSpan.FromMinutes(5),
            ConnectTimeout = TimeSpan.FromSeconds(10),
            MaxResponseHeadersLength = 64,
        }, disposeHandler: true)
    {
    }

    private ProviderConnectionProbe(IIdentityStore? identity, HttpMessageHandler handler, bool disposeHandler)
    {
        _identity = identity;
        _http = new HttpClient(handler, disposeHandler) { Timeout = Timeout.InfiniteTimeSpan };
    }

    /// <summary>Test seam: send requests through <paramref name="handler"/> instead of the network.</summary>
    public static ProviderConnectionProbe WithHandler(IIdentityStore identity, HttpMessageHandler handler) =>
        new(identity, handler, disposeHandler: false);

    public void Dispose() => _http.Dispose();

    private sealed record Endpoint(Uri Uri, Action<HttpRequestHeaders, string> Authorize, Func<JsonElement, IEnumerable<string>> Parse);

    private static readonly Endpoint OpenAi = new(new("https://api.openai.com/v1/models"), Bearer, DataIds);

    private static readonly IReadOnlyDictionary<string, Endpoint> Endpoints = new Dictionary<string, Endpoint>(StringComparer.Ordinal)
    {
        ["openai-responses"] = OpenAi,
        ["openai-chat"] = OpenAi,
        ["anthropic"] = new(new("https://api.anthropic.com/v1/models?limit=1000"), (h, key) =>
        {
            h.TryAddWithoutValidation("x-api-key", key);
            h.TryAddWithoutValidation("anthropic-version", "2023-06-01");
        }, DataIds),
        ["google-genai"] = new(new("https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000"),
            (h, key) => h.TryAddWithoutValidation("x-goog-api-key", key), GoogleModels),
        ["mistral"] = new(new("https://api.mistral.ai/v1/models"), Bearer, DataIds),
        ["xai"] = new(new("https://api.x.ai/v1/models"), Bearer, DataIds),
    };

    /// <summary>Provider types this probe can check.</summary>
    public static IReadOnlyCollection<string> SupportedProviderTypes => (IReadOnlyCollection<string>)Endpoints.Keys;

    public async Task<ProviderProbeResult> CheckAsync(ViewerContext viewer, string providerType, string secret, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(viewer);
        ct.ThrowIfCancellationRequested();

        if (!await IsActiveOwnerAsync(viewer, ct).ConfigureAwait(false))
            return Fail("Only an active workspace owner can check provider keys.");
        if (providerType is null || !Endpoints.TryGetValue(providerType, out var endpoint))
            return Fail("Unsupported provider.");
        var key = secret?.Trim() ?? "";
        if (key.Length == 0)
            return Fail("Enter an API key.");
        if (key.Length > MaxSecretLength || !key.All(c => c is > ' ' and < '\u007f'))
            return Fail("That does not look like an API key.");

        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(ct);
        deadline.CancelAfter(Deadline);
        try
        {
            using var request = new HttpRequestMessage(HttpMethod.Get, endpoint.Uri);
            request.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("application/json"));
            endpoint.Authorize(request.Headers, key);
            using var response = await _http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, deadline.Token)
                .ConfigureAwait(false);

            var status = (int)response.StatusCode;
            if (status is >= 300 and < 400) return Fail("The provider answered with an unexpected redirect.");
            if (response.StatusCode is HttpStatusCode.Unauthorized or HttpStatusCode.Forbidden)
                return Fail("The provider rejected this key.");
            if (response.StatusCode == HttpStatusCode.TooManyRequests)
                return Fail("The provider is rate limiting this key. Try again shortly.");
            if (!response.IsSuccessStatusCode)
                return Fail(status == 400 && providerType == "google-genai"
                    ? "The provider rejected this key."
                    : $"The provider returned HTTP {status}.");
            if (response.Content.Headers.ContentLength is > MaxResponseBytes)
                return Fail("The provider's model list was too large.");

            var body = await ReadCappedAsync(response.Content, deadline.Token).ConfigureAwait(false);
            if (body is null) return Fail("The provider's model list was too large.");

            List<string> models;
            try
            {
                using var doc = JsonDocument.Parse(body, new JsonDocumentOptions { MaxDepth = 32 });
                models = endpoint.Parse(doc.RootElement)
                    .Where(IsSafeModelId)
                    .Distinct(StringComparer.Ordinal)
                    .Order(StringComparer.Ordinal)
                    .Take(MaxModels)
                    .ToList();
            }
            catch (JsonException)
            {
                return Fail("The provider returned an unreadable model list.");
            }
            return new(models, null);
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            throw;
        }
        catch (OperationCanceledException)
        {
            return Fail("The provider did not answer in time.");
        }
        catch (HttpRequestException)
        {
            return Fail("Could not reach the provider.");
        }
        catch (IOException)
        {
            return Fail("Could not reach the provider.");
        }
    }

    private async ValueTask<bool> IsActiveOwnerAsync(ViewerContext viewer, CancellationToken ct)
    {
        if (_identity is null || viewer.Role != WorkspaceRole.Owner) return false;
        return await _identity.ExecuteAsync(tx =>
            tx.FindMember(viewer.WorkspaceId, viewer.UserId) is { RemovedAt: null, Role: WorkspaceRole.Owner } &&
            tx.FindUser(viewer.UserId)?.Account is { DisabledAt: null }, ct).ConfigureAwait(false);
    }

    private static async Task<byte[]?> ReadCappedAsync(HttpContent content, CancellationToken ct)
    {
        await using var stream = await content.ReadAsStreamAsync(ct).ConfigureAwait(false);
        using var buffer = new MemoryStream();
        var chunk = new byte[16 * 1024];
        int read;
        while ((read = await stream.ReadAsync(chunk, ct).ConfigureAwait(false)) > 0)
        {
            if (buffer.Length + read > MaxResponseBytes) return null;
            buffer.Write(chunk, 0, read);
        }
        return buffer.ToArray();
    }

    private static ProviderProbeResult Fail(string error) => new([], error);

    private static void Bearer(HttpRequestHeaders headers, string key) =>
        headers.Authorization = new AuthenticationHeaderValue("Bearer", key);

    private static IEnumerable<string> DataIds(JsonElement root)
    {
        if (root.ValueKind != JsonValueKind.Object || !root.TryGetProperty("data", out var data) ||
            data.ValueKind != JsonValueKind.Array)
            throw new JsonException();
        foreach (var item in data.EnumerateArray())
            if (item.ValueKind == JsonValueKind.Object && item.TryGetProperty("id", out var id) &&
                id.ValueKind == JsonValueKind.String)
                yield return id.GetString()!;
    }

    private static IEnumerable<string> GoogleModels(JsonElement root)
    {
        if (root.ValueKind != JsonValueKind.Object) throw new JsonException();
        if (!root.TryGetProperty("models", out var models)) yield break;
        if (models.ValueKind != JsonValueKind.Array) throw new JsonException();
        foreach (var item in models.EnumerateArray())
        {
            if (item.ValueKind != JsonValueKind.Object || !item.TryGetProperty("name", out var name) ||
                name.ValueKind != JsonValueKind.String)
                continue;
            if (item.TryGetProperty("supportedGenerationMethods", out var methods) &&
                methods.ValueKind == JsonValueKind.Array &&
                !methods.EnumerateArray().Any(m => m.ValueKind == JsonValueKind.String && m.GetString() == "generateContent"))
                continue;
            var value = name.GetString()!;
            yield return value.StartsWith("models/", StringComparison.Ordinal) ? value["models/".Length..] : value;
        }
    }

    private static bool IsSafeModelId(string id) =>
        id.Length is > 0 and <= MaxModelIdLength && id.All(c => c is > ' ' and < '\u007f');
}
