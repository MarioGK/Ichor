using System.Buffers;
using System.Text;
using System.Text.Json;

namespace Noe.Providers.Claude.Protocol;

/// <summary>
/// Outbound <c>stream-json</c> frames, written with <see cref="Utf8JsonWriter"/> (no reflection). Every frame is a
/// single line: string escaping turns embedded newlines into <c>\n</c>.
/// </summary>
public static class ClaudeStreamMessages
{
    /// <summary>A user turn: <c>{"type":"user","message":{"role":"user","content":…},"parent_tool_use_id":null,"session_id":…}</c>.</summary>
    public static string UserText(string text, string? sessionId)
    {
        ArgumentNullException.ThrowIfNull(text);
        return Write(writer =>
        {
            writer.WriteString("type", "user");
            writer.WriteStartObject("message");
            writer.WriteString("role", "user");
            writer.WriteString("content", text);
            writer.WriteEndObject();
            writer.WriteNull("parent_tool_use_id");
            if (sessionId is null)
                writer.WriteNull("session_id");
            else
                writer.WriteString("session_id", sessionId);
        });
    }

    /// <summary>An outbound control request such as <c>{"subtype":"interrupt"}</c>.</summary>
    public static string ControlRequest(string requestId, string subtype)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(requestId);
        ArgumentException.ThrowIfNullOrWhiteSpace(subtype);
        return Write(writer =>
        {
            writer.WriteString("type", "control_request");
            writer.WriteString("request_id", requestId);
            writer.WriteStartObject("request");
            writer.WriteString("subtype", subtype);
            writer.WriteEndObject();
        });
    }

    /// <summary>Answers an inbound <c>can_use_tool</c> control request.</summary>
    public static string PermissionResponse(string requestId, ClaudeToolPermissionDecision decision, string? inputJson)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(requestId);
        ArgumentNullException.ThrowIfNull(decision);
        return Write(writer =>
        {
            writer.WriteString("type", "control_response");
            writer.WriteStartObject("response");
            writer.WriteString("subtype", "success");
            writer.WriteString("request_id", requestId);
            writer.WriteStartObject("response");
            if (decision.Allow)
            {
                writer.WriteString("behavior", "allow");
                writer.WritePropertyName("updatedInput");
                if (inputJson is null)
                {
                    writer.WriteStartObject();
                    writer.WriteEndObject();
                }
                else
                {
                    writer.WriteRawValue(inputJson, skipInputValidation: false);
                }
            }
            else
            {
                writer.WriteString("behavior", "deny");
                writer.WriteString("message", decision.Message ?? "Denied by Noe policy.");
            }
            writer.WriteEndObject();
            writer.WriteEndObject();
        });
    }

    /// <summary>Rejects an inbound control request this adapter does not implement, so the CLI never blocks on it.</summary>
    public static string ControlError(string requestId, string error)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(requestId);
        ArgumentNullException.ThrowIfNull(error);
        return Write(writer =>
        {
            writer.WriteString("type", "control_response");
            writer.WriteStartObject("response");
            writer.WriteString("subtype", "error");
            writer.WriteString("request_id", requestId);
            writer.WriteString("error", error);
            writer.WriteEndObject();
        });
    }

    private static string Write(Action<Utf8JsonWriter> body)
    {
        var buffer = new ArrayBufferWriter<byte>(256);
        using (var writer = new Utf8JsonWriter(buffer, new JsonWriterOptions { Indented = false }))
        {
            writer.WriteStartObject();
            body(writer);
            writer.WriteEndObject();
        }
        return Encoding.UTF8.GetString(buffer.WrittenSpan);
    }
}
