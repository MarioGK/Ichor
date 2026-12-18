using System.Buffers.Binary;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Noe.Contracts.Providers;
using Noe.Primitives;

namespace Noe.Provider.OpenCode.V1;

internal sealed record OpenCodeV1MessageInfo(
    string Id,
    string? ParentId,
    string SessionId,
    string Role,
    string? Finish,
    bool Summary,
    string? ProviderId,
    string? ModelId,
    TokenUsage Tokens,
    decimal CostUsd,
    long? CreatedMs,
    long? CompletedMs,
    string? ErrorMessage);

internal sealed record OpenCodeV1Part(
    string Id,
    string MessageId,
    string SessionId,
    string Type,
    string? Text,
    bool Ignored,
    bool AutoCompaction,
    string? TailStartId,
    string? ToolName,
    string? CallId,
    string? ToolStatus,
    string? ToolInputJson,
    string? ToolOutput,
    string? ToolError);

internal sealed record OpenCodeV1Message(
    OpenCodeV1MessageInfo Info,
    IReadOnlyList<OpenCodeV1Part> Parts);

internal sealed record OpenCodeV1SessionInfo(
    string Id,
    string? ParentId,
    string? Title);

/// <summary>
/// Direct HTTP JSON client for OpenCode 1.x REST endpoints (never ACP).
/// Validates session/message path segments against traversal and rejects HTML 200 SPA traps.
/// </summary>
internal sealed class OpenCodeV1HttpClient
{
    public const string EventStreamPath = "/event";

    private readonly HttpClient _httpClient;
    private readonly Uri _baseUri;
    private readonly string? _serverPassword;
    private readonly TimeSpan _requestTimeout;
    private readonly TimeProvider _timeProvider;

    public OpenCodeV1HttpClient(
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

    public Uri BuildEventStreamUri(string? workspacePath = null) =>
        OpenCodeHttpHelpers.BuildUri(
            _baseUri,
            EventStreamPath,
            BuildDirectoryQuery(workspacePath));

    public async Task<OpenCodeV1SessionInfo> CreateSessionAsync(
        string? title,
        string? workspacePath,
        CancellationToken ct)
    {
        var payload = new JsonObject();
        if (!string.IsNullOrWhiteSpace(title))
        {
            payload["title"] = title;
        }

        var uri = OpenCodeHttpHelpers.BuildUri(_baseUri, "/session", BuildDirectoryQuery(workspacePath));
        using var doc = await SendJsonAsync(HttpMethod.Post, uri, payload, "v1.session.create", allowEmpty: false, ct)
            .ConfigureAwait(false);

        return ParseSessionInfo(doc!.RootElement, "v1.session.create");
    }

    public async Task<OpenCodeV1SessionInfo> GetSessionAsync(
        string sessionId,
        string? workspacePath,
        CancellationToken ct)
    {
        var safeSessionId = OpenCodeHttpHelpers.ValidatePathSegment(sessionId, nameof(sessionId));
        var uri = OpenCodeHttpHelpers.BuildUri(_baseUri, $"/session/{safeSessionId}", BuildDirectoryQuery(workspacePath));
        using var doc = await SendJsonAsync(HttpMethod.Get, uri, null, "v1.session.get", allowEmpty: false, ct)
            .ConfigureAwait(false);

        return ParseSessionInfo(doc!.RootElement, "v1.session.get");
    }

    public async Task<IReadOnlyList<OpenCodeV1Message>> ListMessagesAsync(
        string sessionId,
        string? workspacePath,
        CancellationToken ct)
    {
        var safeSessionId = OpenCodeHttpHelpers.ValidatePathSegment(sessionId, nameof(sessionId));
        var uri = OpenCodeHttpHelpers.BuildUri(_baseUri, $"/session/{safeSessionId}/message", BuildDirectoryQuery(workspacePath));
        using var doc = await SendJsonAsync(
                HttpMethod.Get,
                uri,
                null,
                "v1.session.messages",
                allowEmpty: false,
                ct,
                maxResponseBytes: OpenCodeHttpHelpers.MaxMessageListBodyBytes)
            .ConfigureAwait(false);

        var root = doc!.RootElement;
        if (root.ValueKind != JsonValueKind.Array)
        {
            throw new OpenCodeProtocolException("OpenCode v1 session.messages payload must be a JSON array.");
        }

        var list = new List<OpenCodeV1Message>(root.GetArrayLength());
        foreach (var item in root.EnumerateArray())
        {
            if (TryParseMessage(item, out var message))
            {
                list.Add(message);
            }
        }

        return list;
    }

    public async Task PromptAsyncAsync(
        string sessionId,
        string messageId,
        string promptText,
        string? providerId,
        string? modelId,
        string? workspacePath,
        CancellationToken ct)
    {
        var safeSessionId = OpenCodeHttpHelpers.ValidatePathSegment(sessionId, nameof(sessionId));
        var safeMessageId = OpenCodeHttpHelpers.ValidatePathSegment(messageId, nameof(messageId));

        var payload = new JsonObject
        {
            ["messageID"] = safeMessageId,
            ["parts"] = new JsonArray
            {
                new JsonObject
                {
                    ["type"] = "text",
                    ["text"] = promptText,
                },
            },
        };

        if (!string.IsNullOrWhiteSpace(providerId) && !string.IsNullOrWhiteSpace(modelId))
        {
            payload["model"] = new JsonObject
            {
                ["providerID"] = providerId,
                ["modelID"] = modelId,
            };
        }

        var uri = OpenCodeHttpHelpers.BuildUri(_baseUri, $"/session/{safeSessionId}/prompt_async", BuildDirectoryQuery(workspacePath));
        using var _ = await SendJsonAsync(HttpMethod.Post, uri, payload, "v1.session.promptAsync", allowEmpty: true, ct)
            .ConfigureAwait(false);
    }

    public async Task AbortAsync(string sessionId, string? workspacePath, CancellationToken ct)
    {
        var safeSessionId = OpenCodeHttpHelpers.ValidatePathSegment(sessionId, nameof(sessionId));
        var uri = OpenCodeHttpHelpers.BuildUri(_baseUri, $"/session/{safeSessionId}/abort", BuildDirectoryQuery(workspacePath));
        using var _ = await SendJsonAsync(HttpMethod.Post, uri, new JsonObject(), "v1.session.abort", allowEmpty: true, ct)
            .ConfigureAwait(false);
    }

    public async Task<OpenCodeV1SessionInfo> ForkAsync(
        string sessionId,
        string? atMessageId,
        string? workspacePath,
        CancellationToken ct)
    {
        var safeSessionId = OpenCodeHttpHelpers.ValidatePathSegment(sessionId, nameof(sessionId));
        var payload = new JsonObject();
        if (!string.IsNullOrWhiteSpace(atMessageId))
        {
            var safeMessageId = OpenCodeHttpHelpers.ValidatePathSegment(atMessageId, nameof(atMessageId));
            payload["messageID"] = safeMessageId;
        }

        var uri = OpenCodeHttpHelpers.BuildUri(_baseUri, $"/session/{safeSessionId}/fork", BuildDirectoryQuery(workspacePath));
        using var doc = await SendJsonAsync(HttpMethod.Post, uri, payload, "v1.session.fork", allowEmpty: false, ct)
            .ConfigureAwait(false);

        return ParseSessionInfo(doc!.RootElement, "v1.session.fork");
    }

    public async Task<bool> SummarizeAsync(
        string sessionId,
        string providerId,
        string modelId,
        string? workspacePath,
        CancellationToken ct)
    {
        var safeSessionId = OpenCodeHttpHelpers.ValidatePathSegment(sessionId, nameof(sessionId));
        var payload = new JsonObject
        {
            ["providerID"] = providerId,
            ["modelID"] = modelId,
        };

        var uri = OpenCodeHttpHelpers.BuildUri(_baseUri, $"/session/{safeSessionId}/summarize", BuildDirectoryQuery(workspacePath));
        using var doc = await SendJsonAsync(HttpMethod.Post, uri, payload, "v1.session.summarize", allowEmpty: true, ct)
            .ConfigureAwait(false);

        if (doc is null)
        {
            return true;
        }

        return doc.RootElement.ValueKind switch
        {
            JsonValueKind.True => true,
            JsonValueKind.False => false,
            JsonValueKind.Object => true,
            JsonValueKind.Null => true,
            _ => throw new OpenCodeProtocolException("Unexpected OpenCode v1 session.summarize response payload."),
        };
    }

    public async Task DeleteSessionAsync(string sessionId, string? workspacePath, CancellationToken ct)
    {
        var safeSessionId = OpenCodeHttpHelpers.ValidatePathSegment(sessionId, nameof(sessionId));
        var uri = OpenCodeHttpHelpers.BuildUri(_baseUri, $"/session/{safeSessionId}", BuildDirectoryQuery(workspacePath));
        using var _ = await SendJsonAsync(HttpMethod.Delete, uri, null, "v1.session.delete", allowEmpty: true, ct)
            .ConfigureAwait(false);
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
            throw new TimeoutException($"OpenCode v1 operation '{operation}' timed out after {_requestTimeout.TotalSeconds:F1}s.");
        }
    }

    private static IReadOnlyList<KeyValuePair<string, string?>>? BuildDirectoryQuery(string? workspacePath) =>
        string.IsNullOrWhiteSpace(workspacePath)
            ? null
            : [new KeyValuePair<string, string?>("directory", workspacePath)];

    private static OpenCodeV1SessionInfo ParseSessionInfo(JsonElement root, string operation)
    {
        if (root.ValueKind != JsonValueKind.Object)
        {
            throw new OpenCodeProtocolException($"OpenCode {operation} returned non-object JSON payload.");
        }

        var id = OpenCodeHttpHelpers.ReadString(root, "id");
        if (string.IsNullOrWhiteSpace(id))
        {
            throw new OpenCodeProtocolException($"OpenCode {operation} response is missing session id.");
        }

        var safeId = OpenCodeHttpHelpers.ValidatePathSegment(id, "sessionId");
        return new OpenCodeV1SessionInfo(
            Id: safeId,
            ParentId: OpenCodeHttpHelpers.ReadString(root, "parentID"),
            Title: OpenCodeHttpHelpers.ReadString(root, "title"));
    }

    public static bool TryParseMessage(JsonElement element, out OpenCodeV1Message message)
    {
        message = default!;
        if (element.ValueKind != JsonValueKind.Object ||
            !element.TryGetProperty("info", out var infoElement) ||
            infoElement.ValueKind != JsonValueKind.Object)
        {
            return false;
        }

        if (!TryParseMessageInfo(infoElement, out var info))
        {
            return false;
        }

        var parts = new List<OpenCodeV1Part>();
        if (element.TryGetProperty("parts", out var partsElement) && partsElement.ValueKind == JsonValueKind.Array)
        {
            foreach (var partEl in partsElement.EnumerateArray())
            {
                if (TryParsePart(partEl, out var part))
                {
                    parts.Add(part);
                }
            }
        }

        message = new OpenCodeV1Message(info, parts);
        return true;
    }

    public static bool TryParseMessageInfo(JsonElement infoElement, out OpenCodeV1MessageInfo info)
    {
        info = default!;
        if (infoElement.ValueKind != JsonValueKind.Object)
        {
            return false;
        }

        var id = OpenCodeHttpHelpers.ReadString(infoElement, "id");
        var role = OpenCodeHttpHelpers.ReadString(infoElement, "role");
        if (string.IsNullOrWhiteSpace(id) || string.IsNullOrWhiteSpace(role))
        {
            return false;
        }

        var sessionId = OpenCodeHttpHelpers.ReadString(infoElement, "sessionID") ?? string.Empty;
        var parentId = OpenCodeHttpHelpers.ReadString(infoElement, "parentID");
        var finish = OpenCodeHttpHelpers.ReadString(infoElement, "finish");
        var summary = OpenCodeHttpHelpers.ReadBool(infoElement, "summary");
        var providerId = OpenCodeHttpHelpers.ReadString(infoElement, "providerID");
        var modelId = OpenCodeHttpHelpers.ReadString(infoElement, "modelID");
        var costUsd = Math.Max(0m, OpenCodeHttpHelpers.ReadDecimal(infoElement, "cost"));

        JsonElement? tokensEl = infoElement.TryGetProperty("tokens", out var t) ? t : null;
        var tokens = OpenCodeHttpHelpers.ParseTokenUsage(tokensEl, costUsd, inclusiveComponents: true);

        long? createdMs = null;
        long? completedMs = null;
        if (infoElement.TryGetProperty("time", out var timeEl) && timeEl.ValueKind == JsonValueKind.Object)
        {
            var c = OpenCodeHttpHelpers.ReadInt64(timeEl, "created");
            if (c > 0) createdMs = c;
            var comp = OpenCodeHttpHelpers.ReadInt64(timeEl, "completed");
            if (comp > 0) completedMs = comp;
        }

        string? errorMessage = null;
        if (infoElement.TryGetProperty("error", out var errEl) && errEl.ValueKind != JsonValueKind.Null && errEl.ValueKind != JsonValueKind.Undefined)
        {
            errorMessage = errEl.ValueKind == JsonValueKind.String
                ? errEl.GetString()
                : OpenCodeHttpHelpers.ReadString(errEl, "message")
                    ?? (errEl.TryGetProperty("data", out var dataEl) ? OpenCodeHttpHelpers.ReadString(dataEl, "message") : null)
                    ?? OpenCodeHttpHelpers.ReadString(errEl, "name")
                    ?? errEl.GetRawText();
        }

        info = new OpenCodeV1MessageInfo(
            Id: id,
            ParentId: parentId,
            SessionId: sessionId,
            Role: role,
            Finish: finish,
            Summary: summary,
            ProviderId: providerId,
            ModelId: modelId,
            Tokens: tokens,
            CostUsd: costUsd,
            CreatedMs: createdMs,
            CompletedMs: completedMs,
            ErrorMessage: errorMessage);
        return true;
    }

    public static bool TryParsePart(JsonElement partEl, out OpenCodeV1Part part)
    {
        part = default!;
        if (partEl.ValueKind != JsonValueKind.Object)
        {
            return false;
        }

        var id = OpenCodeHttpHelpers.ReadString(partEl, "id") ?? string.Empty;
        var messageId = OpenCodeHttpHelpers.ReadString(partEl, "messageID") ?? string.Empty;
        var sessionId = OpenCodeHttpHelpers.ReadString(partEl, "sessionID") ?? string.Empty;
        var type = OpenCodeHttpHelpers.ReadString(partEl, "type");
        if (string.IsNullOrWhiteSpace(type))
        {
            return false;
        }

        var text = OpenCodeHttpHelpers.ReadString(partEl, "text");
        var ignored = OpenCodeHttpHelpers.ReadBool(partEl, "ignored");
        var autoCompaction = OpenCodeHttpHelpers.ReadBool(partEl, "auto");
        var tailStartId = OpenCodeHttpHelpers.ReadString(partEl, "tail_start_id");
        var toolName = OpenCodeHttpHelpers.ReadString(partEl, "tool");
        var callId = OpenCodeHttpHelpers.ReadString(partEl, "callID");

        string? toolStatus = null;
        string? toolInputJson = null;
        string? toolOutput = null;
        string? toolError = null;

        if (partEl.TryGetProperty("state", out var stateEl) && stateEl.ValueKind == JsonValueKind.Object)
        {
            toolStatus = OpenCodeHttpHelpers.ReadString(stateEl, "status");
            if (stateEl.TryGetProperty("input", out var inputEl) && inputEl.ValueKind != JsonValueKind.Undefined && inputEl.ValueKind != JsonValueKind.Null)
            {
                toolInputJson = inputEl.GetRawText();
            }

            toolOutput = OpenCodeHttpHelpers.ReadString(stateEl, "output");
            toolError = OpenCodeHttpHelpers.ReadString(stateEl, "error");
        }

        part = new OpenCodeV1Part(
            Id: id,
            MessageId: messageId,
            SessionId: sessionId,
            Type: type,
            Text: text,
            Ignored: ignored,
            AutoCompaction: autoCompaction,
            TailStartId: tailStartId,
            ToolName: toolName,
            CallId: callId,
            ToolStatus: toolStatus,
            ToolInputJson: toolInputJson,
            ToolOutput: toolOutput,
            ToolError: toolError);
        return true;
    }

    /// <summary>
    /// Computes a deterministic, session-ID-independent SHA-256 digest over the first <paramref name="count"/>
    /// messages (preserving role, summary flag, timestamps, and canonical part content so forked sessions with
    /// newly minted message/part IDs hash identically to the source prefix).
    /// </summary>
    public static Sha256Digest ComputeCanonicalMessagesDigest(IReadOnlyList<OpenCodeV1Message> messages, int count)
    {
        ArgumentOutOfRangeException.ThrowIfNegative(count);
        ArgumentOutOfRangeException.ThrowIfGreaterThan(count, messages.Count);

        using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        AppendInt(hash, count);

        for (var i = 0; i < count; i++)
        {
            var msg = messages[i];
            AppendString(hash, msg.Info.Role);
            AppendInt(hash, msg.Info.Summary ? 1 : 0);
            AppendInt64(hash, msg.Info.CreatedMs ?? 0);
            AppendInt(hash, msg.Parts.Count);

            foreach (var part in msg.Parts)
            {
                AppendString(hash, part.Type);
                AppendString(hash, part.Text ?? string.Empty);
                AppendInt(hash, part.Ignored ? 1 : 0);
                AppendString(hash, part.ToolName ?? string.Empty);
                AppendString(hash, part.ToolStatus ?? string.Empty);
                AppendString(hash, part.ToolInputJson ?? string.Empty);
                AppendString(hash, part.ToolOutput ?? string.Empty);
                AppendString(hash, part.ToolError ?? string.Empty);
            }
        }

        var bytes = hash.GetHashAndReset();
        return new Sha256Digest(Convert.ToHexStringLower(bytes));
    }

    private static void AppendInt(IncrementalHash hash, int value)
    {
        Span<byte> buf = stackalloc byte[4];
        BinaryPrimitives.WriteInt32BigEndian(buf, value);
        hash.AppendData(buf);
    }

    private static void AppendInt64(IncrementalHash hash, long value)
    {
        Span<byte> buf = stackalloc byte[8];
        BinaryPrimitives.WriteInt64BigEndian(buf, value);
        hash.AppendData(buf);
    }

    private static void AppendString(IncrementalHash hash, string value)
    {
        var bytes = Encoding.UTF8.GetBytes(value);
        AppendInt(hash, bytes.Length);
        hash.AppendData(bytes);
    }
}
