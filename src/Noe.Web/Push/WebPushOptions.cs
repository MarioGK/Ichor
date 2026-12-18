using Noe.Primitives;

namespace Noe.Web.Push;

/// <summary>
/// Configuration options for server-side VAPID Web Push delivery and escalation (plan §5.7, §18.9, §24.1).
/// </summary>
public sealed class WebPushOptions
{
    public const string DefaultQueueName = "notifications";
    public const string EscalationKeyPrefix = "push-escalate:";
    public const int DefaultEscalationDelaySeconds = 180;
    public const int DefaultUrgentTtlSeconds = 3600;
    public const int DefaultNormalTtlSeconds = 1800;
    public const int DefaultMaxAttempts = 6;

    /// <summary>VAPID subject contact URI (<c>mailto:...</c> or <c>https://...</c>).</summary>
    public string Subject { get; set; } = "mailto:admin@localhost";

    /// <summary>Optional pre-provisioned base64url uncompressed P-256 VAPID public key (65 bytes).</summary>
    public string? PublicKey { get; set; }

    /// <summary>Optional pre-provisioned base64url P-256 VAPID private key (32 bytes). Never logged.</summary>
    public string? PrivateKey { get; set; }

    /// <summary>Delay before escalating an unanswered <c>Needs you</c> request via Web Push (plan §24.1: 180 s).</summary>
    public int EscalationDelaySeconds { get; set; } = DefaultEscalationDelaySeconds;

    /// <summary>TTL in seconds for urgent escalated notifications.</summary>
    public int UrgentTtlSeconds { get; set; } = DefaultUrgentTtlSeconds;

    /// <summary>TTL in seconds for non-urgent notifications.</summary>
    public int NormalTtlSeconds { get; set; } = DefaultNormalTtlSeconds;

    /// <summary>Durable <c>INoeQueue</c> queue name used for notification escalation (plan §5.7).</summary>
    public QueueName QueueName { get; set; } = new(DefaultQueueName);

    /// <summary>Queue lane used for delayed push escalation items.</summary>
    public QueueLane EscalationLane { get; set; } = QueueLane.Default;

    /// <summary>Maximum queue delivery attempts before dead-lettering.</summary>
    public int MaxAttempts { get; set; } = DefaultMaxAttempts;

    /// <summary>Suppresses immediate push when the target user already has an active visible SSE tab.</summary>
    public bool SuppressImmediatePushWhenActive { get; set; } = true;

    public static string EscalationIdempotencyKey(RequestId requestId) =>
        string.Concat(EscalationKeyPrefix, requestId.Value);

    public static bool IsValidSubject(string? subject)
    {
        if (string.IsNullOrWhiteSpace(subject))
        {
            return false;
        }

        string trimmed = subject.Trim();
        if (trimmed.StartsWith("mailto:", StringComparison.OrdinalIgnoreCase))
        {
            string address = trimmed["mailto:".Length..];
            int atIndex = address.IndexOf('@', StringComparison.Ordinal);
            return atIndex > 0 && atIndex < address.Length - 1 && !address.Any(char.IsWhiteSpace);
        }

        if (Uri.TryCreate(trimmed, UriKind.Absolute, out Uri? uri)
            && string.Equals(uri.Scheme, Uri.UriSchemeHttps, StringComparison.OrdinalIgnoreCase)
            && !string.IsNullOrWhiteSpace(uri.Host))
        {
            return true;
        }

        return false;
    }

    public void Validate()
    {
        if (!IsValidSubject(Subject))
        {
            throw new ArgumentException(
                "WebPushOptions.Subject must be a valid 'mailto:' address or 'https://' URI.",
                nameof(Subject));
        }

        if (EscalationDelaySeconds < 0)
        {
            throw new ArgumentOutOfRangeException(
                nameof(EscalationDelaySeconds),
                "EscalationDelaySeconds cannot be negative.");
        }

        if (UrgentTtlSeconds <= 0)
        {
            throw new ArgumentOutOfRangeException(
                nameof(UrgentTtlSeconds),
                "UrgentTtlSeconds must be positive.");
        }

        if (NormalTtlSeconds <= 0)
        {
            throw new ArgumentOutOfRangeException(
                nameof(NormalTtlSeconds),
                "NormalTtlSeconds must be positive.");
        }

        if (MaxAttempts <= 0)
        {
            throw new ArgumentOutOfRangeException(
                nameof(MaxAttempts),
                "MaxAttempts must be positive.");
        }

        if (string.IsNullOrWhiteSpace(QueueName.Value))
        {
            throw new ArgumentException("QueueName must be non-empty.", nameof(QueueName));
        }

        bool hasPublic = !string.IsNullOrWhiteSpace(PublicKey);
        bool hasPrivate = !string.IsNullOrWhiteSpace(PrivateKey);
        if (hasPublic != hasPrivate)
        {
            throw new ArgumentException(
                "Both PublicKey and PrivateKey must be supplied together, or both left null to auto-generate.");
        }

        if (hasPublic && hasPrivate)
        {
            var pair = new VapidKeyPair(PublicKey!, PrivateKey!);
            if (!VapidKeyGenerator.TryValidate(pair, out string? error))
            {
                throw new ArgumentException($"Invalid configured VAPID key pair: {error}");
            }
        }
    }

    /// <summary>
    /// Redacts private key material from formatted output.
    /// </summary>
    public override string ToString()
    {
        bool hasPublic = !string.IsNullOrWhiteSpace(PublicKey);
        bool hasPrivate = !string.IsNullOrWhiteSpace(PrivateKey);
        return $"WebPushOptions {{ Subject = {Subject}, EscalationDelaySeconds = {EscalationDelaySeconds}, QueueName = {QueueName.Value}, EscalationLane = {EscalationLane}, HasPublicKey = {hasPublic}, HasPrivateKey = {hasPrivate} }}";
    }
}
