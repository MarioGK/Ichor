using System.Net;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Noe.Provider.OpenCode.V2;

/// <summary>
/// A parsed message item from OpenCode v2 <c>GET /api/session/{id}/message?order=asc</c>.
/// Compatible with OpenCode v2.1+ where compaction messages omit the <c>recent</c> field.
/// </summary>
public sealed record OpenCodeV2Message(
    string Id,
    string Type,
    string? Text,
    string? Summary,
    string? Status,
    string? Reason,
    string? Recent,
    string? KeepMessageId,
    long? CreatedMs);

internal sealed record OpenCodeV2SessionInfo(
    string Id,
    string? ProjectId,
    string? Title,
    string? ModelId,
    string? ProviderId);

internal sealed record OpenCodeV2CompactResponse(
    bool Accepted,
    bool Conflict409,
    string? MessageId,
    string? ErrorTag,
    string? ErrorMessage);

/// <summary>
/// Direct HTTP JSON client for OpenCode 2.x REST endpoints (never ACP).
/// Validates session/message path segments against traversal, enforces <c>application/json</c>
/// (rejecting HTML 200 SPA traps and redirects), and handles v2 <c>409 Conflict</c> compaction races cleanly.
/// </summary>
internal sealed class OpenCodeV2HttpClient
{
    public const string EventStreamPath = "/api/event";

    private readonly HttpClient _httpClient;
    private readonly Uri _baseUri;
    private readonly string? _serverPassword;
    private readonly TimeSpan _requestTimeout;
    private readonly TimeProvider _timeProvider;

    public OpenCodeV2HttpClient(
        HttpClient httpClient,
        Uri baseUri,
        string? serverPassword,
        TimeSpan requestTimeout,
        TimeProvider timeProvider)
    {
        _httpClient = httpClient;
        _baseUri = baseUri;
        _serverPassword = serverPassword;
        _requestTimeout = requestTimeout > TimeSpan.Zero ? requestTimeout : TimeSpan.FromSeconds(30);
        _timeProvider = timeProvider;
    }

    public Uri BuildEventStreamUri() => OpenCodeHttpHelpers.BuildUri(_baseUri, EventStreamPath);

    public async Task<OpenCodeV2SessionInfo> CreateSessionAsync(string workspacePath, CancellationToken ct)
    {
        var payload = new JsonObject
        {
            ["location"] = new JsonObject
            {
                ["directory"] = workspacePath,
            },
        };

        var uri = OpenCodeHttpHelpers.BuildUri(_baseUri, "/api/session");
        using var doc = await SendJsonAsync(HttpMethod.Post, uri, payload, "v2.session.create", allowEmpty: false, ct)
            .ConfigureAwait(false);

        return ParseSessionInfo(doc!.RootElement, "v2.session.create");
    }

    public async Task<OpenCodeV2SessionInfo> GetSessionAsync(string sessionId, CancellationToken ct)
    {
        var safeSessionId = OpenCodeHttpHelpers.ValidatePathSegment(sessionId, nameof(sessionId));
        var uri = OpenCodeHttpHelpers.BuildUri(_baseUri, $"/api/session/{safeSessionId}");
        using var doc = await SendJsonAsync(HttpMethod.Get, uri, null, "v2.session.get", allowEmpty: false, ct)
            .ConfigureAwait(false);

        return ParseSessionInfo(doc!.RootElement, "v2.session.get");
    }

    public async Task<string?> PromptAsync(
        string sessionId,
        string text,
        string? delivery,
        CancellationToken ct)
    {
        var safeSessionId = OpenCodeHttpHelpers.ValidatePathSegment(sessionId, nameof(sessionId));
        var payload = new JsonObject
        {
            ["text"] = text,
        };

        if (!string.IsNullOrWhiteSpace(delivery))
        {
            payload["delivery"] = delivery;
        }

        var uri = OpenCodeHttpHelpers.BuildUri(_baseUri, $"/api/session/{safeSessionId}/prompt");
        using var doc = await SendJsonAsync(HttpMethod.Post, uri, payload, "v2.session.prompt", allowEmpty: true, ct)
            .ConfigureAwait(false);

        if (doc is null)
        {
            return null;
        }

        var dataEl = UnwrapDataObject(doc.RootElement);
        return OpenCodeHttpHelpers.ReadString(dataEl, "id");
    }

    public async Task AbortAsync(string sessionId, CancellationToken ct)
    {
        var safeSessionId = OpenCodeHttpHelpers.ValidatePathSegment(sessionId, nameof(sessionId));
        var uri = OpenCodeHttpHelpers.BuildUri(_baseUri, $"/api/session/{safeSessionId}/abort");
        using var _ = await SendJsonAsync(HttpMethod.Post, uri, new JsonObject(), "v2.session.abort", allowEmpty: true, ct)
            .ConfigureAwait(false);
    }

    public async Task<OpenCodeV2SessionInfo> ForkAsync(string sessionId, string? atMessageId, CancellationToken ct)
    {
        var safeSessionId = OpenCodeHttpHelpers.ValidatePathSegment(sessionId, nameof(sessionId));
        var payload = new JsonObject();
        if (!string.IsNullOrWhiteSpace(atMessageId))
        {
            var safeMessageId = OpenCodeHttpHelpers.ValidatePathSegment(atMessageId, nameof(atMessageId));
            payload["messageID"] = safeMessageId;
        }

        var uri = OpenCodeHttpHelpers.BuildUri(_baseUri, $"/api/session/{safeSessionId}/fork");
        using var doc = await SendJsonAsync(HttpMethod.Post, uri, payload, "v2.session.fork", allowEmpty: false, ct)
            .ConfigureAwait(false);

        return ParseSessionInfo(doc!.RootElement, "v2.session.fork");
    }

    public async Task<OpenCodeV2CompactResponse> CompactAsync(string sessionId, CancellationToken ct)
    {
        var safeSessionId = OpenCodeHttpHelpers.ValidatePathSegment(sessionId, nameof(sessionId));
        var uri = OpenCodeHttpHelpers.BuildUri(_baseUri, $"/api/session/{safeSessionId}/compact");

        using var request = new HttpRequestMessage(HttpMethod.Post, uri);
        OpenCodeHttpHelpers.ApplyStandardHeaders(request, _serverPassword);
        request.Content = new StringContent("{}", Encoding.UTF8, "application/json");

        using var timeoutCts = new CancellationTokenSource(_requestTimeout, _timeProvider);
        using var linkedCts = CancellationTokenSource.CreateLinkedTokenSource(ct, timeoutCts.Token);

        try
        {
            using var response = await _httpClient
                .SendAsync(request, HttpCompletionOption.ResponseHeadersRead, linkedCts.Token)
                .ConfigureAwait(false);

            OpenCodeHttpHelpers.EnsureNoRedirectOrHtmlTrap(response, "v2.session.compact");

            if (response.StatusCode == HttpStatusCode.Conflict)
            {
                var body = await OpenCodeHttpHelpers.ReadBoundedStringAsync(
                        response.Content,
                        OpenCodeHttpHelpers.MaxControlBodyBytes,
                        "v2.session.compact",
                        response.StatusCode,
                        linkedCts.Token)
                    .ConfigureAwait(false);
                string? tag = null;
                string? msg = null;
                if (!string.IsNullOrWhiteSpace(body) &&
                    OpenCodeHttpHelpers.IsApplicationJson(response.Content.Headers.ContentType?.ToString()))
                {
                    try
                    {
                        using var conflictDoc = JsonDocument.Parse(body);
                        tag = OpenCodeHttpHelpers.ReadString(conflictDoc.RootElement, "_tag");
                        msg = OpenCodeHttpHelpers.ReadString(conflictDoc.RootElement, "message");
                    }
                    catch (JsonException)
                    {
                        // Ignore malformed conflict body; 409 status is authoritative.
                    }
                }

                return new OpenCodeV2CompactResponse(
                    Accepted: false,
                    Conflict409: true,
                    MessageId: null,
                    ErrorTag: tag ?? "CompactionAlreadyRunningError",
                    ErrorMessage: msg ?? "A compaction is already in progress.");
            }

            using var doc = await OpenCodeHttpHelpers.ReadValidatedJsonAsync(
                response,
                "v2.session.compact",
                allowEmptyOrNoContent: true,
                linkedCts.Token,
                maxBytes: OpenCodeHttpHelpers.MaxControlBodyBytes).ConfigureAwait(false);

            string? messageId = null;
            if (doc is not null)
            {
                var dataEl = UnwrapDataObject(doc.RootElement);
                messageId = OpenCodeHttpHelpers.ReadString(dataEl, "id");
            }

            return new OpenCodeV2CompactResponse(
                Accepted: true,
                Conflict409: false,
                MessageId: messageId,
                ErrorTag: null,
                ErrorMessage: null);
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested && timeoutCts.IsCancellationRequested)
        {
            throw new TimeoutException($"OpenCode v2 operation 'v2.session.compact' timed out after {_requestTimeout.TotalSeconds:F1}s.");
        }
    }

    public async Task<IReadOnlyList<OpenCodeV2Message>> ListMessagesAsync(
        string sessionId,
        string order = "asc",
        CancellationToken ct = default)
    {
        var safeSessionId = OpenCodeHttpHelpers.ValidatePathSegment(sessionId, nameof(sessionId));
        var uri = OpenCodeHttpHelpers.BuildUri(
            _baseUri,
            $"/api/session/{safeSessionId}/message",
            [new KeyValuePair<string, string?>("order", order)]);

        using var doc = await SendJsonAsync(
                HttpMethod.Get,
                uri,
                null,
                "v2.message.list",
                allowEmpty: false,
                ct,
                maxResponseBytes: OpenCodeHttpHelpers.MaxMessageListBodyBytes)
            .ConfigureAwait(false);

        var root = doc!.RootElement;
        JsonElement itemsElement;
        if (root.ValueKind == JsonValueKind.Object &&
            root.TryGetProperty("data", out var dataProp) &&
            dataProp.ValueKind == JsonValueKind.Array)
        {
            itemsElement = dataProp;
        }
        else if (root.ValueKind == JsonValueKind.Array)
        {
            itemsElement = root;
        }
        else
        {
            throw new OpenCodeProtocolException("OpenCode v2 message.list payload must contain a JSON array under 'data'.");
        }

        var list = new List<OpenCodeV2Message>(itemsElement.GetArrayLength());
        foreach (var item in itemsElement.EnumerateArray())
        {
            if (TryParseMessage(item, out var msg))
            {
                list.Add(msg);
            }
        }

        return list;
    }

    private async Task<JsonDocument?> SendJsonAsync(
        HttpMethod method,
        Uri uri,
        JsonNode? payload,
        string operation,
        bool allowEmpty,
        CancellationToken ct,
        int maxResponseBytes = OpenCodeHttpHelpers.MaxControlBodyBytes)
    {
        using var request = new HttpRequestMessage(method, uri);
        OpenCodeHttpHelpers.ApplyStandardHeaders(request, _serverPassword);
        if (payload is not null)
        {
            request.Content = new StringContent(payload.ToJsonString(), Encoding.UTF8, "application/json");
        }

        using var timeoutCts = new CancellationTokenSource(_requestTimeout, _timeProvider);
        using var linkedCts = CancellationTokenSource.CreateLinkedTokenSource(ct, timeoutCts.Token);

        try
        {
            using var response = await _httpClient
                .SendAsync(request, HttpCompletionOption.ResponseHeadersRead, linkedCts.Token)
                .ConfigureAwait(false);

            return await OpenCodeHttpHelpers.ReadValidatedJsonAsync(
                    response,
                    operation,
                    allowEmpty,
                    linkedCts.Token,
                    maxResponseBytes)
                .ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested && timeoutCts.IsCancellationRequested)
        {
            throw new TimeoutException($"OpenCode v2 operation '{operation}' timed out after {_requestTimeout.TotalSeconds:F1}s.");
        }
    }

    private static JsonElement UnwrapDataObject(JsonElement root)
    {
        if (root.ValueKind == JsonValueKind.Object &&
            root.TryGetProperty("data", out var dataEl) &&
            dataEl.ValueKind == JsonValueKind.Object)
        {
            return dataEl;
        }

        return root;
    }

    private static OpenCodeV2SessionInfo ParseSessionInfo(JsonElement root, string operation)
    {
        var data = UnwrapDataObject(root);
        if (data.ValueKind != JsonValueKind.Object)
        {
            throw new OpenCodeProtocolException($"OpenCode {operation} returned non-object JSON payload.");
        }

        var id = OpenCodeHttpHelpers.ReadString(data, "id");
        if (string.IsNullOrWhiteSpace(id))
        {
            throw new OpenCodeProtocolException($"OpenCode {operation} response is missing session id.");
        }

        var safeId = OpenCodeHttpHelpers.ValidatePathSegment(id, "sessionId");
        string? modelId = null;
        string? providerId = null;
        if (data.TryGetProperty("model", out var modelEl) && modelEl.ValueKind == JsonValueKind.Object)
        {
            modelId = OpenCodeHttpHelpers.ReadString(modelEl, "id");
            providerId = OpenCodeHttpHelpers.ReadString(modelEl, "providerID");
        }

        return new OpenCodeV2SessionInfo(
            Id: safeId,
            ProjectId: OpenCodeHttpHelpers.ReadString(data, "projectID"),
            Title: OpenCodeHttpHelpers.ReadString(data, "title"),
            ModelId: modelId,
            ProviderId: providerId);
    }

    public static bool TryParseMessage(JsonElement element, out OpenCodeV2Message message)
    {
        message = default!;
        if (element.ValueKind != JsonValueKind.Object)
        {
            return false;
        }

        var id = OpenCodeHttpHelpers.ReadString(element, "id");
        var type = OpenCodeHttpHelpers.ReadString(element, "type");
        if (string.IsNullOrWhiteSpace(id) || string.IsNullOrWhiteSpace(type))
        {
            return false;
        }

        // OpenCode v2.1+ omits 'recent' on compaction messages; treat as strictly optional.
        var text = OpenCodeHttpHelpers.ReadString(element, "text");
        var summary = OpenCodeHttpHelpers.ReadString(element, "summary");
        var status = OpenCodeHttpHelpers.ReadString(element, "status");
        var reason = OpenCodeHttpHelpers.ReadString(element, "reason");
        var recent = OpenCodeHttpHelpers.ReadString(element, "recent");

        string? keepId = null;
        if (element.TryGetProperty("metadata", out var metaEl) && metaEl.ValueKind == JsonValueKind.Object)
        {
            keepId = OpenCodeHttpHelpers.ReadString(metaEl, "keepID");
        }

        long? createdMs = null;
        if (element.TryGetProperty("time", out var timeEl) && timeEl.ValueKind == JsonValueKind.Object)
        {
            var created = OpenCodeHttpHelpers.ReadInt64(timeEl, "created");
            if (created > 0)
            {
                createdMs = created;
            }
        }

        message = new OpenCodeV2Message(
            Id: id,
            Type: type,
            Text: text,
            Summary: summary,
            Status: status,
            Reason: reason,
            Recent: recent,
            KeepMessageId: keepId,
            CreatedMs: createdMs);
        return true;
    }
}
