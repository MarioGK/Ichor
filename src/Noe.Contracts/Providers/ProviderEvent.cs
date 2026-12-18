using System.Text.Json.Serialization;
using Noe.Primitives;

namespace Noe.Contracts.Providers;

public enum ToolCallOutcome { Succeeded, Failed, Cancelled, Denied }
public enum TurnStopReason { EndTurn, MaxTokens, Interrupted, Steered, BudgetExhausted, ToolLimit }
public enum ProviderFailureKind { Transport, StreamStalled, RateLimited, Overloaded, Authentication, ContextOverflow, Protocol, Cancelled, Unknown }

/// <summary>
/// Normalized event produced by an adapter. Every event carries <c>(ThreadId, OwnerEpoch)</c> so the kernel can fence
/// events from a superseded owner (§12.1). Serialized with an <c>event</c> discriminator.
/// </summary>
[JsonPolymorphic(TypeDiscriminatorPropertyName = "event")]
[JsonDerivedType(typeof(ProviderEvent.TextDelta), "textDelta")]
[JsonDerivedType(typeof(ProviderEvent.ReasoningDelta), "reasoningDelta")]
[JsonDerivedType(typeof(ProviderEvent.ToolCallStarted), "toolCallStarted")]
[JsonDerivedType(typeof(ProviderEvent.ToolCallCompleted), "toolCallCompleted")]
[JsonDerivedType(typeof(ProviderEvent.UsageUpdated), "usageUpdated")]
[JsonDerivedType(typeof(ProviderEvent.CompactionTriggered), "compactionTriggered")]
[JsonDerivedType(typeof(ProviderEvent.TurnCompleted), "turnCompleted")]
[JsonDerivedType(typeof(ProviderEvent.TurnFailed), "turnFailed")]
[JsonDerivedType(typeof(ProviderEvent.SubagentSpawned), "subagentSpawned")]
[JsonDerivedType(typeof(ProviderEvent.Heartbeat), "heartbeat")]
[JsonDerivedType(typeof(ProviderEvent.RawDiagnostic), "rawDiagnostic")]
public abstract record ProviderEvent
{
    public required ProviderInstanceId InstanceId { get; init; }
    public required ThreadId ThreadId { get; init; }
    public required OwnerEpoch OwnerEpoch { get; init; }
    public required RunId RunId { get; init; }

    /// <summary>Adapter-local monotonic sequence within the run, used for de-duplication after stream recovery.</summary>
    public required long Sequence { get; init; }

    public required DateTimeOffset OccurredAt { get; init; }

    /// <summary>True when this event was produced for the given owner; a mismatched epoch must be dropped.</summary>
    public bool IsOwnedBy(ThreadId threadId, OwnerEpoch ownerEpoch) => ThreadId == threadId && OwnerEpoch == ownerEpoch;

    public sealed record TextDelta(string Text, string? MessageId) : ProviderEvent;

    public sealed record ReasoningDelta(string Text) : ProviderEvent;

    public sealed record ToolCallStarted(string ToolCallId, string ToolName, string? ArgumentsJson, string? ParentToolCallId) : ProviderEvent;

    public sealed record ToolCallCompleted(string ToolCallId, ToolCallOutcome Outcome, string? ResultSummary) : ProviderEvent;

    public sealed record UsageUpdated(TokenUsage Usage, long? UsedContextTokens, long? ContextWindowTokens) : ProviderEvent;

    public sealed record CompactionTriggered(CompactionMode Mode, CompactionTrigger Trigger, long? TokensBefore) : ProviderEvent;

    public sealed record TurnCompleted(TokenUsage Usage, TurnStopReason StopReason) : ProviderEvent;

    public sealed record TurnFailed(ProviderFailureKind Failure, string Message, bool Retryable) : ProviderEvent;

    public sealed record SubagentSpawned(ProviderThreadId ChildSessionId, ThreadId? ChildThreadId, string? Name) : ProviderEvent;

    public sealed record Heartbeat : ProviderEvent;

    /// <summary>Opaque diagnostic payload for replay fixtures; never rendered to users and never used for decisions.</summary>
    public sealed record RawDiagnostic(string Source, string Payload) : ProviderEvent;
}
