using System.Text;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Noe.Data.Entities;
using Noe.Primitives;
using Noe.Sandboxes.Agent37;

namespace Noe.Sandboxes.Bootstrap;

/// <summary>
/// Processes inbound <c>POST /hooks/agent37</c> Standard Webhooks deliveries (F03 §4.7, S02):
/// verifies HMAC-SHA256 via <see cref="Agent37WebhookVerifier"/> over exact raw bytes, records durable
/// idempotent <see cref="InboxReceiptEntity"/> keyed on <c>webhook-id</c>, and updates tracked sandbox state
/// on <c>instance.status.updated</c> monotonically by event timestamp without ever triggering an accidental wake.
/// </summary>
public sealed class Agent37WebhookHandler
{
    public const string WebhookSource = "agent37";
    public const string InstanceStatusUpdatedEventType = "instance.status.updated";

    private static readonly UTF8Encoding Utf8NoBom = new(encoderShouldEmitUTF8Identifier: false, throwOnInvalidBytes: true);

    private readonly Agent37WebhookVerifier _verifier;
    private readonly IAgent37InboxReceiptStore _receiptStore;
    private readonly ISandboxStateTracker _stateTracker;
    private readonly SandboxBootstrapOptions _options;
    private readonly TimeProvider _timeProvider;
    private readonly ILogger<Agent37WebhookHandler> _logger;

    public Agent37WebhookHandler(
        Agent37WebhookVerifier verifier,
        IAgent37InboxReceiptStore receiptStore,
        ISandboxStateTracker stateTracker,
        SandboxBootstrapOptions? options = null,
        TimeProvider? timeProvider = null,
        ILogger<Agent37WebhookHandler>? logger = null)
    {
        _verifier = verifier ?? throw new ArgumentNullException(nameof(verifier));
        _receiptStore = receiptStore ?? throw new ArgumentNullException(nameof(receiptStore));
        _stateTracker = stateTracker ?? throw new ArgumentNullException(nameof(stateTracker));
        _options = options ?? new SandboxBootstrapOptions();
        _timeProvider = timeProvider ?? TimeProvider.System;
        _logger = logger ?? NullLogger<Agent37WebhookHandler>.Instance;
    }

    public Task<Agent37WebhookHandleResult> HandleAsync(
        IReadOnlyDictionary<string, string> headers,
        string rawBody,
        string? signingSecretOverride = null,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(rawBody);
        return HandleAsync(headers, Utf8NoBom.GetBytes(rawBody), signingSecretOverride, ct);
    }

    public async Task<Agent37WebhookHandleResult> HandleAsync(
        IReadOnlyDictionary<string, string> headers,
        ReadOnlyMemory<byte> rawBodyBytes,
        string? signingSecretOverride = null,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(headers);
        ct.ThrowIfCancellationRequested();

        string? webhookId = GetHeaderCaseInsensitive(headers, Agent37WebhookVerifier.WebhookIdHeader);
        string? webhookTimestamp = GetHeaderCaseInsensitive(headers, Agent37WebhookVerifier.WebhookTimestampHeader);
        string? webhookSignature = GetHeaderCaseInsensitive(headers, Agent37WebhookVerifier.WebhookSignatureHeader);

        string signingSecret = signingSecretOverride ?? _options.WebhookSigningSecretProvider?.Invoke() ?? string.Empty;

        Agent37WebhookVerificationResult verification = _verifier.VerifyAndParse(
            webhookId,
            webhookTimestamp,
            webhookSignature,
            rawBodyBytes.Span,
            signingSecret);

        if (!verification.IsValid || verification.Event is null || string.IsNullOrWhiteSpace(verification.WebhookId))
        {
            _logger.LogWarning(
                "Rejected Agent 37 webhook delivery {WebhookId}: {FailureReason} ({ErrorMessage}).",
                webhookId ?? "<missing>",
                verification.FailureReason,
                verification.ErrorMessage);

            return new Agent37WebhookHandleResult(
                Status: Agent37WebhookProcessingStatus.Rejected,
                Accepted: false,
                StateUpdated: false,
                Deduplicated: false,
                MemoryNotRestored: false,
                WebhookId: webhookId,
                VerificationFailure: verification.FailureReason,
                DiagnosticMessage: verification.ErrorMessage);
        }

        Agent37WebhookEvent evt = verification.Event;
        DateTimeOffset nowUtc = _timeProvider.GetUtcNow();
        Sha256Digest payloadDigest = Sha256Digest.Compute(rawBodyBytes.Span);

        var receipt = new InboxReceiptEntity
        {
            Source = WebhookSource,
            DeliveryId = verification.WebhookId,
            WebhookId = verification.WebhookId,
            EventName = evt.Type,
            PayloadDigest = payloadDigest.Value,
            ContentLength = rawBodyBytes.Length,
            SignatureVerified = true,
            ReceivedAtMs = nowUtc.ToUnixTimeMilliseconds()
        };

        bool inserted = await _receiptStore.TryRecordAsync(receipt, ct).ConfigureAwait(false);
        if (!inserted)
        {
            InboxReceiptEntity? existingReceipt = await _receiptStore
                .GetByWebhookIdAsync(verification.WebhookId, ct)
                .ConfigureAwait(false);

            if (existingReceipt?.PayloadDigest != payloadDigest.Value)
                return new(Agent37WebhookProcessingStatus.Rejected, false, false, false, false,
                    WebhookId: verification.WebhookId, DiagnosticMessage: "Webhook delivery digest conflict.");

            // A crash after insert leaves the receipt pending. Redelivery resumes the
            // monotonic projection, including a crash after applying but before marking.
            if (await _receiptStore.IsProjectedAsync(verification.WebhookId, ct).ConfigureAwait(false))
            {
                _logger.LogDebug(
                    "Deduplicated repeat Agent 37 webhook delivery {WebhookId} for event {EventType}.",
                    verification.WebhookId,
                    evt.Type);

                return new Agent37WebhookHandleResult(
                    Status: Agent37WebhookProcessingStatus.Deduplicated,
                    Accepted: true,
                    StateUpdated: false,
                    Deduplicated: true,
                    MemoryNotRestored: evt.Data.IsMemoryNotRestored,
                    WebhookId: verification.WebhookId,
                    ExternalId: new SandboxExternalId(evt.Data.Id),
                    Receipt: existingReceipt,
                    DiagnosticMessage: $"Duplicate Agent 37 webhook delivery '{verification.WebhookId}' ignored idempotently.");
            }
            receipt = existingReceipt;
        }

        if (!string.Equals(evt.Type, InstanceStatusUpdatedEventType, StringComparison.Ordinal))
        {
            await _receiptStore.MarkProjectedAsync(verification.WebhookId, ct).ConfigureAwait(false);
            return new Agent37WebhookHandleResult(
                Status: Agent37WebhookProcessingStatus.IgnoredUnsupportedEvent,
                Accepted: true,
                StateUpdated: false,
                Deduplicated: false,
                MemoryNotRestored: false,
                WebhookId: verification.WebhookId,
                ExternalId: new SandboxExternalId(evt.Data.Id),
                Receipt: receipt,
                DiagnosticMessage: $"Recorded receipt for non-status Agent 37 event '{evt.Type}'.");
        }

        var externalId = new SandboxExternalId(evt.Data.Id);
        SandboxState parsedState = Agent37SandboxProvider.ParseSandboxState(evt.Data.Status);
        bool memoryNotRestored = evt.Data.IsMemoryNotRestored;

        // Pure local state projection — NEVER invokes StartAsync or dials guest URLs (no accidental wake).
        bool applied = await _stateTracker.TryApplyWebhookStatusAsync(
            externalId,
            parsedState,
            evt.Timestamp,
            memoryNotRestored,
            evt.Data.StatusReason?.Code,
            evt.Data.StatusReason?.Message,
            nowUtc,
            ct).ConfigureAwait(false);

        await _receiptStore.MarkProjectedAsync(verification.WebhookId, ct).ConfigureAwait(false);
        if (!applied)
        {
            _logger.LogDebug(
                "Ignored out-of-order Agent 37 webhook {WebhookId} for sandbox {ExternalId} (timestamp {Timestamp:O}).",
                verification.WebhookId,
                externalId.Value,
                evt.Timestamp);

            return new Agent37WebhookHandleResult(
                Status: Agent37WebhookProcessingStatus.IgnoredStale,
                Accepted: true,
                StateUpdated: false,
                Deduplicated: false,
                MemoryNotRestored: memoryNotRestored,
                WebhookId: verification.WebhookId,
                ExternalId: externalId,
                AppliedState: null,
                Receipt: receipt,
                DiagnosticMessage: $"Recorded receipt for '{verification.WebhookId}', but skipped out-of-order status timestamp {evt.Timestamp:O}.");
        }

        _logger.LogInformation(
            "Applied Agent 37 webhook {WebhookId} for sandbox {ExternalId}: state={State}, memoryNotRestored={MemoryNotRestored}.",
            verification.WebhookId,
            externalId.Value,
            parsedState,
            memoryNotRestored);

        return new Agent37WebhookHandleResult(
            Status: Agent37WebhookProcessingStatus.Processed,
            Accepted: true,
            StateUpdated: true,
            Deduplicated: false,
            MemoryNotRestored: memoryNotRestored,
            WebhookId: verification.WebhookId,
            ExternalId: externalId,
            AppliedState: parsedState,
            Receipt: receipt);
    }

    private static string? GetHeaderCaseInsensitive(IReadOnlyDictionary<string, string> headers, string headerName)
    {
        if (headers.TryGetValue(headerName, out string? direct))
            return direct;

        foreach ((string key, string value) in headers)
        {
            if (string.Equals(key, headerName, StringComparison.OrdinalIgnoreCase))
                return value;
        }

        return null;
    }
}
