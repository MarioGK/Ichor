using System.Data.Common;
using System.Runtime.InteropServices;
using System.Text.Json;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Noe.Abstractions.Events;
using Noe.Contracts.Events;
using Noe.Primitives;

namespace Noe.GitHub.Ingress;

/// <summary>A webhook request as the transport saw it.</summary>
/// <param name="Headers">Request headers; lookup is case-insensitive.</param>
/// <param name="Body">The unread request body.</param>
/// <param name="ContentLength">Declared length, used to refuse oversized bodies before reading.</param>
public sealed record GitHubWebhookRequest(IReadOnlyDictionary<string, string> Headers, Stream Body, long? ContentLength = null);

/// <summary>The HTTP answer for one delivery. 202 is returned only after the durable commit.</summary>
public sealed record GitHubIngressResult(int StatusCode, WebhookReceipt? Receipt, string? ErrorCode = null, string? Message = null)
{
    public bool Accepted => StatusCode == 202;

    public bool Duplicate => Receipt?.Deduplicated == true;

    internal static GitHubIngressResult Fail(int status, string code, string message) => new(status, null, code, message);
}

/// <summary>
/// <c>POST /hooks/github</c> (§16.1, §6.3; Astra H21/B03). The body streams through HMAC-SHA256 (every configured
/// secret, for rotation overlap) and SHA-256 in pooled chunks with a hard size cap, spilling past a small threshold
/// to a staging file. Only a verified body is normalized, stored content-addressed and committed — receipt and
/// queue item in one FULL transaction — before 202 is returned.
/// </summary>
public sealed partial class GitHubWebhookIngress : IWebhookIngress
{
    private readonly GitHubIngressOptions _options;
    private readonly IGitHubWebhookSecretSource _secrets;
    private readonly GitHubPayloadStore _payloads;
    private readonly GitHubInboxStore _inbox;
    private readonly GitHubEventNormalizer _normalizer;
    private readonly TimeProvider _time;
    private readonly GitHubDeliveryReconciler? _reconciler;
    private readonly ILogger _logger;

    public GitHubWebhookIngress(
        GitHubIngressOptions options,
        IGitHubWebhookSecretSource secrets,
        GitHubPayloadStore payloads,
        GitHubInboxStore inbox,
        GitHubEventNormalizer normalizer,
        TimeProvider? timeProvider = null,
        GitHubDeliveryReconciler? reconciler = null,
        ILogger<GitHubWebhookIngress>? logger = null)
    {
        ArgumentNullException.ThrowIfNull(options);
        _options = options.Validate();
        _secrets = secrets ?? throw new ArgumentNullException(nameof(secrets));
        _payloads = payloads ?? throw new ArgumentNullException(nameof(payloads));
        _inbox = inbox ?? throw new ArgumentNullException(nameof(inbox));
        _normalizer = normalizer ?? throw new ArgumentNullException(nameof(normalizer));
        _time = timeProvider ?? TimeProvider.System;
        _reconciler = reconciler;
        _logger = logger ?? (ILogger)NullLogger.Instance;
    }

    public async ValueTask<NoeResult<WebhookReceipt>> IngestAsync(
        string provider, IReadOnlyDictionary<string, string> headers, Stream body, CancellationToken ct = default)
    {
        if (!string.Equals(provider, GitHubIngressOptions.ProviderName, StringComparison.OrdinalIgnoreCase))
            return NoeResult<WebhookReceipt>.Failure(NoeErrorCode.CapabilityNotSupported, $"Provider '{provider}' is not handled by GitHub ingress.");
        long? length = long.TryParse(GitHubWebhookHeaders.Find(headers, GitHubWebhookHeaders.ContentLength), out var declared) ? declared : null;
        var result = await IngestGitHubAsync(new GitHubWebhookRequest(headers, body, length), ct).ConfigureAwait(false);
        if (result.Receipt is { } receipt)
            return NoeResult<WebhookReceipt>.Success(receipt);
        var code = result.StatusCode switch
        {
            401 => NoeErrorCode.PolicyDenied,
            409 => NoeErrorCode.IdempotencyConflict,
            413 => NoeErrorCode.BudgetExceeded,
            503 => NoeErrorCode.AuthorityUnavailable,
            _ => NoeErrorCode.ValidationFailed,
        };
        return NoeResult<WebhookReceipt>.Failure(code, result.Message ?? "Webhook rejected.");
    }

    public async ValueTask<int> ReconcileFailedDeliveriesAsync(string provider, CancellationToken ct = default)
    {
        if (_reconciler is null || !string.Equals(provider, GitHubIngressOptions.ProviderName, StringComparison.OrdinalIgnoreCase))
            return 0;
        var report = await _reconciler.ReconcileAsync(GitHubReconcileTrigger.Operator, ct).ConfigureAwait(false);
        return report.RedeliveriesRequested + report.Ingested;
    }

    public async ValueTask<WebhookReceipt?> GetReceiptAsync(string provider, string deliveryId, CancellationToken ct = default)
    {
        if (!string.Equals(provider, GitHubIngressOptions.ProviderName, StringComparison.OrdinalIgnoreCase)
            || !GitHubWebhookHeaders.IsValidDeliveryId(deliveryId, _options.MaxDeliveryIdLength))
            return null;
        return await _inbox.GetReceiptAsync(deliveryId, ct).ConfigureAwait(false);
    }

    /// <summary>Verifies, stores and durably commits one signed delivery and returns the HTTP status to answer with.</summary>
    public async ValueTask<GitHubIngressResult> IngestGitHubAsync(GitHubWebhookRequest request, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(request);
        var headers = request.Headers;
        var deliveryId = GitHubWebhookHeaders.Find(headers, GitHubWebhookHeaders.Delivery)?.Trim();
        if (!GitHubWebhookHeaders.IsValidDeliveryId(deliveryId, _options.MaxDeliveryIdLength))
            return GitHubIngressResult.Fail(400, "invalid_delivery", "X-GitHub-Delivery is missing or malformed.");
        var eventName = GitHubWebhookHeaders.Find(headers, GitHubWebhookHeaders.Event)?.Trim();
        if (!GitHubWebhookHeaders.IsWellFormedEventName(eventName))
            return GitHubIngressResult.Fail(400, "invalid_event", "X-GitHub-Event is missing or malformed.");
        if (!_options.AllowedEventSet.Contains(eventName!))
            return GitHubIngressResult.Fail(400, "event_not_allowed", "This event type is not accepted.");
        if (!GitHubWebhookHeaders.IsJsonContentType(GitHubWebhookHeaders.Find(headers, GitHubWebhookHeaders.ContentType)))
            return GitHubIngressResult.Fail(415, "unsupported_media_type", "Webhook bodies must be application/json.");
        if (!GitHubWebhookHeaders.TryParseSignature(GitHubWebhookHeaders.Find(headers, GitHubWebhookHeaders.Signature256), out var expectedMac))
        {
            LogRejected(_logger, deliveryId!, 401, "missing_or_malformed_signature");
            return GitHubIngressResult.Fail(401, "invalid_signature", "X-Hub-Signature-256 is missing or malformed.");
        }

        if (request.ContentLength is { } declared && declared > _options.MaxBodyBytes)
            return GitHubIngressResult.Fail(413, "payload_too_large", "The webhook body exceeds the configured limit.");

        var secrets = await _secrets.GetSecretsAsync(ct).ConfigureAwait(false);
        if (secrets.Count == 0)
            return GitHubIngressResult.Fail(503, "not_configured", "No webhook secret is configured.");

        var spool = await GitHubWebhookBodySpooler.SpoolAsync(request.Body, secrets, _options, _payloads.StagingDirectory, ct)
            .ConfigureAwait(false);
        if (spool.Outcome == SpoolOutcome.TooLarge)
        {
            LogRejected(_logger, deliveryId!, 413, "payload_too_large");
            return GitHubIngressResult.Fail(413, "payload_too_large", "The webhook body exceeds the configured limit.");
        }

        await using var body = spool.Body!;
        if (!body.MatchesAny(expectedMac))
        {
            LogRejected(_logger, deliveryId!, 401, "signature_mismatch");
            return GitHubIngressResult.Fail(401, "invalid_signature", "The webhook signature does not match.");
        }

        var receivedAt = _time.GetUtcNow();
        var context = new GitHubDeliveryContext(deliveryId!, eventName!, body.Digest, GitHubPayloadStore.FormatRef(body.Digest),
            body.Length, receivedAt, SignatureVerified: true);
        NormalizedGitHubEvent normalized;
        try
        {
            await using var read = body.OpenRead();
            normalized = await _normalizer.NormalizeAsync(context, read, ct).ConfigureAwait(false);
        }
        catch (JsonException)
        {
            return GitHubIngressResult.Fail(400, "invalid_payload", "The webhook body is not a JSON object.");
        }

        if (!await TryPersistAsync(body, context.DeliveryId, ct).ConfigureAwait(false))
            return GitHubIngressResult.Fail(503, "store_unavailable", "The payload could not be stored; it will be reconciled.");
        return await CommitAsync(context, normalized, GitHubInboxStore.StatusAccepted, ct).ConfigureAwait(false);
    }

    /// <summary>
    /// Ingests a payload fetched through the authenticated App API during reconciliation. It passes the same
    /// <c>inbox_receipts</c> idempotency guard as a signed delivery.
    /// </summary>
    public async ValueTask<GitHubIngressResult> IngestReconciledAsync(
        string deliveryId, string eventName, ReadOnlyMemory<byte> payload, CancellationToken ct = default)
    {
        if (!GitHubWebhookHeaders.IsValidDeliveryId(deliveryId, _options.MaxDeliveryIdLength))
            return GitHubIngressResult.Fail(400, "invalid_delivery", "Delivery ID is malformed.");
        if (!GitHubWebhookHeaders.IsWellFormedEventName(eventName) || !_options.AllowedEventSet.Contains(eventName))
            return GitHubIngressResult.Fail(400, "event_not_allowed", "This event type is not accepted.");
        if (payload.Length > _options.MaxBodyBytes)
            return GitHubIngressResult.Fail(413, "payload_too_large", "The payload exceeds the configured limit.");

        var digest = Sha256Digest.Compute(payload.Span);
        var context = new GitHubDeliveryContext(deliveryId, eventName, digest, GitHubPayloadStore.FormatRef(digest), payload.Length,
            _time.GetUtcNow(), SignatureVerified: false);
        NormalizedGitHubEvent normalized;
        try
        {
            using var read = CreateReadOnlyStream(payload);
            normalized = await _normalizer.NormalizeAsync(context, read, ct).ConfigureAwait(false);
        }
        catch (JsonException)
        {
            return GitHubIngressResult.Fail(400, "invalid_payload", "The payload is not a JSON object.");
        }

        await using var spooled = new SpooledWebhookBody(payload, digest, []);
        if (!await TryPersistAsync(spooled, deliveryId, ct).ConfigureAwait(false))
            return GitHubIngressResult.Fail(503, "store_unavailable", "The payload could not be stored.");
        return await CommitAsync(context, normalized, GitHubInboxStore.StatusReconciled, ct).ConfigureAwait(false);
    }

    private static MemoryStream CreateReadOnlyStream(ReadOnlyMemory<byte> payload) =>
        MemoryMarshal.TryGetArray(payload, out var segment) && segment.Array is not null
            ? new MemoryStream(segment.Array, segment.Offset, segment.Count, writable: false, publiclyVisible: true)
            : new MemoryStream(payload.ToArray(), 0, payload.Length, writable: false, publiclyVisible: true);

    // The payload must be durable before the receipt that references it commits.
    private async ValueTask<bool> TryPersistAsync(SpooledWebhookBody body, string deliveryId, CancellationToken ct)
    {
        try
        {
            await _payloads.PersistAsync(body, ct).ConfigureAwait(false);
            return true;
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            LogCommitFailed(_logger, deliveryId, error.GetType().Name);
            return false;
        }
    }

    private async ValueTask<GitHubIngressResult> CommitAsync(
        GitHubDeliveryContext context, NormalizedGitHubEvent normalized, string status, CancellationToken ct)
    {
        var record = new GitHubInboxRecord(WebhookId.New(), context, normalized, status, context.ReceivedAt + _options.ReceiptRetention);
        GitHubInboxCommitResult committed;
        try
        {
            committed = await _inbox.CommitAsync(record, ct, _options.PayloadReplayWindow).ConfigureAwait(false);
        }
        catch (Noe.Queues.Engine.QueueIdempotencyConflictException)
        {
            // The inbox queue still remembers this delivery under a dedupe receipt that outlived its inbox receipt.
            // It was processed; acknowledge so redelivery stops. Nothing was written (the callback rolled back).
            return new GitHubIngressResult(200, GitHubInboxStore.ToReceipt(
                new GitHubInboxRecord(WebhookId.New(), context, normalized, status, context.ReceivedAt), deduplicated: true));
        }
        catch (InvalidOperationException error) when (error is not ObjectDisposedException)
        {
            // Raised by the term provider when this node is not the authority, or by the writer when it stopped.
            LogCommitFailed(_logger, context.DeliveryId, error.GetType().Name);
            return GitHubIngressResult.Fail(503, "authority_unavailable", "The delivery could not be committed; it will be reconciled.");
        }
        catch (DbException error)
        {
            LogCommitFailed(_logger, context.DeliveryId, error.GetType().Name);
            return GitHubIngressResult.Fail(503, "store_unavailable", "The delivery could not be committed; it will be reconciled.");
        }

        switch (committed.Status)
        {
            case GitHubInboxCommitStatus.Accepted:
                LogAccepted(_logger, context.DeliveryId, context.EventName, normalized.Envelope.EventType, context.ContentLength);
                return new GitHubIngressResult(202, committed.Receipt);
            case GitHubInboxCommitStatus.Duplicate:
                if (committed.Receipt is { } original && original.DeliveryId != context.DeliveryId)
                    LogRejected(_logger, context.DeliveryId, 200, "payload_replay");
                return new GitHubIngressResult(200, committed.Receipt);
            default:
                LogRejected(_logger, context.DeliveryId, 409, "digest_conflict");
                return GitHubIngressResult.Fail(409, "delivery_conflict", "This delivery ID was already received with a different payload.");
        }
    }

    [LoggerMessage(EventId = 4101, Level = LogLevel.Information, Message = "GitHub delivery {DeliveryId} ({EventName} -> {EventType}, {Length} bytes) committed to the inbox.")]
    private static partial void LogAccepted(ILogger logger, string deliveryId, string eventName, string eventType, long length);

    [LoggerMessage(EventId = 4102, Level = LogLevel.Warning, Message = "GitHub delivery {DeliveryId} rejected with {Status}: {Reason}.")]
    private static partial void LogRejected(ILogger logger, string deliveryId, int status, string reason);

    [LoggerMessage(EventId = 4103, Level = LogLevel.Error, Message = "GitHub delivery {DeliveryId} could not be committed ({ErrorType}).")]
    private static partial void LogCommitFailed(ILogger logger, string deliveryId, string errorType);
}
