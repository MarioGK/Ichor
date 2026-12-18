using System.Text.Json.Serialization;

namespace Noe.Web.Pty;

public sealed record PtyTicketIssueRequest
{
    [JsonPropertyName("sandboxId")]
    public string? SandboxId { get; init; }

    [JsonPropertyName("ptyId")]
    public string? PtyId { get; init; }

    [JsonPropertyName("readOnly")]
    public bool ReadOnly { get; init; }
}

public sealed record PtyTicketIssueResponse(
    [property: JsonPropertyName("ticket")] string Ticket,
    [property: JsonPropertyName("expiresAtUtc")] DateTimeOffset ExpiresAtUtc,
    [property: JsonPropertyName("readOnly")] bool ReadOnly,
    [property: JsonPropertyName("wsPath")] string WsPath)
{
    public override string ToString() =>
        $"PtyTicketIssueResponse {{ Ticket = [REDACTED], ExpiresAtUtc = {ExpiresAtUtc:O}, ReadOnly = {ReadOnly}, WsPath = {WsPath} }}";
}

public sealed record PtyErrorResponse(
    [property: JsonPropertyName("error")] string Error);

internal sealed record PtyControlFrame
{
    [JsonPropertyName("type")]
    public string? Type { get; init; }

    [JsonPropertyName("cols")]
    public int? Cols { get; init; }

    [JsonPropertyName("rows")]
    public int? Rows { get; init; }
}

[JsonSourceGenerationOptions(
    PropertyNamingPolicy = JsonKnownNamingPolicy.CamelCase,
    DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
    WriteIndented = false)]
[JsonSerializable(typeof(PtyTicketIssueRequest))]
[JsonSerializable(typeof(PtyTicketIssueResponse))]
[JsonSerializable(typeof(PtyErrorResponse))]
[JsonSerializable(typeof(PtyControlFrame))]
internal sealed partial class PtyJsonContext : JsonSerializerContext;
