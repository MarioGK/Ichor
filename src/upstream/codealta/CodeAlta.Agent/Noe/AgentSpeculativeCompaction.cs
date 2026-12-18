// NOE: speculative background compaction hooks (packet C08a). Not part of upstream CodeAlta; see NOE-CHANGES.md.
using CodeAlta.Agent.Runtime;
using CodeAlta.Agent.Runtime.Compaction;

namespace CodeAlta.Agent;

/// <summary>
/// Optional session capability that lets a host prepare a compaction in the background against a pinned
/// conversation cursor, without touching live state, then adopt it atomically only while that cursor still holds.
/// </summary>
/// <remarks>
/// <para>The cursor fences on two things: the session's compaction generation, which every compaction (local, adopted
/// or provider) advances, and the identity of every message of the pinned prefix. Messages appended after the cursor
/// (tail drift) do not break the fence: they are carried, unchanged, after the kept messages of the adopted checkpoint.
/// Anything else (a compaction, a rewritten or removed message) makes the prepared compaction stale.</para>
/// <para>Adoption while a run is active happens only on the run itself, at the points where the session would compact
/// (see <see cref="IAgentCompactionHook.BeforeCompactAsync"/>); the direct adoption methods refuse with
/// <see cref="AgentCompactionAdoptionStatus.Busy"/> while a run is active.</para>
/// </remarks>
public interface IAgentSpeculativeCompactionProvider
{
    /// <summary>Gets whether this session can compact speculatively: it compacts locally and holds its whole conversation.</summary>
    bool SupportsSpeculativeCompaction { get; }

    /// <summary>Gets the compaction generation: advanced by every compaction the session completes or adopts.</summary>
    long CompactionGeneration { get; }

    /// <summary>Registers a hook told before and after every compaction of the session.</summary>
    /// <param name="hook">The hook.</param>
    /// <returns>A registration whose disposal removes the hook.</returns>
    /// <exception cref="ArgumentNullException"><paramref name="hook"/> is null.</exception>
    IDisposable AddCompactionHook(IAgentCompactionHook hook);

    /// <summary>Captures a consistent, immutable copy of the conversation as it is now, pinned at a cursor.</summary>
    /// <returns>The snapshot. It shares the (immutable) messages of the conversation and copies nothing else.</returns>
    /// <remarks>Safe to call from any thread, while a run is active included.</remarks>
    /// <exception cref="NotSupportedException"><see cref="SupportsSpeculativeCompaction"/> is false.</exception>
    /// <exception cref="ObjectDisposedException">The session is disposed.</exception>
    AgentSpeculativeCompactionSnapshot CaptureCompactionSnapshot();

    /// <summary>Plans and summarizes a compaction of <paramref name="snapshot"/> without changing the session.</summary>
    /// <param name="snapshot">The snapshot to compact, captured from this session.</param>
    /// <param name="options">What the compaction is given besides the conversation; <see langword="null"/> for nothing.</param>
    /// <param name="cancellationToken">A token to cancel the summary requests.</param>
    /// <returns>The prepared compaction; <see langword="null"/> when the snapshot has nothing to compact (no cut).</returns>
    /// <remarks>The summary requests are sent through the session's provider and are not journaled: their usage is on the
    /// returned checkpoint. Safe to call while a run is active.</remarks>
    /// <exception cref="ArgumentException">The snapshot belongs to another session.</exception>
    /// <exception cref="InvalidOperationException">No summary fits the resolved limits.</exception>
    Task<AgentPreparedCompaction?> PrepareCompactionAsync(
        AgentSpeculativeCompactionSnapshot snapshot,
        AgentCompactionOptions? options = null,
        CancellationToken cancellationToken = default);

    /// <summary>Adopts a prepared compaction while the session is idle, if its cursor still holds.</summary>
    /// <param name="prepared">The prepared compaction.</param>
    /// <param name="cancellationToken">A token to cancel waiting for the session or journaling the adoption.</param>
    /// <returns>Whether it was adopted, and why not when it was not. Nothing changes unless it was adopted.</returns>
    /// <exception cref="ArgumentException">The prepared compaction belongs to another session.</exception>
    Task<AgentCompactionAdoptionResult> TryAdoptPreparedCompactionAsync(
        AgentPreparedCompaction prepared,
        CancellationToken cancellationToken = default);

    /// <summary>Applies a checkpoint written elsewhere while the session is idle, if <paramref name="expectedCursor"/> still holds.</summary>
    /// <param name="checkpoint">The checkpoint. Its <see cref="AgentCompactionCheckpoint.KeptMessages"/> stand, one to one and in
    /// order, for the last messages of the conversation at the cursor (copies with media pruned are allowed).</param>
    /// <param name="expectedCursor">The cursor the checkpoint was written against.</param>
    /// <param name="cancellationToken">A token to cancel waiting for the session or journaling the checkpoint.</param>
    /// <returns>Whether it was applied, and why not when it was not. Nothing changes unless it was applied.</returns>
    /// <exception cref="ArgumentException">The cursor belongs to another session, or keeps more messages than it pins.</exception>
    Task<AgentCompactionAdoptionResult> TryApplyCompactionCheckpointAsync(
        AgentCompactionCheckpoint checkpoint,
        AgentCompactionCursor expectedCursor,
        CancellationToken cancellationToken = default);
}

/// <summary>
/// A hook a session tells before and after it compacts. Hooks run on the session's own flow (the run, or the caller of a
/// manual compaction): they must be quick, and must not call back into the session's blocking operations.
/// </summary>
public interface IAgentCompactionHook
{
    /// <summary>
    /// Told where the session would compact: at every threshold check of a run (whether or not the threshold is reached),
    /// and before a manual or overflow compaction.
    /// </summary>
    /// <param name="context">Where the session is.</param>
    /// <param name="cancellationToken">The token of the run or the compaction.</param>
    /// <returns>A prepared compaction to adopt now in place of a blocking one; <see langword="null"/> for none. One
    /// whose cursor no longer holds, or that would not fit, is ignored, and the session compacts as it would have.</returns>
    ValueTask<AgentPreparedCompaction?> BeforeCompactAsync(AgentCompactionHookContext context, CancellationToken cancellationToken);

    /// <summary>Told after the session compacted (locally, by adoption, or through its provider).</summary>
    /// <param name="result">What happened.</param>
    /// <param name="cancellationToken">The token of the run or the compaction.</param>
    /// <returns>A task that completes when the hook is done.</returns>
    ValueTask AfterCompactAsync(AgentCompactionHookResult result, CancellationToken cancellationToken);
}

/// <summary>What a compaction hook is told about.</summary>
public enum AgentCompactionHookTrigger
{
    /// <summary>A compaction somebody asked for.</summary>
    Manual,

    /// <summary>A threshold check of a run.</summary>
    Threshold,

    /// <summary>A compaction that recovers from a context overflow.</summary>
    Overflow,

    /// <summary>A compaction of the context the provider keeps.</summary>
    Provider,

    /// <summary>A prepared compaction adopted while the session was idle.</summary>
    Speculative,
}

/// <summary>Where a session is when it would compact.</summary>
/// <param name="SessionId">The session.</param>
/// <param name="Trigger">Why it would compact.</param>
/// <param name="RunId">The run, when one is active.</param>
/// <param name="Generation">The compaction generation now.</param>
/// <param name="MessageCount">The number of messages of the conversation now.</param>
/// <param name="EstimatedPromptTokens">The estimated prompt size now, when the session estimated it.</param>
/// <param name="ThresholdTokens">The threshold of an automatic compaction, when one applies.</param>
/// <param name="InputContextLimit">The resolved input-context limit, when known.</param>
/// <param name="ThresholdReached">Whether the session compacts now unless a hook offers a prepared compaction.</param>
/// <param name="Instructions">Instructions for the summary of a manual compaction; <see langword="null"/> for none.</param>
public sealed record AgentCompactionHookContext(
    string SessionId,
    AgentCompactionHookTrigger Trigger,
    AgentRunId? RunId,
    long Generation,
    int MessageCount,
    long? EstimatedPromptTokens,
    long? ThresholdTokens,
    long? InputContextLimit,
    bool ThresholdReached,
    string? Instructions);

/// <summary>What a compaction did.</summary>
/// <param name="SessionId">The session.</param>
/// <param name="Trigger">Why it compacted.</param>
/// <param name="RunId">The run, when one was active.</param>
/// <param name="Generation">The compaction generation after the compaction.</param>
/// <param name="Outcome">The outcome.</param>
/// <param name="Adopted">Whether a prepared compaction was adopted.</param>
/// <param name="Checkpoint">The checkpoint journaled by a local or adopted compaction; <see langword="null"/> for a provider compaction.</param>
public sealed record AgentCompactionHookResult(
    string SessionId,
    AgentCompactionHookTrigger Trigger,
    AgentRunId? RunId,
    long Generation,
    AgentCompactionOutcome Outcome,
    bool Adopted,
    AgentCompactionCheckpoint? Checkpoint);

/// <summary>
/// An opaque fence over a session's conversation: its compaction generation and the identity of a message prefix.
/// </summary>
public sealed class AgentCompactionCursor
{
    internal AgentCompactionCursor(object owner, string sessionId, long generation, AgentConversationMessage[] prefix)
    {
        Owner = owner;
        SessionId = sessionId;
        Generation = generation;
        Prefix = prefix;
    }

    /// <summary>Gets the session the cursor is pinned in.</summary>
    public string SessionId { get; }

    /// <summary>Gets the compaction generation the cursor is pinned at.</summary>
    public long Generation { get; }

    /// <summary>Gets the number of messages the cursor pins.</summary>
    public int MessageCount => Prefix.Length;

    internal object Owner { get; }

    internal AgentConversationMessage[] Prefix { get; }
}

/// <summary>An immutable copy of a session's conversation, pinned at a cursor.</summary>
public sealed class AgentSpeculativeCompactionSnapshot
{
    internal AgentSpeculativeCompactionSnapshot(
        AgentCompactionCursor cursor,
        string? systemMessage,
        string? developerInstructions,
        string? modelId,
        DateTimeOffset capturedAt,
        AgentEvent[] history,
        AgentSessionState state,
        int? activeRunConversationStartIndex,
        long? lastInputTokens)
    {
        Cursor = cursor;
        SystemMessage = systemMessage;
        DeveloperInstructions = developerInstructions;
        ModelId = modelId;
        CapturedAt = capturedAt;
        History = history;
        State = state;
        ActiveRunConversationStartIndex = activeRunConversationStartIndex;
        LastInputTokens = lastInputTokens;
    }

    /// <summary>Gets the cursor the snapshot is pinned at.</summary>
    public AgentCompactionCursor Cursor { get; }

    /// <summary>Gets the messages of the conversation at the cursor.</summary>
    public IReadOnlyList<AgentConversationMessage> Messages => Cursor.Prefix;

    /// <summary>Gets the system message the session would send now.</summary>
    public string? SystemMessage { get; }

    /// <summary>Gets the developer instructions the session would send now.</summary>
    public string? DeveloperInstructions { get; }

    /// <summary>Gets the model the session uses now, when known.</summary>
    public string? ModelId { get; }

    /// <summary>Gets when the snapshot was captured.</summary>
    public DateTimeOffset CapturedAt { get; }

    internal AgentEvent[] History { get; }

    internal AgentSessionState State { get; }

    internal int? ActiveRunConversationStartIndex { get; }

    internal long? LastInputTokens { get; }
}

/// <summary>A compaction prepared against a pinned cursor, not yet adopted.</summary>
public sealed class AgentPreparedCompaction
{
    internal AgentPreparedCompaction(
        AgentCompactionCursor cursor,
        AgentCompactionCheckpoint checkpoint,
        string? instructions,
        AgentCompactionResult result)
    {
        Cursor = cursor;
        Checkpoint = checkpoint;
        Instructions = instructions;
        Result = result;
    }

    /// <summary>Gets the cursor the compaction was prepared against.</summary>
    public AgentCompactionCursor Cursor { get; }

    /// <summary>
    /// Gets the checkpoint as prepared: its kept messages are those of the snapshot. Adoption appends the messages added
    /// after the cursor to them, and records the trigger <c>speculative</c>.
    /// </summary>
    public AgentCompactionCheckpoint Checkpoint { get; }

    /// <summary>Gets the instructions the summary was written with; <see langword="null"/> for none.</summary>
    public string? Instructions { get; }

    /// <summary>Gets the estimated prompt size of the snapshot before compaction.</summary>
    public long TokensBefore => Checkpoint.TokensBefore;

    /// <summary>Gets the estimated prompt size of the snapshot after compaction, without the messages added since.</summary>
    public long? TokensAfter => Checkpoint.TokensAfter;

    internal AgentCompactionResult Result { get; }
}

/// <summary>Whether a prepared compaction or checkpoint was adopted.</summary>
public enum AgentCompactionAdoptionStatus
{
    /// <summary>Adopted: the conversation is now the checkpoint, its kept messages and the messages added after the cursor.</summary>
    Adopted,

    /// <summary>The cursor no longer holds: the session compacted, or a pinned message changed. Prepare again.</summary>
    Stale,

    /// <summary>A run is active: adopt on the run through <see cref="IAgentCompactionHook.BeforeCompactAsync"/>, or later.</summary>
    Busy,

    /// <summary>The compacted conversation, with the messages added since, would not fit the limit that applies.</summary>
    DoesNotFit,

    /// <summary>The session cannot compact speculatively.</summary>
    NotSupported,
}

/// <summary>The result of an adoption attempt.</summary>
/// <param name="Status">Whether it was adopted.</param>
/// <param name="Generation">The compaction generation after the attempt.</param>
/// <param name="TailMessageCount">The number of messages added after the cursor and carried into the adopted conversation.</param>
/// <param name="Outcome">The compaction outcome when adopted; otherwise <see langword="null"/>.</param>
public sealed record AgentCompactionAdoptionResult(
    AgentCompactionAdoptionStatus Status,
    long Generation,
    int TailMessageCount = 0,
    AgentCompactionOutcome? Outcome = null);
