using System.Text.Json.Serialization;
using Noe.Primitives;

namespace Noe.Web.Streaming;

/// <summary>Canonical topic keys for workspace, project, thread and user stream routing.</summary>
public static class NoeTopics
{
    public static TopicKey Workspace(WorkspaceId id) => new($"ws:{id.Value}");
    public static TopicKey Project(ProjectId id) => new($"project:{id.Value}");
    public static TopicKey Thread(ThreadId id) => new($"thread:{id.Value}");
    public const string UserPrefix = "user:";
    public static TopicKey User(UserId id) => new(UserPrefix + id.Value);
}

/// <summary>
/// <c>stream_events.kind</c> values the web streaming engine publishes (plan §18.6). Producers append entries with these
/// kinds and the camelCase JSON payload records below for realtime fan-out over SignalR and Blazor circuits.
/// </summary>
public static class NoeStreamKinds
{
    /// <summary>Coalesced tail text of a focused thread (<see cref="TokenDeltaPayload"/>): <c>append</c> to the block.</summary>
    public const string TokenDelta = "token.delta";

    /// <summary>A completed Markdown block (<see cref="BlockFinalPayload"/>): rendered once, then immutable in the DOM.</summary>
    public const string BlockFinal = "block.final";

    /// <summary>A new chat message (<see cref="MessageCreatedPayload"/>), inserted before the thread's live tail.</summary>
    public const string MessageCreated = "message.created";

    public const string TurnCompleted = "turn.completed";
    public const string TurnFailed = "turn.failed";

    /// <summary>Coalesced background-subagent counters (<see cref="SwarmStatusPayload"/>) → <c>$_swarm</c> signals.</summary>
    public const string SwarmStatus = "swarm.status";

    /// <summary>Generic status: a <see cref="SwarmStatusPayload"/> and/or a thread status (<c>$_status</c>).</summary>
    public const string Status = "status";

    public const string NeedsYou = "needs_you";
    public const string PowVerified = "pow.verified";
    public const string CardUpsert = "card.upsert";
    public const string Presence = "presence";
    public const string Typing = "typing";
}

/// <param name="BlockId">Either a full DOM id (<c>blk-…</c>) or a per-thread block number; <see langword="null"/> targets
/// the thread's shared tail <c>#blk-{thread}-tail</c>.</param>
public sealed record TokenDeltaPayload(string ThreadId, string? BlockId, string Text, int Count = 1);

public sealed record BlockFinalPayload(string ThreadId, string BlockId, string Markdown);

public sealed record MessageCreatedPayload(
    string ThreadId,
    string BlockId,
    long Seq,
    string AuthorRole,
    string AuthorLabel,
    string? Markdown,
    DateTimeOffset CreatedAt,
    string? ProjectSlug = null,
    bool IsAside = false,
    bool IsStreaming = false,
    string? RunAs = null,
    string? AccentHex = null,
    string? DeliveryState = null,
    string? ClientCommandId = null);

public sealed record TurnPayload(string ThreadId, string? BlockId = null, string? Error = null);

/// <summary>One compact swarm badge: <c>{"done":14,"running":6,"failed":0,"tok":183402,"usd":0.041}</c>.</summary>
public sealed record SwarmBadge(int Done, int Running, int Failed, long Tok, decimal Usd);

/// <param name="Swarm">Badges keyed by parent thread id (the <c>$_swarm</c> keys the cards bind to).</param>
/// <param name="ThreadId">Optional single-thread status (<see cref="Status"/>), emitted as <c>$_status</c>.</param>
public sealed record SwarmStatusPayload(
    IReadOnlyDictionary<string, SwarmBadge>? Swarm = null,
    string? ThreadId = null,
    string? Status = null);

public sealed record NeedsYouPayload(
    string RequestId,
    string State,
    int OpenCount,
    string? ProjectSlug = null,
    string? ThreadId = null);

public sealed record PowVerifiedPayload(string ThreadId, string? ProjectSlug = null, string? PowId = null, string? State = null);

public sealed record CardUpsertPayload(string ThreadId, string Card, string? ProjectSlug = null, string? CardId = null);

public sealed record PresencePayload(
    string? ThreadId = null,
    string? ProjectSlug = null,
    IReadOnlyList<string>? Online = null,
    IReadOnlyList<string>? Typing = null);

public sealed record TypingPayload(string ThreadId, string UserId, string DisplayName, bool Typing, bool Aside = false);

[JsonSourceGenerationOptions(
    PropertyNamingPolicy = JsonKnownNamingPolicy.CamelCase,
    PropertyNameCaseInsensitive = true,
    NumberHandling = JsonNumberHandling.AllowReadingFromString,
    DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull)]
[JsonSerializable(typeof(TokenDeltaPayload))]
[JsonSerializable(typeof(BlockFinalPayload))]
[JsonSerializable(typeof(MessageCreatedPayload))]
[JsonSerializable(typeof(TurnPayload))]
[JsonSerializable(typeof(SwarmStatusPayload))]
[JsonSerializable(typeof(NeedsYouPayload))]
[JsonSerializable(typeof(PowVerifiedPayload))]
[JsonSerializable(typeof(CardUpsertPayload))]
[JsonSerializable(typeof(PresencePayload))]
[JsonSerializable(typeof(TypingPayload))]
public sealed partial class NoeStreamingJsonContext : JsonSerializerContext;
