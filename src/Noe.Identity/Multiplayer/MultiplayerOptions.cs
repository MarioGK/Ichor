using Noe.Primitives;

namespace Noe.Identity.Multiplayer;

/// <summary>
/// Configuration options for multiplayer authorization, claims, escalation, and Drive learning gates (plan §8, §24.1).
/// </summary>
public sealed class MultiplayerOptions
{
    public const string DefaultPushEscalationQueueName = "push-escalations";
    public const string DefaultBotTurnQueueName = "bot-turns";
    public const string DefaultSecretReferencePrefix = "secret_ref:";

    /// <summary>Default inactivity TTL before a claimed <c>Needs you</c> request can be reclaimed (plan §8.5).</summary>
    public TimeSpan DefaultClaimTtl { get; set; } = TimeSpan.FromMinutes(10);

    /// <summary>Default delay before escalating an unclaimed <c>Needs you</c> request via Web Push (plan §24.1).</summary>
    public TimeSpan PushEscalationDelay { get; set; } = TimeSpan.FromSeconds(180);

    /// <summary>Queue holding delayed push escalation items keyed by <c>push-escalate:{requestId}</c>.</summary>
    public QueueName PushEscalationQueueName { get; set; } = new(DefaultPushEscalationQueueName);

    /// <summary>Queue holding bot turn dispatches. <c>aside</c> messages never enqueue to this queue.</summary>
    public QueueName BotTurnQueueName { get; set; } = new(DefaultBotTurnQueueName);

    /// <summary>Default Drive learning approval requirement when a workspace has more than one member (plan §24.1).</summary>
    public bool DriveLearningRequiresOwnerApproval { get; set; } = true;

    /// <summary>Whether workspace viewers may post <c>aside</c> messages. Defaults to read-only (<c>false</c>).</summary>
    public bool AllowViewerAsidePosts { get; set; }

    /// <summary>Default authority term when no explicit <see cref="IAuthorityTermProvider"/> is registered.</summary>
    public AuthorityTerm DefaultAuthorityTerm { get; set; } = AuthorityTerm.New();

    /// <summary>Required prefix for opaque secret binding identifiers in secret-kind responses.</summary>
    public string SecretReferencePrefix { get; set; } = DefaultSecretReferencePrefix;

    public void Validate()
    {
        if (DefaultClaimTtl <= TimeSpan.Zero)
        {
            throw new ArgumentOutOfRangeException(nameof(DefaultClaimTtl), "DefaultClaimTtl must be positive.");
        }

        if (PushEscalationDelay < TimeSpan.Zero)
        {
            throw new ArgumentOutOfRangeException(nameof(PushEscalationDelay), "PushEscalationDelay cannot be negative.");
        }

        if (string.IsNullOrEmpty(PushEscalationQueueName.Value))
        {
            throw new ArgumentException("PushEscalationQueueName must be non-empty.", nameof(PushEscalationQueueName));
        }

        if (string.IsNullOrEmpty(BotTurnQueueName.Value))
        {
            throw new ArgumentException("BotTurnQueueName must be non-empty.", nameof(BotTurnQueueName));
        }

        if (string.IsNullOrWhiteSpace(SecretReferencePrefix))
        {
            throw new ArgumentException("SecretReferencePrefix must be non-empty.", nameof(SecretReferencePrefix));
        }
    }
}
