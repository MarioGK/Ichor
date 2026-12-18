using Noe.Abstractions.Providers;
using Noe.Contracts.Providers;
using Noe.Primitives;

namespace Noe.Providers.DirectApi;

/// <summary>
/// Seam for speculative compaction in Direct API sessions (bridging to CodeAlta's
/// <c>IAgentSpeculativeCompactionProvider</c> in packet K02a without coupling <c>Noe.Providers</c>
/// directly to <c>CodeAlta.Agent</c>).
/// </summary>
public interface ISpeculativeCompactionBackend
{
    Task<CompactionOutcome> CompactAsync(
        ProviderSession session,
        CompactionRequest request,
        DirectApiSessionState state,
        CancellationToken ct);

    Task<NoeResult<PreparedCompactionHandle>> PrepareAsync(
        ProviderSession session,
        CompactionRequest request,
        DirectApiSessionState state,
        CancellationToken ct);

    Task<PreparedCompactionValidity> CheckValidityAsync(
        PreparedCompactionHandle handle,
        long currentCursor,
        OwnerEpoch currentEpoch,
        CancellationToken ct);

    Task<CompactionOutcome> AdoptAsync(
        ProviderSession session,
        PreparedCompactionHandle handle,
        CompactionAdoptionIntent intent,
        DirectApiSessionState state,
        CancellationToken ct);

    Task DiscardAsync(PreparedCompactionHandle handle, CancellationToken ct);
}

/// <summary>
/// <see cref="IPreparedCompactionSupport"/> implementation for <see cref="DirectApiProviderAdapter"/>.
/// Enforces strict owner-epoch, cursor, and adoption-intent checks before delegating to
/// <see cref="ISpeculativeCompactionBackend"/>.
/// </summary>
public sealed class DirectApiPreparedCompaction : IPreparedCompactionSupport
{
    private readonly ISpeculativeCompactionBackend _backend;
    private readonly Func<ProviderThreadId, DirectApiSessionState?> _sessionLookup;

    public DirectApiPreparedCompaction(
        ISpeculativeCompactionBackend backend,
        Func<ProviderThreadId, DirectApiSessionState?> sessionLookup)
    {
        _backend = backend ?? throw new ArgumentNullException(nameof(backend));
        _sessionLookup = sessionLookup ?? throw new ArgumentNullException(nameof(sessionLookup));
    }

    public Task<NoeResult<PreparedCompactionHandle>> PrepareAsync(
        ProviderSession session,
        CompactionRequest request,
        CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(session);
        ArgumentNullException.ThrowIfNull(request);

        var state = _sessionLookup(session.NativeSessionId);
        if (state is null)
        {
            return Task.FromResult(NoeResult<PreparedCompactionHandle>.Failure(
                NoeErrorCode.NotFound,
                $"Direct API session '{session.NativeSessionId}' was not found."));
        }

        if (state.Session.ThreadId != session.ThreadId || state.Session.OwnerEpoch != session.OwnerEpoch)
        {
            return Task.FromResult(NoeResult<PreparedCompactionHandle>.Failure(
                NoeErrorCode.StaleEpoch,
                $"Session '{session.NativeSessionId}' owner epoch mismatch."));
        }

        return _backend.PrepareAsync(session, request, state, ct);
    }

    public Task<PreparedCompactionValidity> CheckValidityAsync(
        PreparedCompactionHandle handle,
        long currentCursor,
        OwnerEpoch currentEpoch,
        CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(handle);

        var pure = handle.CheckValidity(currentCursor, currentEpoch);
        if (pure != PreparedCompactionValidity.Valid)
        {
            return Task.FromResult(pure);
        }

        return _backend.CheckValidityAsync(handle, currentCursor, currentEpoch, ct);
    }

    public Task<CompactionOutcome> AdoptAsync(
        ProviderSession session,
        PreparedCompactionHandle handle,
        CompactionAdoptionIntent intent,
        CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(session);
        ArgumentNullException.ThrowIfNull(handle);
        ArgumentNullException.ThrowIfNull(intent);

        if (intent.State != CompactionAdoptionState.Adopting)
        {
            return Task.FromResult(new CompactionOutcome(
                CompactionOutcomeKind.Failed,
                TokensBefore: 0,
                TokensAfter: 0,
                ContextBoundaryOrdinal: null,
                RetiredProviderThreadId: null,
                Reason: "Adoption intent must be persisted in state 'adopting' before pointer swap."));
        }

        if (intent.CopyId != handle.CopySessionId
            || intent.SourceDigest != handle.SourceDigest
            || intent.CopyDigest != handle.CopyDigest
            || intent.OwnerEpoch != session.OwnerEpoch
            || intent.ThreadId != session.ThreadId)
        {
            return Task.FromResult(new CompactionOutcome(
                CompactionOutcomeKind.Failed,
                TokensBefore: 0,
                TokensAfter: 0,
                ContextBoundaryOrdinal: null,
                RetiredProviderThreadId: null,
                Reason: "Adoption intent does not match prepared compaction handle or session owner."));
        }

        var state = _sessionLookup(session.NativeSessionId);
        if (state is null)
        {
            return Task.FromResult(new CompactionOutcome(
                CompactionOutcomeKind.Failed,
                TokensBefore: 0,
                TokensAfter: 0,
                ContextBoundaryOrdinal: null,
                RetiredProviderThreadId: null,
                Reason: $"Direct API session '{session.NativeSessionId}' was not found."));
        }

        var currentSession = state.Session;
        if (currentSession.ThreadId != session.ThreadId || currentSession.OwnerEpoch != session.OwnerEpoch)
        {
            return Task.FromResult(new CompactionOutcome(
                CompactionOutcomeKind.Failed,
                TokensBefore: state.LastInputTokens,
                TokensAfter: state.LastInputTokens,
                ContextBoundaryOrdinal: null,
                RetiredProviderThreadId: null,
                Reason: $"Session '{session.NativeSessionId}' owner epoch or thread mismatch."));
        }

        if (handle.InstanceId != currentSession.InstanceId
            || handle.ThreadId != currentSession.ThreadId
            || handle.OwnerEpoch != currentSession.OwnerEpoch
            || handle.SourceSessionId != currentSession.NativeSessionId
            || intent.ProviderThreadId != currentSession.NativeSessionId)
        {
            return Task.FromResult(new CompactionOutcome(
                CompactionOutcomeKind.Failed,
                TokensBefore: state.LastInputTokens,
                TokensAfter: state.LastInputTokens,
                ContextBoundaryOrdinal: null,
                RetiredProviderThreadId: null,
                Reason: "Prepared compaction handle or adoption intent does not match live Direct API session identity."));
        }

        var validity = handle.CheckValidity(state.Cursor, currentSession.OwnerEpoch);
        if (validity != PreparedCompactionValidity.Valid)
        {
            return Task.FromResult(new CompactionOutcome(
                CompactionOutcomeKind.Skipped,
                TokensBefore: state.LastInputTokens,
                TokensAfter: state.LastInputTokens,
                ContextBoundaryOrdinal: null,
                RetiredProviderThreadId: null,
                Reason: $"Prepared compaction is not valid: {validity}."));
        }

        return _backend.AdoptAsync(session, handle, intent, state, ct);
    }

    public Task DiscardAsync(PreparedCompactionHandle handle, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(handle);
        return _backend.DiscardAsync(handle, ct);
    }
}
