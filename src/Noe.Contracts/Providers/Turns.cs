using System.Text.Json.Serialization;
using Noe.Primitives;

namespace Noe.Contracts.Providers;

public enum AttachmentKind { Image, File, Text }

/// <summary>A content-addressed attachment. Bytes live in the attachment CAS, never inline.</summary>
public sealed record TurnAttachment(AttachmentKind Kind, string Name, string MediaType, Sha256Digest ContentDigest, long SizeBytes)
{
    /// <summary>Handoff budget estimate per attachment (§14.4): images 8 192 bytes, other attachments 4 096 bytes.</summary>
    [JsonIgnore]
    public int HandoffEstimateBytes => Kind == AttachmentKind.Image ? 8_192 : 4_096;
}

/// <summary>Per-turn budget and token limits. Null means "no explicit cap at this level".</summary>
public sealed record TurnBudget(long? MaxInputTokens, long? MaxOutputTokens, decimal? MaxCostUsd, TimeSpan? Deadline)
{
    public static TurnBudget Unbounded { get; } = new(null, null, null, null);
}

/// <summary>One turn submitted to a native session.</summary>
public sealed record TurnRequest(
    RunId RunId,
    CommandId ClientCommandId,
    string Prompt,
    IReadOnlyList<TurnAttachment> Attachments,
    DeliveryMode Delivery,
    ModelProfileRef Profile,
    TurnBudget Budget,
    bool Foreground);

/// <summary>Mid-turn guidance. <see cref="DeliveryMode.Queue"/> is the pre-steering fallback (e.g. Antigravity pre-1.5).</summary>
public sealed record SteerRequest(
    CommandId ClientCommandId,
    string Message,
    DeliveryMode Delivery,
    IReadOnlyList<TurnAttachment> Attachments);

/// <summary>Token and cost accounting for a turn, an attempt or a run.</summary>
public readonly record struct TokenUsage(long Input, long Output, long CacheRead, long CacheWrite, long Reasoning, decimal CostUsd)
{
    public static TokenUsage Zero => default;

    [JsonIgnore]
    public long Total => checked(Input + Output + CacheRead + CacheWrite + Reasoning);

    public static TokenUsage operator +(TokenUsage left, TokenUsage right) => new(
        checked(left.Input + right.Input),
        checked(left.Output + right.Output),
        checked(left.CacheRead + right.CacheRead),
        checked(left.CacheWrite + right.CacheWrite),
        checked(left.Reasoning + right.Reasoning),
        left.CostUsd + right.CostUsd);
}
