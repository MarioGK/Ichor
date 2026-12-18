using System.Text.RegularExpressions;
using Noe.Contracts.Events;

namespace Noe.Events.Bus;

/// <summary>
/// Thrown when a caller attempts to register or publish a recurring user-authored cron or schedule event (§16, Astra L01).
/// Only reactive events and finite one-shot <see cref="WaitForSpec"/> deadlines are permitted in Noe.
/// </summary>
public sealed class RecurringScheduleForbiddenException : InvalidOperationException
{
    public RecurringScheduleForbiddenException(string message) : base(message)
    {
    }
}

/// <summary>
/// Thrown when an untrusted handler or user attempts to emit a reserved non-<c>custom.*</c> event type (§16.7).
/// </summary>
public sealed class EventEmitterScopeException : InvalidOperationException
{
    public EventEmitterScopeException(string message) : base(message)
    {
    }
}

/// <summary>
/// Enforces Noe's zero-user-cron invariant (§16, Astra L01), emitter scope guard (<c>custom.*</c> for untrusted callers),
/// and safe event-type pattern matching.
/// </summary>
public static partial class EventTypeGuards
{
    private static readonly string[] ForbiddenRecurringPrefixes =
    [
        "cron.",
        "schedule.",
        "scheduled.",
        "routine.",
        "recurring.",
        "timer.",
    ];

    private static readonly string[] ForbiddenRecurringExactNames =
    [
        "cron",
        "schedule",
        "scheduled",
        "routine",
        "recurring",
        "timer",
    ];

    private static readonly string[] UntrustedSourcePrefixes =
    [
        "handler",
        "user",
        "script",
        "bot-handler",
    ];

    /// <summary>
    /// Rejects any event type or pattern that attempts to express a recurring cron/schedule trigger.
    /// </summary>
    public static void ValidateEventTypeNotCron(string eventType, string parameterName = "eventType")
    {
        if (string.IsNullOrWhiteSpace(eventType))
        {
            throw new ArgumentException("Event type cannot be null or whitespace.", parameterName);
        }

        var trimmed = eventType.Trim();

        foreach (var exact in ForbiddenRecurringExactNames)
        {
            if (string.Equals(trimmed, exact, StringComparison.OrdinalIgnoreCase))
            {
                throw new RecurringScheduleForbiddenException(
                    $"Event type '{eventType}' violates Noe's zero-user-cron invariant (§16). " +
                    "Recurring schedules and cron triggers are forbidden; use reactive events or one-shot WaitForSpec.");
            }
        }

        foreach (var prefix in ForbiddenRecurringPrefixes)
        {
            if (trimmed.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
            {
                throw new RecurringScheduleForbiddenException(
                    $"Event type '{eventType}' violates Noe's zero-user-cron invariant (§16). " +
                    $"Prefix '{prefix}' is forbidden; only reactive events and one-shot WaitForSpec are permitted.");
            }
        }

        if (LooksLikeCronExpression(trimmed))
        {
            throw new RecurringScheduleForbiddenException(
                $"Event type '{eventType}' contains recurring cron/schedule syntax, which is forbidden by Noe's zero-user-cron invariant (§16).");
        }
    }

    /// <summary>
    /// Rejects any subscription attempting to register a recurring cron expression or <c>cron.*</c>/<c>schedule.*</c> event type.
    /// </summary>
    public static void ValidateSubscriptionNotCron(EventSubscription subscription)
    {
        ArgumentNullException.ThrowIfNull(subscription);

        if (!string.IsNullOrWhiteSpace(subscription.CronExpression))
        {
            throw new RecurringScheduleForbiddenException(
                $"Subscription '{subscription.SubscriptionId}' specified cron expression '{subscription.CronExpression}'. " +
                "Recurring user-authored schedules are forbidden in Noe (§16, Astra L01).");
        }

        if (subscription.EventTypes is null || subscription.EventTypes.Count == 0)
        {
            throw new ArgumentException(
                $"Subscription '{subscription.SubscriptionId}' must subscribe to at least one event type.",
                nameof(subscription));
        }

        foreach (var eventType in subscription.EventTypes)
        {
            ValidateEventTypeNotCron(eventType, nameof(subscription));
        }

        if (!string.IsNullOrWhiteSpace(subscription.EventFamily))
        {
            ValidateEventTypeNotCron(subscription.EventFamily, nameof(subscription));
        }

        if (subscription.CoalesceRule is not null)
        {
            ValidateEventTypeNotCron(subscription.CoalesceRule.EventFamily, nameof(subscription));
        }
    }

    /// <summary>
    /// Validates a one-shot <see cref="WaitForSpec"/> against the zero-user-cron invariant and finite timeout requirement.
    /// </summary>
    public static void ValidateWaitForNotCron(WaitForSpec spec)
    {
        ArgumentNullException.ThrowIfNull(spec);
        ArgumentException.ThrowIfNullOrWhiteSpace(spec.WaitKey);

        ValidateEventTypeNotCron(spec.EventType, nameof(spec));

        if (LooksLikeCronExpression(spec.WaitKey))
        {
            throw new RecurringScheduleForbiddenException(
                $"Wait key '{spec.WaitKey}' contains cron syntax, which is forbidden in Noe (§16).");
        }

        if (spec.Timeout <= TimeSpan.Zero && spec.ExpiresAt == default)
        {
            throw new ArgumentOutOfRangeException(
                nameof(spec),
                spec.Timeout,
                "One-shot WaitForSpec must specify a positive Timeout or an explicit ExpiresAt deadline.");
        }
    }

    /// <summary>
    /// Enforces that untrusted handler/user emitters may only publish <c>custom.*</c> event types (§16.7).
    /// Only <see cref="EventEmitterKind.TrustedRuntime"/> may emit system namespaces such as <c>pr.*</c>,
    /// <c>check.*</c>, <c>checks.*</c>, <c>proof_of_work.*</c>, or <c>sandbox.*</c>.
    /// </summary>
    public static void ValidateEmitterScope(string eventType, EventEmitterKind emitter)
    {
        ValidateEventTypeNotCron(eventType);

        if (emitter == EventEmitterKind.TrustedRuntime)
        {
            return;
        }

        var trimmed = eventType.Trim();
        if (!trimmed.StartsWith("custom.", StringComparison.Ordinal)
            || trimmed.Length <= "custom.".Length
            || !ValidCustomEventTypeRegex().IsMatch(trimmed))
        {
            throw new EventEmitterScopeException(
                $"Untrusted {emitter} emitter is not allowed to publish event type '{eventType}'. " +
                "Handler- and user-emitted events must use the 'custom.<name>' namespace (§16.7).");
        }

        var suffix = trimmed["custom.".Length..];
        if (suffix.StartsWith("cron.", StringComparison.OrdinalIgnoreCase)
            || suffix.StartsWith("schedule.", StringComparison.OrdinalIgnoreCase)
            || string.Equals(suffix, "cron", StringComparison.OrdinalIgnoreCase)
            || string.Equals(suffix, "schedule", StringComparison.OrdinalIgnoreCase))
        {
            throw new RecurringScheduleForbiddenException(
                $"Event type '{eventType}' violates Noe's zero-user-cron invariant (§16).");
        }
    }

    /// <summary>
    /// Infers the emitter trust level from <see cref="NoeEventEnvelope.Source"/> when callers use the
    /// <see cref="Noe.Abstractions.Events.IEventBus"/> interface directly.
    /// </summary>
    public static EventEmitterKind InferEmitterKind(string? source)
    {
        if (string.IsNullOrWhiteSpace(source))
        {
            return EventEmitterKind.TrustedRuntime;
        }

        var trimmed = source.Trim();
        foreach (var prefix in UntrustedSourcePrefixes)
        {
            if (string.Equals(trimmed, prefix, StringComparison.OrdinalIgnoreCase)
                || (trimmed.StartsWith(prefix, StringComparison.OrdinalIgnoreCase)
                    && trimmed.Length > prefix.Length
                    && trimmed[prefix.Length] is ':' or '/' or '.' or '-'))
            {
                return string.Equals(prefix, "user", StringComparison.OrdinalIgnoreCase)
                    ? EventEmitterKind.User
                    : EventEmitterKind.Handler;
            }
        }

        return EventEmitterKind.TrustedRuntime;
    }

    /// <summary>
    /// Matches an event type against an exact subscription pattern or trailing wildcard (<c>prefix.*</c> or <c>*</c>).
    /// </summary>
    public static bool MatchesEventTypePattern(string pattern, string eventType)
    {
        if (string.IsNullOrWhiteSpace(pattern) || string.IsNullOrWhiteSpace(eventType))
        {
            return false;
        }

        if (pattern == "*")
        {
            return true;
        }

        if (pattern.EndsWith(".*", StringComparison.Ordinal))
        {
            var prefix = pattern[..^1]; // keep trailing dot so "pr.*" matches "pr.created" but not "product.created"
            return eventType.StartsWith(prefix, StringComparison.Ordinal)
                   && eventType.Length > prefix.Length;
        }

        if (pattern.EndsWith('*'))
        {
            var prefix = pattern[..^1];
            return eventType.StartsWith(prefix, StringComparison.Ordinal);
        }

        return string.Equals(pattern, eventType, StringComparison.Ordinal);
    }

    /// <summary>
    /// Derives a default coalescing event family from an event type (e.g., <c>pr.edited</c> -> <c>pr</c>).
    /// </summary>
    public static string InferEventFamily(string eventType)
    {
        var dot = eventType.IndexOf('.', StringComparison.Ordinal);
        return dot > 0 ? eventType[..dot] : eventType;
    }

    internal static bool LooksLikeCronExpression(string value)
    {
        if (string.IsNullOrWhiteSpace(value))
        {
            return false;
        }

        var trimmed = value.Trim();
        return CronDescriptorRegex().IsMatch(trimmed) || FiveOrSixFieldCronRegex().IsMatch(trimmed);
    }

    [GeneratedRegex(@"^@(yearly|annually|monthly|weekly|daily|midnight|hourly|reboot|every\b)", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex CronDescriptorRegex();

    [GeneratedRegex(@"(^|\s)([*\d?,\-/LW#]+\s+){4,5}[*\d?,\-/LW#]+($|\s)", RegexOptions.CultureInvariant)]
    private static partial Regex FiveOrSixFieldCronRegex();

    [GeneratedRegex(@"^custom\.[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*$", RegexOptions.CultureInvariant)]
    private static partial Regex ValidCustomEventTypeRegex();
}
