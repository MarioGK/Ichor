using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using Noe.Contracts.Ui;
using Noe.Primitives;

namespace Noe.Web.Push;

/// <summary>
/// Web Push JSON payload matching <c>src/Noe.Web/wwwroot/sw.js</c> exactly:
/// <c>{ title, body, url, tag, urgent, badgeCount }</c>.
/// </summary>
public sealed record PushPayload
{
    public const int MaxTitleLength = 120;
    public const int MaxBodyLength = 240;
    public const int MaxTagLength = 128;
    public const int MaxUrlLength = 512;
    public const int MaxSerializedBytes = 3800;

    private static readonly Uri BaseOrigin = new("https://noe.invalid");

    [JsonPropertyName("title")]
    public required string Title { get; init; }

    [JsonPropertyName("body")]
    public required string Body { get; init; }

    [JsonPropertyName("url")]
    public required string Url { get; init; }

    [JsonPropertyName("tag")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? Tag { get; init; }

    [JsonPropertyName("urgent")]
    public bool Urgent { get; init; }

    [JsonPropertyName("badgeCount")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public int? BadgeCount { get; init; }

    public static string SecretPlaceholderBody(string? projectName)
    {
        string project = string.IsNullOrWhiteSpace(projectName) ? "project" : projectName.Trim();
        return TruncateSafe($"Secret requested for {project} — open Noe to provide", MaxBodyLength);
    }

    public static PushPayload Create(
        string title,
        string body,
        string? url = "/",
        string? tag = null,
        bool urgent = false,
        int? badgeCount = null)
    {
        string safeTitle = string.IsNullOrWhiteSpace(title)
            ? "Noe"
            : TruncateSafe(title.Trim(), MaxTitleLength);
        string safeBody = string.IsNullOrWhiteSpace(body)
            ? string.Empty
            : TruncateSafe(body.Trim(), MaxBodyLength);
        string safeUrl = NormalizeSameOriginUrl(url);
        string? safeTag = string.IsNullOrWhiteSpace(tag)
            ? null
            : TruncateSafe(tag.Trim(), MaxTagLength);
        int? safeBadge = badgeCount.HasValue ? Math.Max(0, badgeCount.Value) : null;

        return new PushPayload
        {
            Title = safeTitle,
            Body = safeBody,
            Url = safeUrl,
            Tag = safeTag,
            Urgent = urgent,
            BadgeCount = safeBadge
        };
    }

    public static PushPayload FromMessage(
        PushNotificationMessage message,
        string? projectName = null,
        int? badgeCount = null,
        bool? urgentOverride = null)
    {
        ArgumentNullException.ThrowIfNull(message);

        bool urgent = urgentOverride ?? message.Urgent;
        string? tag = message.Tag;
        if (string.IsNullOrWhiteSpace(tag) && message.RequestId is { } reqId)
        {
            tag = $"needs-you:{reqId.Value}";
        }

        // Strict secret-free guarantee: never embed prompt or secret text in push payloads.
        if (message.Kind == NeedsYouKind.Secret)
        {
            return Create(
                title: "Secret requested",
                body: SecretPlaceholderBody(projectName),
                url: message.Url,
                tag: tag,
                urgent: urgent,
                badgeCount: badgeCount);
        }

        return Create(
            title: message.Title,
            body: message.Body,
            url: message.Url,
            tag: tag,
            urgent: urgent,
            badgeCount: badgeCount);
    }

    /// <summary>
    /// Returns a safe same-origin relative path starting with <c>/</c>, or <c>"/"</c> if unsafe.
    /// Rejects protocol-relative (<c>//evil.com</c>), absolute URLs, backslashes, and script schemes.
    /// </summary>
    public static string NormalizeSameOriginUrl(string? rawUrl)
    {
        if (string.IsNullOrWhiteSpace(rawUrl))
        {
            return "/";
        }

        string trimmed = rawUrl.Trim();
        if (trimmed.Length > MaxUrlLength
            || trimmed.Any(char.IsControl)
            || trimmed.Contains('\\', StringComparison.Ordinal))
        {
            return "/";
        }

        if (!trimmed.StartsWith('/') || trimmed.StartsWith("//", StringComparison.Ordinal))
        {
            return "/";
        }

        if (!Uri.TryCreate(BaseOrigin, trimmed, out Uri? resolved))
        {
            return "/";
        }

        if (!string.Equals(resolved.Scheme, Uri.UriSchemeHttps, StringComparison.OrdinalIgnoreCase)
            || !string.Equals(resolved.Host, BaseOrigin.Host, StringComparison.OrdinalIgnoreCase))
        {
            return "/";
        }

        string candidate = string.Concat(resolved.PathAndQuery, resolved.Fragment);
        if (!candidate.StartsWith('/') || candidate.StartsWith("//", StringComparison.Ordinal))
        {
            return "/";
        }

        return candidate;
    }

    public PushPayload Sanitize(bool? urgentOverride = null) =>
        Create(Title, Body, Url, Tag, urgentOverride ?? Urgent, BadgeCount);

    public string ToJson()
    {
        PushPayload sanitized = Sanitize();
        string json = JsonSerializer.Serialize(sanitized, WebPushJsonContext.Default.PushPayload);
        if (Encoding.UTF8.GetByteCount(json) <= MaxSerializedBytes)
        {
            return json;
        }

        // Extra guard if multi-byte escaping somehow pushes over ceiling.
        PushPayload compact = sanitized with
        {
            Body = TruncateSafe(sanitized.Body, 120),
            Title = TruncateSafe(sanitized.Title, 80)
        };
        return JsonSerializer.Serialize(compact, WebPushJsonContext.Default.PushPayload);
    }

    private static string TruncateSafe(string value, int maxChars)
    {
        if (maxChars <= 0)
        {
            return string.Empty;
        }

        if (value.Length <= maxChars)
        {
            return value;
        }

        if (maxChars == 1)
        {
            return "…";
        }

        int target = maxChars - 1;
        int length = 0;
        foreach (Rune rune in value.EnumerateRunes())
        {
            if (length + rune.Utf16SequenceLength > target)
            {
                break;
            }

            length += rune.Utf16SequenceLength;
        }

        return string.Concat(value.AsSpan(0, length), "…");
    }
}

/// <summary>
/// Queue payload persisted in <c>INoeQueue</c> (<c>notifications</c> queue) for delayed escalation.
/// </summary>
public sealed record PushEscalationItem
{
    public string? RequestId { get; init; }
    public required IReadOnlyList<string> TargetUserIds { get; init; }
    public required PushPayload Payload { get; init; }
    public DateTimeOffset ScheduledAt { get; init; }
}

public sealed record VapidPublicKeyResponse(
    [property: JsonPropertyName("publicKey")] string PublicKey);

public sealed record PushSubscriptionKeysDto(
    [property: JsonPropertyName("p256dh")] string? P256dh,
    [property: JsonPropertyName("auth")] string? Auth)
{
    public override string ToString() =>
        $"PushSubscriptionKeysDto {{ P256dh = {(P256dh is null ? "null" : "[REDACTED]")}, Auth = {(Auth is null ? "null" : "[REDACTED]")} }}";
}

public sealed record PushSubscribeRequest(
    [property: JsonPropertyName("endpoint")] string? Endpoint,
    [property: JsonPropertyName("p256dh")] string? P256dh = null,
    [property: JsonPropertyName("auth")] string? Auth = null,
    [property: JsonPropertyName("keys")] PushSubscriptionKeysDto? Keys = null,
    [property: JsonPropertyName("deviceLabel")] string? DeviceLabel = null)
{
    public override string ToString()
    {
        string origin = Endpoint is null
            ? "null"
            : Uri.TryCreate(Endpoint, UriKind.Absolute, out Uri? uri)
                ? uri.GetLeftPart(UriPartial.Authority)
                : "[invalid]";
        return $"PushSubscribeRequest {{ Origin = {origin}, P256dh = {(P256dh is null ? "null" : "[REDACTED]")}, Auth = {(Auth is null ? "null" : "[REDACTED]")}, Keys = {(Keys is null ? "null" : "[REDACTED]")}, DeviceLabel = {DeviceLabel} }}";
    }
}

public sealed record PushSubscribeResponse(
    [property: JsonPropertyName("subscribed")] bool Subscribed,
    [property: JsonPropertyName("endpointHash")] string EndpointHash);

public sealed record PushUnsubscribeRequest(
    [property: JsonPropertyName("endpoint")] string? Endpoint);

public sealed record PushUnsubscribeResponse(
    [property: JsonPropertyName("removed")] bool Removed);

public sealed record PushErrorResponse(
    [property: JsonPropertyName("error")] string Error);

[JsonSourceGenerationOptions(
    PropertyNamingPolicy = JsonKnownNamingPolicy.CamelCase,
    PropertyNameCaseInsensitive = true,
    WriteIndented = false)]
[JsonSerializable(typeof(PushPayload))]
[JsonSerializable(typeof(PushEscalationItem))]
[JsonSerializable(typeof(VapidPublicKeyResponse))]
[JsonSerializable(typeof(PushSubscribeRequest))]
[JsonSerializable(typeof(PushSubscribeResponse))]
[JsonSerializable(typeof(PushUnsubscribeRequest))]
[JsonSerializable(typeof(PushUnsubscribeResponse))]
[JsonSerializable(typeof(PushErrorResponse))]
public sealed partial class WebPushJsonContext : JsonSerializerContext;
