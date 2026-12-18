using Noe.Abstractions.Mesh;
using Noe.Abstractions.Queues;
using Noe.Authority.ModeA;
using Noe.Authority.ModeB;
using Noe.Contracts.Mesh;
using Noe.Contracts.Providers;
using Noe.Primitives;

namespace Noe.Compaction.Transfer;

/// <summary>One decision for a participant operation and its durable transition. Runtimes must
/// compare the term and owner at the point of mutation, including after waiting for local locks.</summary>
public sealed class TransferFence
{
    private readonly IAuthorityLog _authority;
    private readonly ITransferStore _store;

    internal TransferFence(TransferSnapshot snapshot, AuthorityTerm term, IAuthorityLog authority, ITransferStore store)
    {
        Snapshot = snapshot;
        ExpectedTerm = term;
        _authority = authority;
        _store = store;
        var row = snapshot.Record;
        ExpectedOwner = TransferStateMachine.IsCommitted(row.State)
            ? new(row.ThreadId, row.ToPeer, row.DestinationEpoch)
            : new(row.ThreadId, row.FromPeer, row.FromEpoch);
    }

    internal TransferSnapshot Snapshot { get; }
    public TransferRequest Request => Snapshot.Request;
    public ThreadTransferRecord Record => Snapshot.Record;
    public TransferId TransferId => Snapshot.Record.TransferId;
    public AuthorityTerm ExpectedTerm { get; }
    public ThreadOwnership ExpectedOwner { get; }

    public async ValueTask RequireCurrentAsync(CancellationToken ct)
    {
        RequireAuthority();
        if (_authority is QuorumAuthorityLog quorum && !await quorum.EnsureReadIndexAsync(ExpectedTerm, ct))
            throw new TransferFencedException(NoeErrorCode.StaleTerm);
        await _store.ValidateFenceAsync(this, ct);
        RequireAuthority();
    }

    internal ValueTask RequireCleanupAsync(CancellationToken ct)
    {
        if (Snapshot.AbortReason == null || Snapshot.CommitPending || !TransferStateMachine.CanAbort(Record.State))
            throw new TransferFencedException(NoeErrorCode.Conflict);
        return RequireCurrentAsync(ct);
    }

    internal void RequireAuthority(IWriteUnit? unit = null)
    {
        if (ExpectedTerm < Snapshot.Record.AuthorityTerm || !_authority.IsAuthority || _authority.CurrentTerm != ExpectedTerm ||
            (unit != null && _authority is AnchorAuthorityLog anchor && !anchor.CanDispatch(unit, ExpectedTerm)))
            throw new TransferFencedException(NoeErrorCode.StaleTerm);
    }

    internal void RequireSnapshot(TransferSnapshot? current, TransferSnapshot? next = null)
    {
        if (current?.Version != Snapshot.Version || current.Record != Record || current.Request != Request)
            throw new TransferFencedException(NoeErrorCode.Conflict);
        if (next != null && next.Record != Record && next.Record.AuthorityTerm != ExpectedTerm)
            throw new TransferFencedException(NoeErrorCode.StaleTerm);
    }
}

internal sealed class TransferFencedException(NoeErrorCode code) : InvalidOperationException("Transfer decision is stale.")
{
    public NoeErrorCode Code { get; } = code;
}
