using System.Buffers;
using System.Text;
using System.Text.Json;

namespace Noe.Providers.Codex.Protocol;

/// <summary>Classification of an inbound JSON-RPC 2.0 line from <c>codex app-server</c>.</summary>
public enum CodexRpcFrameKind
{
    Response,
    Notification,
    ServerRequest,
    Malformed,
}

/// <summary>Parsed inbound JSON-RPC 2.0 frame carrying an immutable cloned JSON payload.</summary>
public sealed class CodexRpcFrame
{
    public CodexRpcFrame(
        CodexRpcFrameKind kind,
        string? idKey,
        long? numericId,
        string? stringId,
        string? method,
        JsonElement? result,
        JsonElement? error,
        JsonElement? @params,
        string rawJson)
    {
        Kind = kind;
        IdKey = idKey;
        NumericId = numericId;
        StringId = stringId;
        Method = method;
        Result = result;
        Error = error;
        Params = @params;
        RawJson = rawJson;
    }

    public CodexRpcFrameKind Kind { get; }

    /// <summary>Canonical correlation key (decimal integer text or string id).</summary>
    public string? IdKey { get; }

    public long? NumericId { get; }
    public string? StringId { get; }
    public string? Method { get; }
    public JsonElement? Result { get; }
    public JsonElement? Error { get; }
    public JsonElement? Params { get; }
    public string RawJson { get; }

    public bool IsError => Error is { ValueKind: not JsonValueKind.Null and not JsonValueKind.Undefined };

    public string GetErrorMessage()
    {
        if (Error is not { } err)
        {
            return "Unknown Codex JSON-RPC error.";
        }

        if (err.ValueKind == JsonValueKind.Object)
        {
            if (err.TryGetProperty("message", out var msg) && msg.ValueKind == JsonValueKind.String)
            {
                return msg.GetString() ?? "Unknown Codex JSON-RPC error.";
            }

            if (err.TryGetProperty("code", out var code))
            {
                return $"Codex JSON-RPC error code {code.GetRawText()}.";
            }
        }

        return err.GetRawText();
    }

    public int? GetErrorCode()
    {
        if (Error is { ValueKind: JsonValueKind.Object } err
            && err.TryGetProperty("code", out var code)
            && code.ValueKind == JsonValueKind.Number
            && code.TryGetInt32(out var value))
        {
            return value;
        }

        return null;
    }

    public void WriteIdTo(Utf8JsonWriter writer)
    {
        if (NumericId is { } n)
        {
            writer.WriteNumberValue(n);
        }
        else if (StringId is not null)
        {
            writer.WriteStringValue(StringId);
        }
        else
        {
            writer.WriteNullValue();
        }
    }
}

/// <summary>Diagnostic emitted by <see cref="CodexJsonRpcConnection"/> for non-fatal wire anomalies.</summary>
public enum CodexRpcDiagnosticKind
{
    MalformedLine,
    DuplicateResponseId,
    UnexpectedResponseId,
    ServerRequestHandlerError,
    TransportClosed,
}

public sealed record CodexRpcDiagnostic(CodexRpcDiagnosticKind Kind, string Message, string RawPayload);

/// <summary>Exception thrown when a Codex JSON-RPC command fails at the protocol or RPC layer.</summary>
public sealed class CodexProtocolException : Exception
{
    public CodexProtocolException(string message, int? rpcErrorCode = null, Exception? innerException = null)
        : base(message, innerException)
    {
        RpcErrorCode = rpcErrorCode;
    }

    public int? RpcErrorCode { get; }
}

/// <summary>
/// Typed configuration entry for <c>thread/start</c> and <c>thread/resume</c> <c>params.config</c>
/// serialized via <see cref="Utf8JsonWriter"/> (zero reflection).
/// </summary>
public readonly record struct CodexConfigValue
{
    private enum ValueKind { Boolean, Int64, String, RawJson }

    private readonly ValueKind _kind;
    private readonly bool _boolValue;
    private readonly long _intValue;
    private readonly string? _stringValue;

    private CodexConfigValue(ValueKind kind, bool boolValue, long intValue, string? stringValue)
    {
        _kind = kind;
        _boolValue = boolValue;
        _intValue = intValue;
        _stringValue = stringValue;
    }

    public static CodexConfigValue FromBoolean(bool value) => new(ValueKind.Boolean, value, 0, null);
    public static CodexConfigValue FromInt64(long value) => new(ValueKind.Int64, false, value, null);
    public static CodexConfigValue FromString(string value) => new(ValueKind.String, false, 0, value);
    public static CodexConfigValue FromRawJson(string json) => new(ValueKind.RawJson, false, 0, json);

    public static CodexConfigValue AsyncCompactionTable(int thresholdPercent) =>
        FromRawJson($"{{\"enabled\":true,\"model_async_compact_threshold_percent\":{thresholdPercent}}}");

    public void WriteTo(Utf8JsonWriter writer)
    {
        switch (_kind)
        {
            case ValueKind.Boolean:
                writer.WriteBooleanValue(_boolValue);
                break;
            case ValueKind.Int64:
                writer.WriteNumberValue(_intValue);
                break;
            case ValueKind.String:
                writer.WriteStringValue(_stringValue);
                break;
            case ValueKind.RawJson:
                using (var doc = JsonDocument.Parse(_stringValue ?? "{}"))
                {
                    doc.RootElement.WriteTo(writer);
                }

                break;
            default:
                writer.WriteNullValue();
                break;
        }
    }
}

/// <summary>
/// Zero-reflection JSON-RPC 2.0 codec for <c>codex app-server</c> matching the T03 replay fixtures.
/// </summary>
public static class CodexJsonRpcProtocol
{
    public const string JsonRpcVersion = "2.0";

    public static bool TryParseInboundLine(string line, out CodexRpcFrame frame, out string? error)
    {
        if (string.IsNullOrWhiteSpace(line))
        {
            frame = new CodexRpcFrame(CodexRpcFrameKind.Malformed, null, null, null, null, null, null, null, line ?? string.Empty);
            error = "Empty JSON-RPC line.";
            return false;
        }

        JsonDocument doc;
        try
        {
            doc = JsonDocument.Parse(line);
        }
        catch (JsonException ex)
        {
            frame = new CodexRpcFrame(CodexRpcFrameKind.Malformed, null, null, null, null, null, null, null, line);
            error = $"Invalid JSON: {ex.Message}";
            return false;
        }

        using (doc)
        {
            var root = doc.RootElement;
            if (root.ValueKind != JsonValueKind.Object)
            {
                frame = new CodexRpcFrame(CodexRpcFrameKind.Malformed, null, null, null, null, null, null, null, line);
                error = "JSON-RPC frame must be a JSON object.";
                return false;
            }

            string? idKey = null;
            long? numericId = null;
            string? stringId = null;
            var hasId = root.TryGetProperty("id", out var idProp) && idProp.ValueKind != JsonValueKind.Null;
            if (hasId)
            {
                if (idProp.ValueKind == JsonValueKind.Number && idProp.TryGetInt64(out var parsedLong))
                {
                    numericId = parsedLong;
                    idKey = parsedLong.ToString(System.Globalization.CultureInfo.InvariantCulture);
                }
                else if (idProp.ValueKind == JsonValueKind.String)
                {
                    stringId = idProp.GetString();
                    idKey = stringId;
                }
                else
                {
                    frame = new CodexRpcFrame(CodexRpcFrameKind.Malformed, null, null, null, null, null, null, null, line);
                    error = "JSON-RPC 'id' must be an integer or string.";
                    return false;
                }
            }

            string? method = null;
            if (root.TryGetProperty("method", out var methodProp))
            {
                if (methodProp.ValueKind != JsonValueKind.String)
                {
                    frame = new CodexRpcFrame(CodexRpcFrameKind.Malformed, idKey, numericId, stringId, null, null, null, null, line);
                    error = "JSON-RPC 'method' must be a string.";
                    return false;
                }

                method = methodProp.GetString();
            }

            JsonElement? result = root.TryGetProperty("result", out var resultProp) ? resultProp.Clone() : null;
            JsonElement? rpcError = root.TryGetProperty("error", out var errorProp)
                && errorProp.ValueKind is not JsonValueKind.Null and not JsonValueKind.Undefined
                ? errorProp.Clone()
                : null;
            JsonElement? @params = root.TryGetProperty("params", out var paramsProp) ? paramsProp.Clone() : null;

            CodexRpcFrameKind kind;
            if (!string.IsNullOrEmpty(method))
            {
                kind = hasId ? CodexRpcFrameKind.ServerRequest : CodexRpcFrameKind.Notification;
            }
            else if (hasId && (result is not null || rpcError is not null))
            {
                kind = CodexRpcFrameKind.Response;
            }
            else
            {
                frame = new CodexRpcFrame(CodexRpcFrameKind.Malformed, idKey, numericId, stringId, method, result, rpcError, @params, line);
                error = "JSON-RPC frame must contain either 'method' or 'id' with 'result'/'error'.";
                return false;
            }

            frame = new CodexRpcFrame(kind, idKey, numericId, stringId, method, result, rpcError, @params, line);
            error = null;
            return true;
        }
    }

    public static string BuildInitialize(
        long id,
        bool experimentalApi,
        IReadOnlyList<string> optOutNotificationMethods,
        string clientName,
        string clientTitle,
        string clientVersion) =>
        WriteFrame(writer =>
        {
            writer.WriteStartObject();
            writer.WriteString("jsonrpc", JsonRpcVersion);
            writer.WriteNumber("id", id);
            writer.WriteString("method", "initialize");
            writer.WriteStartObject("params");
            writer.WriteStartObject("capabilities");
            writer.WriteBoolean("experimentalApi", experimentalApi);
            if (optOutNotificationMethods.Count > 0)
            {
                writer.WriteStartArray("optOutNotificationMethods");
                foreach (var method in optOutNotificationMethods)
                {
                    writer.WriteStringValue(method);
                }

                writer.WriteEndArray();
            }

            writer.WriteEndObject();
            writer.WriteStartObject("clientInfo");
            writer.WriteString("name", clientName);
            writer.WriteString("title", clientTitle);
            writer.WriteString("version", clientVersion);
            writer.WriteEndObject();
            writer.WriteEndObject();
            writer.WriteEndObject();
        });

    public static string BuildInitialized() =>
        WriteFrame(writer =>
        {
            writer.WriteStartObject();
            writer.WriteString("jsonrpc", JsonRpcVersion);
            writer.WriteString("method", "initialized");
            writer.WriteEndObject();
        });

    public static string BuildConfigRead(long id, string cwd, bool includeLayers = false) =>
        WriteFrame(writer =>
        {
            writer.WriteStartObject();
            writer.WriteString("jsonrpc", JsonRpcVersion);
            writer.WriteNumber("id", id);
            writer.WriteString("method", "config/read");
            writer.WriteStartObject("params");
            writer.WriteString("cwd", cwd);
            writer.WriteBoolean("includeLayers", includeLayers);
            writer.WriteEndObject();
            writer.WriteEndObject();
        });

    public static string BuildThreadStart(
        long id,
        IReadOnlyList<KeyValuePair<string, CodexConfigValue>> config,
        string cwd,
        string? model) =>
        WriteFrame(writer =>
        {
            writer.WriteStartObject();
            writer.WriteString("jsonrpc", JsonRpcVersion);
            writer.WriteNumber("id", id);
            writer.WriteString("method", "thread/start");
            writer.WriteStartObject("params");
            if (config.Count > 0)
            {
                writer.WriteStartObject("config");
                foreach (var (key, value) in config)
                {
                    writer.WritePropertyName(key);
                    value.WriteTo(writer);
                }

                writer.WriteEndObject();
            }

            writer.WriteString("cwd", cwd);
            if (!string.IsNullOrWhiteSpace(model))
            {
                writer.WriteString("model", model);
            }

            writer.WriteEndObject();
            writer.WriteEndObject();
        });

    public static string BuildThreadResume(
        long id,
        string threadId,
        string cwd,
        IReadOnlyList<KeyValuePair<string, CodexConfigValue>> config) =>
        WriteFrame(writer =>
        {
            writer.WriteStartObject();
            writer.WriteString("jsonrpc", JsonRpcVersion);
            writer.WriteNumber("id", id);
            writer.WriteString("method", "thread/resume");
            writer.WriteStartObject("params");
            writer.WriteString("threadId", threadId);
            writer.WriteString("cwd", cwd);
            if (config.Count > 0)
            {
                writer.WriteStartObject("config");
                foreach (var (key, value) in config)
                {
                    writer.WritePropertyName(key);
                    value.WriteTo(writer);
                }

                writer.WriteEndObject();
            }

            writer.WriteEndObject();
            writer.WriteEndObject();
        });

    public static string BuildTurnStart(
        long id,
        string threadId,
        string cwd,
        string? model,
        string approvalPolicy,
        string sandboxPolicyType,
        string? summary,
        string promptText) =>
        WriteFrame(writer =>
        {
            writer.WriteStartObject();
            writer.WriteString("jsonrpc", JsonRpcVersion);
            writer.WriteNumber("id", id);
            writer.WriteString("method", "turn/start");
            writer.WriteStartObject("params");
            writer.WriteString("threadId", threadId);
            writer.WriteString("cwd", cwd);
            if (!string.IsNullOrWhiteSpace(model))
            {
                writer.WriteString("model", model);
            }

            writer.WriteString("approvalPolicy", approvalPolicy);
            writer.WriteStartObject("sandboxPolicy");
            writer.WriteString("type", sandboxPolicyType);
            writer.WriteEndObject();
            if (!string.IsNullOrWhiteSpace(summary))
            {
                writer.WriteString("summary", summary);
            }

            writer.WriteStartArray("input");
            writer.WriteStartObject();
            writer.WriteString("type", "text");
            writer.WriteString("text", promptText);
            writer.WriteEndObject();
            writer.WriteEndArray();
            writer.WriteEndObject();
            writer.WriteEndObject();
        });

    public static string BuildTurnSteer(
        long id,
        string threadId,
        string expectedTurnId,
        string clientUserMessageId,
        string messageText) =>
        WriteFrame(writer =>
        {
            writer.WriteStartObject();
            writer.WriteString("jsonrpc", JsonRpcVersion);
            writer.WriteNumber("id", id);
            writer.WriteString("method", "turn/steer");
            writer.WriteStartObject("params");
            writer.WriteString("threadId", threadId);
            writer.WriteString("expectedTurnId", expectedTurnId);
            writer.WriteString("clientUserMessageId", clientUserMessageId);
            writer.WriteStartArray("input");
            writer.WriteStartObject();
            writer.WriteString("type", "text");
            writer.WriteString("text", messageText);
            writer.WriteEndObject();
            writer.WriteEndArray();
            writer.WriteEndObject();
            writer.WriteEndObject();
        });

    public static string BuildTurnInterrupt(long id, string threadId, string turnId) =>
        WriteFrame(writer =>
        {
            writer.WriteStartObject();
            writer.WriteString("jsonrpc", JsonRpcVersion);
            writer.WriteNumber("id", id);
            writer.WriteString("method", "turn/interrupt");
            writer.WriteStartObject("params");
            writer.WriteString("threadId", threadId);
            writer.WriteString("turnId", turnId);
            writer.WriteEndObject();
            writer.WriteEndObject();
        });

    public static string BuildThreadCompactStart(long id, string threadId) =>
        WriteFrame(writer =>
        {
            writer.WriteStartObject();
            writer.WriteString("jsonrpc", JsonRpcVersion);
            writer.WriteNumber("id", id);
            writer.WriteString("method", "thread/compact/start");
            writer.WriteStartObject("params");
            writer.WriteString("threadId", threadId);
            writer.WriteEndObject();
            writer.WriteEndObject();
        });

    public static string BuildThreadFork(long id, string threadId) =>
        WriteFrame(writer =>
        {
            writer.WriteStartObject();
            writer.WriteString("jsonrpc", JsonRpcVersion);
            writer.WriteNumber("id", id);
            writer.WriteString("method", "thread/fork");
            writer.WriteStartObject("params");
            writer.WriteString("threadId", threadId);
            writer.WriteEndObject();
            writer.WriteEndObject();
        });

    public static string BuildServerRequestResult(CodexRpcFrame request, string resultJson) =>
        WriteFrame(writer =>
        {
            writer.WriteStartObject();
            writer.WriteString("jsonrpc", JsonRpcVersion);
            writer.WritePropertyName("id");
            request.WriteIdTo(writer);
            writer.WritePropertyName("result");
            using (var doc = JsonDocument.Parse(string.IsNullOrWhiteSpace(resultJson) ? "{}" : resultJson))
            {
                doc.RootElement.WriteTo(writer);
            }

            writer.WriteEndObject();
        });

    public static string BuildServerRequestError(CodexRpcFrame request, int code, string message) =>
        WriteFrame(writer =>
        {
            writer.WriteStartObject();
            writer.WriteString("jsonrpc", JsonRpcVersion);
            writer.WritePropertyName("id");
            request.WriteIdTo(writer);
            writer.WriteStartObject("error");
            writer.WriteNumber("code", code);
            writer.WriteString("message", message);
            writer.WriteEndObject();
            writer.WriteEndObject();
        });

    private static string WriteFrame(Action<Utf8JsonWriter> write)
    {
        var buffer = new ArrayBufferWriter<byte>(256);
        using var writer = new Utf8JsonWriter(buffer);
        write(writer);
        writer.Flush();
        return Encoding.UTF8.GetString(buffer.WrittenSpan);
    }
}
