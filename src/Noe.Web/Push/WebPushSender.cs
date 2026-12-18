using System.Net;
using System.Net.Http.Headers;
using Lib.Net.Http.WebPush;
using Lib.Net.Http.WebPush.Authentication;
using Microsoft.Extensions.Logging;

namespace Noe.Web.Push;

public enum PushDeliveryStatus
{
    Sent,
    Expired,
    RetryableFailure,
    PermanentFailure
}

public sealed record PushDeliveryResult(
    PushDeliveryStatus Status,
    HttpStatusCode? StatusCode = null,
    TimeSpan? RetryAfter = null,
    string? ErrorMessage = null)
{
    public static PushDeliveryResult Sent(HttpStatusCode statusCode = HttpStatusCode.Created) =>
        new(PushDeliveryStatus.Sent, statusCode);

    public static PushDeliveryResult Expired(HttpStatusCode statusCode, string? message = null) =>
        new(PushDeliveryStatus.Expired, statusCode, null, message ?? "Push subscription expired.");

    public static PushDeliveryResult Retryable(HttpStatusCode? statusCode, TimeSpan? retryAfter = null, string? message = null) =>
        new(PushDeliveryStatus.RetryableFailure, statusCode, retryAfter, message ?? "Transient push delivery failure.");

    public static PushDeliveryResult Permanent(HttpStatusCode? statusCode, string? message = null) =>
        new(PushDeliveryStatus.PermanentFailure, statusCode, null, message ?? "Permanent push delivery failure.");
}

public sealed record PushSendRequest(
    StoredPushSubscription Subscription,
    string PayloadJson,
    int TimeToLiveSeconds,
    bool Urgent,
    string? Topic = null);

/// <summary>
/// Transport seam wrapping Web Push delivery so unit tests run completely offline.
/// </summary>
public interface IWebPushSender
{
    ValueTask<PushDeliveryResult> SendAsync(PushSendRequest request, CancellationToken ct = default);
}

/// <summary>
/// Production <see cref="IWebPushSender"/> wrapping <see cref="PushServiceClient"/> from <c>Lib.Net.Http.WebPush</c>.
/// Disables internal 429 retry loops so <c>INoeQueue</c> drives exponential backoff + jitter.
/// </summary>
public sealed class LibNetWebPushSender : IWebPushSender, IDisposable
{
    public const string HttpClientName = "Noe.WebPush";
    private const int MaxTopicLength = 32;

    private readonly PushServiceClient _client;
    private readonly IVapidKeyProvider _keyProvider;
    private readonly WebPushOptions _options;
    private readonly ILogger<LibNetWebPushSender>? _logger;
    private readonly Lock _authGate = new();
    private VapidAuthentication? _cachedAuth;
    private string? _cachedPublicKey;
    private bool _disposed;

    public LibNetWebPushSender(
        PushServiceClient client,
        IVapidKeyProvider keyProvider,
        WebPushOptions options,
        ILogger<LibNetWebPushSender>? logger = null)
    {
        ArgumentNullException.ThrowIfNull(client);
        ArgumentNullException.ThrowIfNull(keyProvider);
        ArgumentNullException.ThrowIfNull(options);

        _client = client;
        _client.AutoRetryAfter = false;
        _keyProvider = keyProvider;
        _options = options;
        _logger = logger;
    }

    public async ValueTask<PushDeliveryResult> SendAsync(PushSendRequest request, CancellationToken ct = default)
    {
        ObjectDisposedException.ThrowIf(_disposed, this);
        ArgumentNullException.ThrowIfNull(request);

        VapidKeyPair keys = await _keyProvider.GetOrCreateKeysAsync(ct).ConfigureAwait(false);
        VapidAuthentication auth = GetOrCreateAuth(keys);

        var subscription = new PushSubscription
        {
            Endpoint = request.Subscription.Endpoint
        };
        subscription.SetKey(PushEncryptionKeyName.P256DH, request.Subscription.P256dh);
        subscription.SetKey(PushEncryptionKeyName.Auth, request.Subscription.Auth);

        var message = new PushMessage(request.PayloadJson)
        {
            TimeToLive = Math.Max(0, request.TimeToLiveSeconds),
            Urgency = request.Urgent ? PushMessageUrgency.High : PushMessageUrgency.Normal,
            Topic = SanitizeTopic(request.Topic)
        };

        try
        {
            await _client.RequestPushMessageDeliveryAsync(
                subscription,
                message,
                auth,
                VapidAuthenticationScheme.Vapid,
                ct).ConfigureAwait(false);

            return PushDeliveryResult.Sent();
        }
        catch (PushServiceClientException ex)
        {
            PushDeliveryResult result = ClassifyException(ex);
            _logger?.LogWarning(
                "Web Push delivery failed for endpointHash={EndpointHash} with status={StatusCode} classification={Classification}.",
                request.Subscription.EndpointHash,
                (int)ex.StatusCode,
                result.Status);
            return result;
        }
        catch (HttpRequestException ex)
        {
            _logger?.LogWarning(
                ex,
                "Web Push transport error for endpointHash={EndpointHash}.",
                request.Subscription.EndpointHash);
            return PushDeliveryResult.Retryable(null, null, "Web Push transport error.");
        }
        catch (TaskCanceledException) when (!ct.IsCancellationRequested)
        {
            _logger?.LogWarning(
                "Web Push request timed out for endpointHash={EndpointHash}.",
                request.Subscription.EndpointHash);
            return PushDeliveryResult.Retryable(null, null, "Web Push request timed out.");
        }
    }

    public static PushDeliveryResult ClassifyException(PushServiceClientException ex)
    {
        ArgumentNullException.ThrowIfNull(ex);

        return ex.StatusCode switch
        {
            HttpStatusCode.NotFound or HttpStatusCode.Gone =>
                PushDeliveryResult.Expired(ex.StatusCode, $"Push subscription expired ({(int)ex.StatusCode})."),
            HttpStatusCode.TooManyRequests =>
                PushDeliveryResult.Retryable(ex.StatusCode, ExtractRetryAfter(ex.Headers), "Push service rate-limited request (429)."),
            >= HttpStatusCode.InternalServerError =>
                PushDeliveryResult.Retryable(ex.StatusCode, ExtractRetryAfter(ex.Headers), $"Push service transient error ({(int)ex.StatusCode})."),
            _ =>
                PushDeliveryResult.Permanent(ex.StatusCode, $"Push service rejected request ({(int)ex.StatusCode}).")
        };
    }

    private VapidAuthentication GetOrCreateAuth(VapidKeyPair keys)
    {
        lock (_authGate)
        {
            if (_cachedAuth is not null && string.Equals(_cachedPublicKey, keys.PublicKey, StringComparison.Ordinal))
            {
                return _cachedAuth;
            }

            _cachedAuth?.Dispose();
            var next = new VapidAuthentication(keys.PublicKey, keys.PrivateKey)
            {
                Subject = _options.Subject
            };
            _cachedAuth = next;
            _cachedPublicKey = keys.PublicKey;
            return next;
        }
    }

    private static TimeSpan? ExtractRetryAfter(HttpResponseHeaders? headers)
    {
        if (headers?.RetryAfter is not { } retryAfter)
        {
            return null;
        }

        if (retryAfter.Delta is { } delta && delta > TimeSpan.Zero)
        {
            return delta;
        }

        if (retryAfter.Date is { } date)
        {
            TimeSpan remaining = date - DateTimeOffset.UtcNow;
            return remaining > TimeSpan.Zero ? remaining : null;
        }

        return null;
    }

    private static string? SanitizeTopic(string? rawTopic)
    {
        if (string.IsNullOrWhiteSpace(rawTopic))
        {
            return null;
        }

        Span<char> buffer = stackalloc char[Math.Min(rawTopic.Length, MaxTopicLength)];
        int written = 0;
        foreach (char c in rawTopic)
        {
            if (written >= MaxTopicLength)
            {
                break;
            }

            if (char.IsAsciiLetterOrDigit(c) || c is '-' or '_')
            {
                buffer[written++] = c;
            }
            else if (c is ':' or '.' or '/')
            {
                buffer[written++] = '-';
            }
        }

        return written > 0 ? new string(buffer[..written]) : null;
    }

    public void Dispose()
    {
        if (_disposed)
        {
            return;
        }

        _disposed = true;
        lock (_authGate)
        {
            _cachedAuth?.Dispose();
            _cachedAuth = null;
            _cachedPublicKey = null;
        }
    }
}
