using System.Collections.Concurrent;
using Noe.Compaction.Background;
using Noe.Contracts.Providers;
using Noe.Primitives;
using Noe.Providers.DirectApi;

namespace Noe.Compaction.Adapters;

/// <summary>
/// Derive a host record carrying the opaque CodeAlta snapshot (including its message identities).
/// Generation and MessageCount describe the pinned prefix. Neither is the Direct API mutation cursor.
/// </summary>
public record AgentCompactionSnapshot(ProviderSession Session, long Generation, int MessageCount, Sha256Digest SourceDigest);

/// <summary>Derive a host record carrying the original AgentPreparedCompaction and its checkpoint digest.</summary>
public record AgentCompactionPreparation(AgentCompactionSnapshot Snapshot, int KeptMessageCount, Sha256Digest CopyDigest);

public enum AgentAdoptionStatus { Adopted, Stale, Busy, DoesNotFit, NotSupported }

public sealed record AgentAdoptionResult(AgentAdoptionStatus Status, long Generation, int TailMessageCount = 0,
    long TokensBefore = 0, long TokensAfter = 0);

/// <summary>Host binding to one owner epoch of an IAgentSpeculativeCompactionProvider.</summary>
public interface IAgentSpeculativeCompactionSession
{
    bool SupportsSpeculativeCompaction { get; }
    long CompactionGeneration { get; }
    AgentCompactionSnapshot CaptureCompactionSnapshot();

    /// <summary>Summarize only the pinned snapshot. Null means no cut.</summary>
    Task<AgentCompactionPreparation?> PrepareCompactionAsync(AgentCompactionSnapshot snapshot,
        CompactionRequest request, CancellationToken ct);

    /// <summary>
    /// Under the owner's write fence, verify the epoch and call TryAdoptPreparedCompactionAsync.
    /// The session atomically checks generation and prefix identity, carries the entire appended
    /// tail and checks fit. Only the session may publish the result to live conversation state, and
    /// it does so solely through <paramref name="publisher"/>: validate against
    /// <see cref="AgentCompactionPublisher.Snapshot"/>, then <see cref="AgentCompactionPublisher.TryPublish"/>
    /// with that cursor. A failed publish means a message landed in between: return
    /// <see cref="AgentAdoptionStatus.Stale"/> without swapping. Adopted without a publish is refused.
    /// </summary>
    Task<AgentAdoptionResult> TryAdoptCompaction(AgentCompactionPreparation prepared, AgentCompactionPublisher publisher,
        CancellationToken ct);
}

/// <summary>
/// Backend-issued compare-and-swap publisher for one adoption of one Direct API session. It never
/// overwrites a steer, user or assistant message that lands after the session validated its snapshot.
/// </summary>
public sealed class AgentCompactionPublisher
{
    private readonly DirectApiSessionState _state;
    private readonly ProviderSession _owner;
    private int _published;

    internal AgentCompactionPublisher(DirectApiSessionState state, ProviderSession owner)
    {
        _state = state;
        _owner = owner;
    }

    /// <summary>True once a publish succeeded.</summary>
    public bool Published => Volatile.Read(ref _published) != 0;

    /// <summary>The live transport messages and the cursor to pass to <see cref="TryPublish"/>.</summary>
    public IReadOnlyList<DirectApiMessage> Snapshot(out long cursor) => _state.SnapshotMessages(out cursor);

    /// <summary>
    /// Replaces the live messages with <paramref name="rewrite"/>(current) only if nothing changed since
    /// <paramref name="expectedCursor"/> and the owner is still the adopting one. Single use.
    /// </summary>
    public bool TryPublish(long expectedCursor,
        Func<IReadOnlyList<DirectApiMessage>, IEnumerable<DirectApiMessage>?> rewrite, long? estimatedTokens = null)
    {
        ArgumentNullException.ThrowIfNull(rewrite);
        if (Published || !_state.TryReplaceMessages(expectedCursor, rewrite, estimatedTokens, _owner)) return false;
        Volatile.Write(ref _published, 1);
        return true;
    }
}

/// <summary>Adapts the host's session lookup to the Direct API provider's speculative backend.</summary>
public sealed class CodeAltaSessionSpeculativeBackend(
    Func<ProviderSession, IAgentSpeculativeCompactionSession?> resolve,
    TimeProvider clock) : ISpeculativeCompactionBackend
{
    private sealed record Stage(DirectApiSessionState State, IAgentSpeculativeCompactionSession Agent,
        AgentCompactionPreparation Prepared);

    private readonly ConcurrentDictionary<PreparedCompactionHandle, Stage> _staged = new();

    public async Task<NoeResult<PreparedCompactionHandle>> PrepareAsync(ProviderSession session,
        CompactionRequest request, DirectApiSessionState state, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        if (session.Generation.Parity != HarnessParity.DirectApi || state.Session != session)
            return NoeResult<PreparedCompactionHandle>.Failure(NoeErrorCode.StaleEpoch, "Direct API owner changed.");
        if (resolve(session) is not { SupportsSpeculativeCompaction: true } agent)
            return NoeResult<PreparedCompactionHandle>.Failure(NoeErrorCode.CapabilityNotSupported,
                "The session cannot prepare a local checkpoint.");

        // Bracket the native atomic capture with the monotonic transport cursor. Don't retry on
        // contention or hold a live session lock across model work.
        var cursor = state.Cursor;
        var snapshot = agent.CaptureCompactionSnapshot();
        if (snapshot.Session != session)
            return NoeResult<PreparedCompactionHandle>.Failure(NoeErrorCode.StaleEpoch, "StaleEpoch");
        if (state.Cursor != cursor || snapshot.Generation != agent.CompactionGeneration)
            return NoeResult<PreparedCompactionHandle>.Failure(NoeErrorCode.Conflict, "StaleCursor");
        if (snapshot.MessageCount < 0 || snapshot.Generation < 0 || snapshot.SourceDigest == default)
            return NoeResult<PreparedCompactionHandle>.Failure(NoeErrorCode.ValidationFailed, "Invalid pinned snapshot.");

        var prepared = await agent.PrepareCompactionAsync(snapshot, request, ct);
        ct.ThrowIfCancellationRequested();
        if (prepared != null && (!ReferenceEquals(prepared.Snapshot, snapshot) || prepared.KeptMessageCount < 0 ||
            prepared.KeptMessageCount > snapshot.MessageCount || prepared.CopyDigest == default ||
            prepared.CopyDigest == snapshot.SourceDigest))
            return NoeResult<PreparedCompactionHandle>.Failure(NoeErrorCode.ValidationFailed, "Invalid checkpoint or cursor.");

        var handle = new PreparedCompactionHandle(session.InstanceId, session.ThreadId, session.OwnerEpoch,
            session.NativeSessionId, ProviderThreadId.New(), snapshot.SourceDigest, prepared?.CopyDigest ?? default,
            cursor, prepared == null ? 0 : snapshot.MessageCount - prepared.KeptMessageCount,
            prepared == null ? PreparedCompactionState.NoCut : PreparedCompactionState.Ready, clock.GetUtcNow());
        if (prepared != null)
        {
            var stage = new Stage(state, agent, prepared);
            if (Validity(stage, handle, cursor, session.OwnerEpoch) != PreparedCompactionValidity.Valid)
                return NoeResult<PreparedCompactionHandle>.Failure(NoeErrorCode.Conflict, "Snapshot superseded during preparation.");
            if (!_staged.TryAdd(handle, stage))
                return NoeResult<PreparedCompactionHandle>.Failure(NoeErrorCode.IdempotencyConflict, "Duplicate checkpoint.");
        }
        return NoeResult<PreparedCompactionHandle>.Success(handle);
    }

    private PreparedCompactionValidity Validity(Stage stage, PreparedCompactionHandle handle, long cursor, OwnerEpoch epoch)
    {
        var validity = handle.CheckValidity(cursor, epoch);
        if (validity != PreparedCompactionValidity.Valid) return validity;
        if (!ReferenceEquals(resolve(stage.Prepared.Snapshot.Session), stage.Agent))
            return PreparedCompactionValidity.StaleEpoch;
        return cursor == handle.SourceCursor && stage.State.Cursor == cursor &&
            stage.Prepared.Snapshot.Generation == stage.Agent.CompactionGeneration
            ? PreparedCompactionValidity.Valid : PreparedCompactionValidity.SourceChanged;
    }

    public Task<PreparedCompactionValidity> CheckValidityAsync(PreparedCompactionHandle handle,
        long currentCursor, OwnerEpoch currentEpoch, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        return Task.FromResult(_staged.TryGetValue(handle, out var stage)
            ? Validity(stage, handle, currentCursor, currentEpoch) : PreparedCompactionValidity.NotReady);
    }

    public async Task<CompactionOutcome> AdoptAsync(ProviderSession session, PreparedCompactionHandle handle,
        CompactionAdoptionIntent intent, DirectApiSessionState state, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        // Claim once, even if the journal response is lost. K01 owns durable completion receipts.
        if (!_staged.TryRemove(handle, out var stage))
            return new(CompactionOutcomeKind.Skipped, 0, 0, null, null, "Checkpoint already consumed or discarded.");
        if (!ReferenceEquals(stage.State, state) || session != stage.Prepared.Snapshot.Session ||
            !CompactionProvider.Matches(session, handle, intent))
            return CompactionProvider.Reject("Invalid adoption intent or StaleEpoch.");

        var validity = Validity(stage, handle, state.Cursor, session.OwnerEpoch);
        if (validity != PreparedCompactionValidity.Valid)
            return CompactionProvider.Reject(validity == PreparedCompactionValidity.StaleEpoch ? "StaleEpoch" : "StaleCursor");

        // Never follow the native swap with an unconditional ReplaceMessages: that would overwrite
        // turns arriving while CodeAlta is journaling the checkpoint. The session publishes through a
        // compare-and-swap on the transport cursor, which fails if any message landed after it validated.
        var publisher = new AgentCompactionPublisher(state, session);
        AgentAdoptionResult result;
        try
        {
            result = await stage.Agent.TryAdoptCompaction(stage.Prepared, publisher, ct);
        }
        catch (Exception ex) when (publisher.Published && ex is not CompactionOutcomeUncertainException)
        {
            throw new CompactionOutcomeUncertainException(
                "Speculative compaction published live messages before the agent failed.", ex);
        }

        if (result.Status == AgentAdoptionStatus.Adopted && publisher.Published)
            return new(CompactionOutcomeKind.Compacted, result.TokensBefore, result.TokensAfter, handle.CutIndex, null, null);
        if (publisher.Published)
            throw new CompactionOutcomeUncertainException(
                $"Speculative compaction published live messages but the agent returned {result.Status}.");
        return result.Status is AgentAdoptionStatus.Adopted or AgentAdoptionStatus.Stale
            ? CompactionProvider.Reject("StaleCursor")
            : CompactionProvider.Reject(result.Status.ToString());
    }

    public Task DiscardAsync(PreparedCompactionHandle handle, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        _staged.TryRemove(handle, out _);
        return Task.CompletedTask;
    }

    public Task<CompactionOutcome> CompactAsync(ProviderSession session, CompactionRequest request,
        DirectApiSessionState state, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        return Task.FromResult(new CompactionOutcome(CompactionOutcomeKind.Skipped, state.LastInputTokens,
            state.LastInputTokens, null, null, "Speculative adoption requires a persisted adoption intent."));
    }
}
