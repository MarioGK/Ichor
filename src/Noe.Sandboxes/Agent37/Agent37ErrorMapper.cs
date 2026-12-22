using System.Globalization;
using System.Net;
using System.Net.Http.Headers;
using System.Text.Json;

namespace Noe.Sandboxes.Agent37;

/// <summary>
/// Distinguishes Agent 37's two HTTP planes and error envelope formats (F03 §4.1, §4.5).
/// </summary>
public enum Agent37ErrorPlane
{
    Management,
    GuestTransport
}

/// <summary>
/// Typed error codes mapped from Agent 37 management (nested object) and guest/edge (flat string) envelopes (F03 §4.5).
/// </summary>
public enum Agent37ErrorCode
{
    Unknown = 0,
    UnexpectedRedirect,
    InvalidRequest,
    ImageTooLarge,
    InvalidApiKey,
    InsufficientBalance,
    InstanceSuspended,
    Forbidden,
    NotFound,
    InstanceLimitReached,
    IdempotencyKeyReused,
    TryAgain,
    CapacityUnavailable,
    BuildConflict,
    WebhookLimitReached,
    AutoWakeDisabled,
    RateLimited,
    MemoryNotSaved,
    ProvisioningFailed,
    ContainerUnavailable,
    ContainerUnreachable,
    UpstreamUnreachable,
    NoCapacity,
    InstanceSaturated,
    HostMeshNotReady,
    WakeTimeout,
    WakeFailed,
    UpstreamTimeout,
    ProtocolError,
    UncertainOutcome
}

/// <summary>
/// Normalized representation of an Agent 37 HTTP error response across both management and guest planes.
/// </summary>
public sealed record Agent37Error(
    HttpStatusCode StatusCode,
    Agent37ErrorCode Code,
    string RawCode,
    string Message,
    Agent37ErrorPlane Plane,
    bool IsFlatEnvelope,
    bool IsRetryable,
    bool RequiresNeedsYou,
    bool InstanceLeftSleepingWithoutMemory,
    string? Detail = null,
    TimeSpan? RetryAfter = null,
    string? RedirectLocation = null);

/// <summary>
/// Exception thrown when an Agent 37 management or guest HTTP request returns a non-success or blocked redirect response.
/// </summary>
public sealed class Agent37ApiException : Exception
{
    public Agent37ApiException(Agent37Error error, Exception? innerException = null)
        : base(FormatMessage(error), innerException)
    {
        Error = error ?? throw new ArgumentNullException(nameof(error));
    }

    public Agent37Error Error { get; }
    public HttpStatusCode StatusCode => Error.StatusCode;
    public Agent37ErrorCode Code => Error.Code;
    public string RawCode => Error.RawCode;
    public string? Detail => Error.Detail;
    public Agent37ErrorPlane Plane => Error.Plane;
    public bool IsFlatEnvelope => Error.IsFlatEnvelope;
    public bool IsRetryable => Error.IsRetryable;
    public bool RequiresNeedsYou => Error.RequiresNeedsYou;
    public bool InstanceLeftSleepingWithoutMemory => Error.InstanceLeftSleepingWithoutMemory;
    public TimeSpan? RetryAfter => Error.RetryAfter;
    public string? RedirectLocation => Error.RedirectLocation;

    private static string FormatMessage(Agent37Error error)
    {
        ArgumentNullException.ThrowIfNull(error);
        return string.IsNullOrWhiteSpace(error.Detail)
            ? $"Agent 37 {error.Plane} API error ({(int)error.StatusCode} {error.RawCode}): {error.Message}"
            : $"Agent 37 {error.Plane} API error ({(int)error.StatusCode} {error.RawCode}): {error.Message} [detail: {error.Detail}]";
    }
}

/// <summary>
/// Parses Agent 37's dual error envelopes — nested <c>{"error": {"code", "message", "detail"?}}</c> on management
/// and flat <c>{"error": "&lt;code&gt;", "message"?}</c> on guest/edge — plus blocked 3xx redirects (F03 §4.5).
/// </summary>
public static class Agent37ErrorMapper
{
    public static bool IsRedirectStatus(HttpStatusCode statusCode) =>
        (int)statusCode is >= 300 and <= 399;

    public static Agent37ApiException CreateProtocolException(
        HttpStatusCode statusCode,
        Agent37ErrorCode code,
        string rawCode,
        string message,
        Agent37ErrorPlane plane = Agent37ErrorPlane.Management,
        string? detail = null)
    {
        var error = new Agent37Error(
            StatusCode: statusCode,
            Code: code,
            RawCode: rawCode,
            Message: message,
            Plane: plane,
            IsFlatEnvelope: false,
            IsRetryable: false,
            RequiresNeedsYou: false,
            InstanceLeftSleepingWithoutMemory: false,
            Detail: detail);
        return new Agent37ApiException(error);
    }

    public static async Task<Agent37ApiException> CreateExceptionAsync(
        HttpResponseMessage response,
        Agent37ErrorPlane plane,
        CancellationToken ct,
        TimeProvider? timeProvider = null)
    {
        ArgumentNullException.ThrowIfNull(response);

        string? body = null;
        if (response.Content is not null)
        {
            body = await response.Content.ReadAsStringAsync(ct).ConfigureAwait(false);
        }

        TimeSpan? retryAfter = ParseRetryAfter(response.Headers.RetryAfter, timeProvider);
        string? redirectLocation = response.Headers.Location?.ToString();

        Agent37Error error = MapResponse(response.StatusCode, body, plane, retryAfter, redirectLocation);
        return new Agent37ApiException(error);
    }

    public static Agent37Error MapResponse(
        HttpStatusCode statusCode,
        string? responseBody,
        Agent37ErrorPlane plane,
        TimeSpan? retryAfter = null,
        string? redirectLocation = null)
    {
        if (IsRedirectStatus(statusCode))
        {
            string message = string.IsNullOrWhiteSpace(redirectLocation)
                ? $"Agent 37 {plane} request received HTTP {(int)statusCode} redirect, which is blocked to prevent credential leakage."
                : $"Agent 37 {plane} request received HTTP {(int)statusCode} redirect to '{redirectLocation}', which is blocked to prevent credential leakage.";

            return new Agent37Error(
                StatusCode: statusCode,
                Code: Agent37ErrorCode.UnexpectedRedirect,
                RawCode: "redirect_blocked",
                Message: message,
                Plane: plane,
                IsFlatEnvelope: false,
                IsRetryable: false,
                RequiresNeedsYou: false,
                InstanceLeftSleepingWithoutMemory: false,
                Detail: null,
                RetryAfter: null,
                RedirectLocation: redirectLocation);
        }

        string? rawCode = null;
        string? messageText = null;
        string? detail = null;
        bool isFlatEnvelope = false;

        if (!string.IsNullOrWhiteSpace(responseBody))
        {
            TryParseErrorEnvelope(responseBody, out rawCode, out messageText, out detail, out isFlatEnvelope);
        }

        Agent37ErrorCode mappedCode = MapErrorCode(statusCode, rawCode);
        string effectiveRawCode = !string.IsNullOrWhiteSpace(rawCode)
            ? rawCode!
            : FallbackRawCode(mappedCode, statusCode);
        string effectiveMessage = !string.IsNullOrWhiteSpace(messageText)
            ? messageText!
            : $"HTTP {(int)statusCode} ({statusCode}) returned by Agent 37 {plane} API.";

        bool isRetryable = DetermineRetryable(statusCode, mappedCode);
        bool requiresNeedsYou = mappedCode is
            Agent37ErrorCode.InsufficientBalance or
            Agent37ErrorCode.InstanceSuspended or
            Agent37ErrorCode.InvalidApiKey or
            Agent37ErrorCode.Forbidden;
        bool leftSleepingWithoutMemory = mappedCode == Agent37ErrorCode.MemoryNotSaved;

        return new Agent37Error(
            StatusCode: statusCode,
            Code: mappedCode,
            RawCode: effectiveRawCode,
            Message: effectiveMessage,
            Plane: plane,
            IsFlatEnvelope: isFlatEnvelope,
            IsRetryable: isRetryable,
            RequiresNeedsYou: requiresNeedsYou,
            InstanceLeftSleepingWithoutMemory: leftSleepingWithoutMemory,
            Detail: detail,
            RetryAfter: retryAfter,
            RedirectLocation: null);
    }

    private static void TryParseErrorEnvelope(
        string responseBody,
        out string? rawCode,
        out string? message,
        out string? detail,
        out bool isFlatEnvelope)
    {
        rawCode = null;
        message = null;
        detail = null;
        isFlatEnvelope = false;

        try
        {
            using var document = JsonDocument.Parse(responseBody);
            JsonElement root = document.RootElement;
            if (root.ValueKind != JsonValueKind.Object)
                return;

            if (root.TryGetProperty("error", out JsonElement errorElement))
            {
                // CRITICAL (F03 Finding #4): Check String BEFORE Object!
                // Guest/edge/exec/logs return flat {"error": "<code>", "message"?}.
                if (errorElement.ValueKind == JsonValueKind.String)
                {
                    isFlatEnvelope = true;
                    rawCode = errorElement.GetString();
                    if (root.TryGetProperty("message", out JsonElement topMsg) && topMsg.ValueKind == JsonValueKind.String)
                        message = topMsg.GetString();
                    if (root.TryGetProperty("detail", out JsonElement topDetail) && topDetail.ValueKind == JsonValueKind.String)
                        detail = topDetail.GetString();
                    return;
                }

                // Management API returns nested {"error": {"code", "message", "detail"?}}.
                if (errorElement.ValueKind == JsonValueKind.Object)
                {
                    isFlatEnvelope = false;
                    if (errorElement.TryGetProperty("code", out JsonElement codeEl) && codeEl.ValueKind == JsonValueKind.String)
                        rawCode = codeEl.GetString();
                    if (errorElement.TryGetProperty("message", out JsonElement msgEl) && msgEl.ValueKind == JsonValueKind.String)
                        message = msgEl.GetString();
                    if (errorElement.TryGetProperty("detail", out JsonElement detailEl) && detailEl.ValueKind == JsonValueKind.String)
                        detail = detailEl.GetString();
                    return;
                }
            }

            if (root.TryGetProperty("message", out JsonElement fallbackMsg) && fallbackMsg.ValueKind == JsonValueKind.String)
                message = fallbackMsg.GetString();
        }
        catch (JsonException)
        {
            // Non-JSON error body (e.g., plain-text proxy error): fall back to status code mapping.
        }
    }

    private static Agent37ErrorCode MapErrorCode(HttpStatusCode statusCode, string? rawCode)
    {
        if (!string.IsNullOrWhiteSpace(rawCode))
        {
            return rawCode.Trim().ToLowerInvariant() switch
            {
                "invalid_request" => Agent37ErrorCode.InvalidRequest,
                "image_too_large" => Agent37ErrorCode.ImageTooLarge,
                "invalid_api_key" => Agent37ErrorCode.InvalidApiKey,
                "insufficient_balance" => Agent37ErrorCode.InsufficientBalance,
                "instance_suspended" => Agent37ErrorCode.InstanceSuspended,
                "forbidden" or "ip_not_allowed" or "tier_limit" => Agent37ErrorCode.Forbidden,
                "not_found" => Agent37ErrorCode.NotFound,
                "instance_limit_reached" => Agent37ErrorCode.InstanceLimitReached,
                "idempotency_key_reused" => Agent37ErrorCode.IdempotencyKeyReused,
                "try_again" => Agent37ErrorCode.TryAgain,
                "capacity_unavailable" => Agent37ErrorCode.CapacityUnavailable,
                "build_conflict" => Agent37ErrorCode.BuildConflict,
                "webhook_limit_reached" => Agent37ErrorCode.WebhookLimitReached,
                "auto_wake_disabled" => Agent37ErrorCode.AutoWakeDisabled,
                "rate_limited" => Agent37ErrorCode.RateLimited,
                "memory_not_saved" => Agent37ErrorCode.MemoryNotSaved,
                "provisioning_failed" => Agent37ErrorCode.ProvisioningFailed,
                "container_unavailable" => Agent37ErrorCode.ContainerUnavailable,
                "container_unreachable" => Agent37ErrorCode.ContainerUnreachable,
                "upstream_unreachable" => Agent37ErrorCode.UpstreamUnreachable,
                "no_capacity" => Agent37ErrorCode.NoCapacity,
                "instance_saturated" => Agent37ErrorCode.InstanceSaturated,
                "host_mesh_not_ready" => Agent37ErrorCode.HostMeshNotReady,
                "wake_timeout" => Agent37ErrorCode.WakeTimeout,
                "wake_failed" => Agent37ErrorCode.WakeFailed,
                "upstream_timeout" => Agent37ErrorCode.UpstreamTimeout,
                _ => MapFromStatusCodeOnly(statusCode)
            };
        }

        return MapFromStatusCodeOnly(statusCode);
    }

    private static Agent37ErrorCode MapFromStatusCodeOnly(HttpStatusCode statusCode) =>
        statusCode switch
        {
            HttpStatusCode.BadRequest => Agent37ErrorCode.InvalidRequest,
            HttpStatusCode.Unauthorized => Agent37ErrorCode.InvalidApiKey,
            HttpStatusCode.PaymentRequired => Agent37ErrorCode.InsufficientBalance,
            HttpStatusCode.Forbidden => Agent37ErrorCode.Forbidden,
            HttpStatusCode.NotFound => Agent37ErrorCode.NotFound,
            HttpStatusCode.TooManyRequests => Agent37ErrorCode.RateLimited,
            HttpStatusCode.GatewayTimeout => Agent37ErrorCode.UpstreamTimeout,
            _ => Agent37ErrorCode.Unknown
        };

    private static bool DetermineRetryable(HttpStatusCode statusCode, Agent37ErrorCode code) =>
        code switch
        {
            // 504 try_again / upstream_timeout means work may still be running inside guest; check state first!
            Agent37ErrorCode.TryAgain => statusCode != HttpStatusCode.GatewayTimeout,
            Agent37ErrorCode.CapacityUnavailable => true,
            Agent37ErrorCode.BuildConflict => true,
            Agent37ErrorCode.RateLimited => true,
            Agent37ErrorCode.NoCapacity => true,
            Agent37ErrorCode.ContainerUnreachable => true,
            Agent37ErrorCode.UpstreamUnreachable => true,
            Agent37ErrorCode.InstanceSaturated => true,
            Agent37ErrorCode.HostMeshNotReady => true,
            Agent37ErrorCode.WakeTimeout => true,
            Agent37ErrorCode.WakeFailed => true,
            _ => false
        };

    private static string FallbackRawCode(Agent37ErrorCode mapped, HttpStatusCode statusCode) =>
        mapped switch
        {
            Agent37ErrorCode.InvalidRequest => "invalid_request",
            Agent37ErrorCode.InvalidApiKey => "invalid_api_key",
            Agent37ErrorCode.InsufficientBalance => "insufficient_balance",
            Agent37ErrorCode.Forbidden => "forbidden",
            Agent37ErrorCode.NotFound => "not_found",
            Agent37ErrorCode.RateLimited => "rate_limited",
            Agent37ErrorCode.UpstreamTimeout => "upstream_timeout",
            _ => string.Create(CultureInfo.InvariantCulture, $"http_{(int)statusCode}")
        };

    private static TimeSpan? ParseRetryAfter(RetryConditionHeaderValue? retryAfter, TimeProvider? timeProvider = null)
    {
        if (retryAfter is null)
            return null;

        if (retryAfter.Delta is { } delta)
            return delta < TimeSpan.Zero ? TimeSpan.Zero : delta;

        if (retryAfter.Date is { } date)
        {
            TimeSpan remaining = date - (timeProvider ?? TimeProvider.System).GetUtcNow();
            return remaining < TimeSpan.Zero ? TimeSpan.Zero : remaining;
        }

        return null;
    }
}
