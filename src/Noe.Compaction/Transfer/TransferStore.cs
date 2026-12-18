using System.Text.Json;
using Noe.Contracts.Mesh;
using Noe.Contracts.Providers;
using Noe.Data.Journals;
using Noe.Primitives;
using Noe.Primitives.Serialization;

namespace Noe.Compaction.Transfer;

/// <summary>CommitPending protects the gap between dispatch and a definitive AUTH response.
/// It is a write-ahead marker, never evidence of ownership.</summary>
public sealed record TransferSnapshot(TransferRequest Request, ThreadTransferRecord Record,
    JournalReference? Frozen = null, TransferPackage? Package = null, bool CommitPending = false,
    string? AbortReason = null, long Version = 0)
{
    internal const string CommandKind = "xfer.commit";

    internal AuthoritativeCommand OwnershipCommand()
    {
        var owner = new ThreadOwnership(Record.ThreadId, Record.ToPeer, Record.DestinationEpoch);
        var payload = JsonSerializer.SerializeToElement(new
        {
            owner.ThreadId, owner.OwnerPeerId, owner.OwnerEpoch, Record.TransferId, Record.PackageDigest,
            Record.FromPeer, Record.FromEpoch
        }, NoeJsonConventions.Options);
        return new(Request.CommandId, CommandKind, Sha256Digest.Compute(payload.GetRawText()), payload, owner);
    }

    internal TransferSnapshot Committed(CommittedCommand entry)
    {
        var expected = OwnershipCommand();
        if (!CommitPending || Package?.Matches(Record) != true || entry.Command.CommandId != expected.CommandId ||
            entry.Command.Kind != CommandKind || entry.Command.Ownership != expected.Ownership ||
            entry.Command.PayloadDigest != expected.PayloadDigest ||
            Sha256Digest.Compute(entry.Command.Payload.GetRawText()) != expected.PayloadDigest)
            throw new InvalidDataException("Ownership commit does not match the prepared transfer.");
        var result = Record.Advance(TransferState.OwnershipCommitted, entry.Term,
            DateTimeOffset.FromUnixTimeMilliseconds(entry.CommittedAtMs), Package.Manifest.PackageDigest);
        return this with { Record = result.Value, CommitPending = false };
    }

    internal void ValidateChange(TransferSnapshot next, CommittedCommand? commit)
    {
        var row = next.Record;
        if (next.Request != Request || next.Version != Version ||
            (Frozen != null && Frozen != next.Frozen) ||
            (Package != null && next.Package?.Manifest.PackageDigest != Package.Manifest.PackageDigest) ||
            (next.Package != null && (!next.Package.Matches(row) || next.Package.Journal != next.Frozen)) ||
            (row.PackageDigest != next.Package?.Manifest.PackageDigest) ||
            (AbortReason != null && next.AbortReason != AbortReason) ||
            (next.CommitPending && (row.State != TransferState.DestinationPrepared || next.AbortReason != null)) ||
            (CommitPending && next.AbortReason != null))
            throw new InvalidDataException("Invalid transfer snapshot.");
        if (commit != null)
        {
            if (row != Committed(commit).Record) throw new InvalidDataException("Invalid ownership projection.");
        }
        else if (row != Record)
        {
            if (CommitPending || row.State == TransferState.OwnershipCommitted ||
                (AbortReason != null && row.State != TransferState.RolledBack) ||
                Record.Advance(row.State, row.AuthorityTerm, row.UpdatedAt, row.PackageDigest, row.Reason).Value != row)
                throw new InvalidOperationException("Invalid transfer transition.");
        }
    }
}

public interface ITransferStore
{
    ValueTask<NoeResult<ThreadTransferRecord>> ReserveAsync(TransferRequest request, AuthorityTerm term, CancellationToken ct);
    ValueTask<TransferSnapshot?> ReadAsync(TransferId id, CancellationToken ct);
    ValueTask<bool> TrySaveAsync(TransferSnapshot previous, TransferSnapshot next, CommittedCommand? commit, CancellationToken ct);
}

public sealed class InMemoryTransferStore : ITransferStore
{
    private readonly Lock _gate = new();
    private readonly Dictionary<TransferId, TransferSnapshot> _entries = [];

    public ValueTask<NoeResult<ThreadTransferRecord>> ReserveAsync(TransferRequest request, AuthorityTerm term, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        lock (_gate)
        {
            if (_entries.TryGetValue(request.TransferId, out var existing) && existing.Request == request)
                return ValueTask.FromResult(NoeResult<ThreadTransferRecord>.Success(existing.Record));
            if (existing != null || _entries.Values.Any(item => item.Request.CommandId == request.CommandId ||
                (item.Record.ThreadId == request.ThreadId && !TransferStateMachine.IsTerminal(item.Record.State))))
                return ValueTask.FromResult(NoeResult<ThreadTransferRecord>.Failure(NoeErrorCode.Conflict, "Transfer already reserved."));
            var last = _entries.Values.Select(x => x.Record)
                .Where(x => x.ThreadId == request.ThreadId && TransferStateMachine.IsCommitted(x.State))
                .MaxBy(x => x.FromEpoch);
            if (last != null && (last.DestinationEpoch != request.FromEpoch || last.ToPeer != request.FromPeer))
                return ValueTask.FromResult(NoeResult<ThreadTransferRecord>.Failure(NoeErrorCode.StaleEpoch, "Source is fenced."));
            var record = ThreadTransferRecord.Start(request, term);
            _entries.Add(request.TransferId, new(request, record));
            return ValueTask.FromResult(NoeResult<ThreadTransferRecord>.Success(record));
        }
    }

    public ValueTask<TransferSnapshot?> ReadAsync(TransferId id, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        lock (_gate)
            return ValueTask.FromResult(_entries.GetValueOrDefault(id));
    }

    public ValueTask<bool> TrySaveAsync(TransferSnapshot previous, TransferSnapshot next, CommittedCommand? commit, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        lock (_gate)
        {
            var id = previous.Record.TransferId;
            if (_entries[id] != previous) return ValueTask.FromResult(false);
            previous.ValidateChange(next, commit);
            _entries[id] = next with { Version = previous.Version + 1 };
            return ValueTask.FromResult(true);
        }
    }
}
