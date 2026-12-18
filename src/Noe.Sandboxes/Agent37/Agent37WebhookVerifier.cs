using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace Noe.Sandboxes.Agent37;

/// <summary>
/// Categorizes why an Agent 37 Standard Webhooks delivery failed verification (F03 §4.7).
/// </summary>
public enum Agent37WebhookVerificationFailure
{
    None = 0,
    MissingHeaders,
    InvalidSecret,
    InvalidTimestamp,
    TimestampOutsideWindow,
    InvalidSignature,
    InvalidPayload
}

/// <summary>
/// Result of verifying a Standard Webhooks delivery from Agent 37.
/// </summary>
public sealed record Agent37WebhookVerificationResult(
    bool IsValid,
    Agent37WebhookVerificationFailure FailureReason,
    string? ErrorMessage,
    string? WebhookId = null,
    DateTimeOffset? TimestampUtc = null,
    Agent37WebhookEvent? Event = null);

/// <summary>
/// Verifies Agent 37 Standard Webhooks HMAC-SHA256 signatures over exact raw UTF-8 request bytes (F03 §4.7).
/// Signed string format: <c>{webhook-id}.{webhook-timestamp}.{rawBody}</c> with secret <c>whsec_&lt;base64&gt;</c>.
/// </summary>
public sealed class Agent37WebhookVerifier
{
    public const string WebhookIdHeader = "webhook-id";
    public const string WebhookTimestampHeader = "webhook-timestamp";
    public const string WebhookSignatureHeader = "webhook-signature";
    public const string SecretPrefix = "whsec_";

    private static readonly UTF8Encoding Utf8NoBom = new(encoderShouldEmitUTF8Identifier: false, throwOnInvalidBytes: true);

    private readonly TimeProvider _timeProvider;
    private readonly TimeSpan _replayWindow;

    public Agent37WebhookVerifier(TimeProvider? timeProvider = null, TimeSpan? replayWindow = null)
    {
        _timeProvider = timeProvider ?? TimeProvider.System;
        _replayWindow = replayWindow ?? TimeSpan.FromSeconds(300);

        if (_replayWindow <= TimeSpan.Zero)
            throw new ArgumentOutOfRangeException(nameof(replayWindow), "Webhook replay window must be positive.");
    }

    /// <summary>
    /// Verifies the Standard Webhooks headers and HMAC-SHA256 signature against exact raw UTF-8 body bytes.
    /// </summary>
    public Agent37WebhookVerificationResult Verify(
        string? webhookId,
        string? webhookTimestamp,
        string? webhookSignature,
        string rawBody,
        string signingSecret)
    {
        ArgumentNullException.ThrowIfNull(rawBody);
        return Verify(webhookId, webhookTimestamp, webhookSignature, Utf8NoBom.GetBytes(rawBody), signingSecret);
    }

    /// <summary>
    /// Verifies the Standard Webhooks headers and HMAC-SHA256 signature against exact raw request bytes.
    /// </summary>
    public Agent37WebhookVerificationResult Verify(
        string? webhookId,
        string? webhookTimestamp,
        string? webhookSignature,
        ReadOnlySpan<byte> rawBodyBytes,
        string signingSecret)
    {
        if (string.IsNullOrWhiteSpace(webhookId) ||
            string.IsNullOrWhiteSpace(webhookTimestamp) ||
            string.IsNullOrWhiteSpace(webhookSignature))
        {
            return new Agent37WebhookVerificationResult(
                IsValid: false,
                FailureReason: Agent37WebhookVerificationFailure.MissingHeaders,
                ErrorMessage: "Missing one or more required Standard Webhooks headers (webhook-id, webhook-timestamp, webhook-signature).");
        }

        if (!TryDecodeSigningSecret(signingSecret, out byte[]? keyBytes))
        {
            return new Agent37WebhookVerificationResult(
                IsValid: false,
                FailureReason: Agent37WebhookVerificationFailure.InvalidSecret,
                ErrorMessage: "Invalid Agent 37 webhook signing secret; expected whsec_<base64>.",
                WebhookId: webhookId);
        }

        if (!long.TryParse(webhookTimestamp.Trim(), NumberStyles.None, CultureInfo.InvariantCulture, out long unixSeconds))
        {
            return new Agent37WebhookVerificationResult(
                IsValid: false,
                FailureReason: Agent37WebhookVerificationFailure.InvalidTimestamp,
                ErrorMessage: "Invalid webhook-timestamp header; expected Unix epoch seconds.",
                WebhookId: webhookId);
        }

        DateTimeOffset timestampUtc;
        try
        {
            timestampUtc = DateTimeOffset.FromUnixTimeSeconds(unixSeconds);
        }
        catch (ArgumentOutOfRangeException)
        {
            return new Agent37WebhookVerificationResult(
                IsValid: false,
                FailureReason: Agent37WebhookVerificationFailure.InvalidTimestamp,
                ErrorMessage: "webhook-timestamp value is out of range.",
                WebhookId: webhookId);
        }

        DateTimeOffset nowUtc = _timeProvider.GetUtcNow();
        TimeSpan skew = (nowUtc - timestampUtc).Duration();
        if (skew > _replayWindow)
        {
            return new Agent37WebhookVerificationResult(
                IsValid: false,
                FailureReason: Agent37WebhookVerificationFailure.TimestampOutsideWindow,
                ErrorMessage: $"Webhook timestamp skew ({skew.TotalSeconds:F0}s) exceeds the allowed {_replayWindow.TotalSeconds:F0}s replay window.",
                WebhookId: webhookId,
                TimestampUtc: timestampUtc);
        }

        byte[] expectedMac = ComputeSignatureBytes(keyBytes!, webhookId.Trim(), webhookTimestamp.Trim(), rawBodyBytes);
        bool matched = MatchesAnyV1Signature(webhookSignature, expectedMac);

        if (!matched)
        {
            return new Agent37WebhookVerificationResult(
                IsValid: false,
                FailureReason: Agent37WebhookVerificationFailure.InvalidSignature,
                ErrorMessage: "Webhook signature verification failed.",
                WebhookId: webhookId,
                TimestampUtc: timestampUtc);
        }

        return new Agent37WebhookVerificationResult(
            IsValid: true,
            FailureReason: Agent37WebhookVerificationFailure.None,
            ErrorMessage: null,
            WebhookId: webhookId.Trim(),
            TimestampUtc: timestampUtc);
    }

    /// <summary>
    /// Verifies headers and signature, then deserializes the <see cref="Agent37WebhookEvent"/> and validates its instance ID.
    /// </summary>
    public Agent37WebhookVerificationResult VerifyAndParse(
        string? webhookId,
        string? webhookTimestamp,
        string? webhookSignature,
        string rawBody,
        string signingSecret)
    {
        ArgumentNullException.ThrowIfNull(rawBody);
        return VerifyAndParse(webhookId, webhookTimestamp, webhookSignature, Utf8NoBom.GetBytes(rawBody), signingSecret);
    }

    /// <summary>
    /// Verifies headers and signature over exact raw bytes, then deserializes the <see cref="Agent37WebhookEvent"/>.
    /// </summary>
    public Agent37WebhookVerificationResult VerifyAndParse(
        string? webhookId,
        string? webhookTimestamp,
        string? webhookSignature,
        ReadOnlySpan<byte> rawBodyBytes,
        string signingSecret)
    {
        Agent37WebhookVerificationResult result = Verify(webhookId, webhookTimestamp, webhookSignature, rawBodyBytes, signingSecret);
        if (!result.IsValid)
            return result;

        try
        {
            Agent37WebhookEvent? evt = JsonSerializer.Deserialize<Agent37WebhookEvent>(rawBodyBytes, Agent37Json.Options);
            if (evt is null || evt.Data is null || !Agent37IdValidator.IsValidInstanceId(evt.Data.Id))
            {
                return result with
                {
                    IsValid = false,
                    FailureReason = Agent37WebhookVerificationFailure.InvalidPayload,
                    ErrorMessage = "Webhook payload is missing required fields or contains an invalid Agent 37 instance ID."
                };
            }

            return result with { Event = evt };
        }
        catch (JsonException ex)
        {
            return result with
            {
                IsValid = false,
                FailureReason = Agent37WebhookVerificationFailure.InvalidPayload,
                ErrorMessage = $"Failed to deserialize webhook payload: {ex.Message}"
            };
        }
    }

    /// <summary>
    /// Computes the Standard Webhooks <c>v1,&lt;base64&gt;</c> header value for a message (useful for tests &amp; tooling).
    /// </summary>
    public static string ComputeV1SignatureHeader(
        string webhookId,
        string webhookTimestamp,
        ReadOnlySpan<byte> rawBodyBytes,
        string signingSecret)
    {
        if (!TryDecodeSigningSecret(signingSecret, out byte[]? keyBytes))
            throw new ArgumentException("Invalid webhook signing secret; expected whsec_<base64>.", nameof(signingSecret));

        byte[] mac = ComputeSignatureBytes(keyBytes!, webhookId, webhookTimestamp, rawBodyBytes);
        return "v1," + Convert.ToBase64String(mac);
    }

    private static bool TryDecodeSigningSecret(string? signingSecret, out byte[]? keyBytes)
    {
        keyBytes = null;
        if (string.IsNullOrWhiteSpace(signingSecret) ||
            !signingSecret.StartsWith(SecretPrefix, StringComparison.Ordinal))
        {
            return false;
        }

        string base64 = signingSecret[SecretPrefix.Length..];
        if (string.IsNullOrWhiteSpace(base64))
            return false;

        try
        {
            byte[] decoded = Convert.FromBase64String(base64);
            if (decoded.Length == 0)
                return false;

            keyBytes = decoded;
            return true;
        }
        catch (FormatException)
        {
            return false;
        }
    }

    private static byte[] ComputeSignatureBytes(
        byte[] keyBytes,
        string webhookId,
        string webhookTimestamp,
        ReadOnlySpan<byte> rawBodyBytes)
    {
        byte[] prefixBytes = Utf8NoBom.GetBytes($"{webhookId}.{webhookTimestamp}.");
        byte[] payload = new byte[prefixBytes.Length + rawBodyBytes.Length];
        Buffer.BlockCopy(prefixBytes, 0, payload, 0, prefixBytes.Length);
        rawBodyBytes.CopyTo(payload.AsSpan(prefixBytes.Length));

        return HMACSHA256.HashData(keyBytes, payload);
    }

    private static bool MatchesAnyV1Signature(string signatureHeader, byte[] expectedMac)
    {
        string[] entries = signatureHeader.Split(' ', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
        foreach (string entry in entries)
        {
            if (!entry.StartsWith("v1,", StringComparison.Ordinal))
                continue;

            string candidateBase64 = entry[3..];
            if (string.IsNullOrEmpty(candidateBase64))
                continue;

            try
            {
                byte[] candidateBytes = Convert.FromBase64String(candidateBase64);
                if (candidateBytes.Length == expectedMac.Length &&
                    CryptographicOperations.FixedTimeEquals(candidateBytes, expectedMac))
                {
                    return true;
                }
            }
            catch (FormatException)
            {
                // Ignore malformed candidate and check remaining rotated signatures.
            }
        }

        return false;
    }
}
