using System.Text.Json;
using System.Text.Json.Serialization;
using Noe.Contracts.Mesh;
using Noe.Contracts.Providers;
using Noe.Data.Journals;
using Noe.Primitives;
using Noe.Primitives.Serialization;

namespace Noe.Compaction.Transfer;

internal sealed record TransferCommitPayload(ThreadId ThreadId, PeerId OwnerPeerId, OwnerEpoch OwnerEpoch,
    TransferId TransferId, Sha256Digest PackageDigest, PeerId FromPeer, OwnerEpoch FromEpoch);

/// <summary>CommitPending protects the gap between dispatch and a definitive AUTH response.
/// It is a write-ahead marker, never evidence of ownership.</summary>
public sealed record TransferSnapshot(TransferRequest Request, ThreadTransferRecord Record,
    JournalReference? Frozen = null, TransferPackage? Package = null, bool CommitPending = false,
    string? AbortReason = null, long Version = 0)
{
    internal const string CommandKind = "xfer.commit";

    [JsonInclude, JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingDefault)]
    internal bool CleanupCompleted { get; init; }

    // A successor can commit our package without a dispatch in our local ledger.
    [JsonInclude, JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingDefault)]
    internal bool CommittedBySuccessor { get; init; }

    internal AuthoritativeCommand OwnershipCommand()
    {
        if (Record.PackageDigest is not { } digest)
            throw new InvalidDataException("Ownership commit requires a durable package digest.");
        var owner = new ThreadOwnership(Record.ThreadId, Record.ToPeer, Record.DestinationEpoch);
        var payload = JsonSerializer.SerializeToElement(new TransferCommitPayload(owner.ThreadId, owner.OwnerPeerId,
            owner.OwnerEpoch, Record.TransferId, digest, Record.FromPeer, Record.FromEpoch),
            NoeJsonConventions.Options);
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
        // A follower without a local package carries the authenticated digest
        // forward and verifies activation against the destination's receipt.
        var digest = next.Package?.Manifest.PackageDigest ??
            (TransferStateMachine.IsCommitted(Record.State) ? Record.PackageDigest : null);
        if (next.Request != Request || next.Version != Version || next.CommittedBySuccessor != CommittedBySuccessor ||
            (Frozen != null && Frozen != next.Frozen) ||
            (Package != null && next.Package?.Manifest.PackageDigest != Package.Manifest.PackageDigest) ||
            (next.Package != null && (!next.Package.Matches(row) || next.Package.Journal != next.Frozen)) ||
            (row.PackageDigest != digest) ||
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
    ValueTask<bool> BootstrapOwnershipAsync(ThreadOwnership owner, AuthorityTerm term, DateTimeOffset at, CancellationToken ct = default);
    ValueTask ValidateFenceAsync(TransferFence fence, CancellationToken ct);
    ValueTask<NoeResult<ThreadTransferRecord>> ReserveAsync(TransferRequest request, AuthorityTerm term, CancellationToken ct);
    ValueTask<TransferSnapshot?> ReadAsync(TransferId id, CancellationToken ct);
    ValueTask<bool> TrySaveAsync(TransferFence fence, TransferSnapshot next, CommittedCommand? commit, CancellationToken ct);
}

public sealed class InMemoryTransferStore : ITransferStore
{
    private readonly Lock _gate = new();
    private readonly Dictionary<TransferId, TransferSnapshot> _entries = [];

    private readonly Dictionary<ThreadId, ThreadOwnership> _owners = [];

    public ValueTask<bool> BootstrapOwnershipAsync(ThreadOwnership owner, AuthorityTerm term, DateTimeOffset at, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        lock (_gate) return ValueTask.FromResult(_owners.TryAdd(owner.ThreadId, owner));
    }

    public ValueTask ValidateFenceAsync(TransferFence fence, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        lock (_gate) ValidateFence(fence);
        return ValueTask.CompletedTask;
    }

    private void ValidateFence(TransferFence fence, TransferSnapshot? next = null)
    {
        fence.RequireAuthority();
        fence.RequireSnapshot(_entries.GetValueOrDefault(fence.TransferId), next);
        if (_owners.GetValueOrDefault(fence.ExpectedOwner.ThreadId) != fence.ExpectedOwner)
            throw new TransferFencedException(NoeErrorCode.StaleEpoch);
    }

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
            if (_owners.GetValueOrDefault(request.ThreadId) != new ThreadOwnership(request.ThreadId, request.FromPeer, request.FromEpoch))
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

    public ValueTask<bool> TrySaveAsync(TransferFence fence, TransferSnapshot next, CommittedCommand? commit, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        lock (_gate)
        {
            var previous = fence.Snapshot;
            var id = fence.TransferId;
            if (_entries[id] != previous) return ValueTask.FromResult(false);
            if (commit == null) ValidateFence(fence, next);
            previous.ValidateChange(next, commit);
            if (commit != null) _owners[next.Record.ThreadId] = commit.Command.Ownership!;
            _entries[id] = next with { Version = previous.Version + 1 };
            return ValueTask.FromResult(true);
        }
    }
}
