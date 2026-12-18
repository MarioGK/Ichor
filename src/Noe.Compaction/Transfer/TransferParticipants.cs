using System.Text.Json;
using Noe.Contracts.Providers;
using Noe.Data.Journals;
using Noe.Primitives;
using Noe.Primitives.Serialization;

namespace Noe.Compaction.Transfer;

public sealed record DestinationReceipt(TransferId TransferId, Sha256Digest PackageDigest, bool UsedFallback = false);

/// <summary>Immutable transport metadata. Both D13 variants are sealed before publication, so a
/// missing prerequisite can change the transport without changing the transfer identity.</summary>
public sealed record TransferPackage(
    TransferPackageManifest Manifest,
    JournalReference Journal,
    ContextHandoffPackage Handoff,
    Sha256Digest GitManifestDigest,
    Sha256Digest? FallbackManifestDigest,
    IReadOnlyList<Sha256Digest> Attachments)
{
    public static TransferPackage Create(TransferRequest request, JournalReference journal, Sha256Digest journalDigest,
        GitTransferBundle git, Sha256Digest gitManifestDigest, Sha256Digest? fallbackManifestDigest,
        ContextHandoffPackage handoff, IReadOnlyList<Sha256Digest> attachments, DateTimeOffset createdAt)
    {
        JournalSegmentRef[] segments = journal.ByteEnd == 0 ? [] : [new(journal.Generation, 1, journal.Seq, journalDigest)];
        var session = new TransferSessionMetadata(handoff.TargetProvider, null, handoff.TargetProfile,
            handoff.State, handoff.PayloadDigest, []);
        var manifest = new TransferPackageManifest(request.TransferId, request.ThreadId, request.FromEpoch,
            default, segments, git, session, createdAt);
        var package = new TransferPackage(manifest, journal, handoff, gitManifestDigest, fallbackManifestDigest, attachments);
        return package with { Manifest = manifest with { PackageDigest = package.ComputeDigest() } };
    }

    private Sha256Digest ComputeDigest() => Sha256Digest.Compute(JsonSerializer.SerializeToUtf8Bytes(new
    {
        Manifest.TransferId, Manifest.ThreadId, Manifest.SourceEpoch, Manifest.JournalRefs, Manifest.Git,
        Manifest.Session, Manifest.CreatedAt, Journal, Handoff, GitManifestDigest, FallbackManifestDigest, Attachments
    }, NoeJsonConventions.Options));

    internal bool HasDigest(TransferId id, Sha256Digest digest) =>
        Manifest.TransferId == id && Manifest.PackageDigest == digest && digest == ComputeDigest();

    public bool Matches(ThreadTransferRecord record) =>
        Manifest.TransferId == record.TransferId && Manifest.ThreadId == record.ThreadId &&
        Manifest.SourceEpoch == record.FromEpoch && Journal.ThreadId == record.ThreadId &&
        Handoff.ThreadId == record.ThreadId && Handoff.OwnerEpoch == record.DestinationEpoch &&
        Handoff.State == HandoffState.Pending && Handoff.PayloadDigest == Manifest.Session.HandoffDigest &&
        (record.PackageDigest is null || record.PackageDigest == Manifest.PackageDigest) &&
        HasDigest(record.TransferId, Manifest.PackageDigest);
}

/// <summary>Operations are idempotent by transfer ID. Freeze fences admission at FromEpoch,
/// drains turns and children, cancels compaction and returns the fsynced D08 boundary.</summary>
public interface ITransferSourceAgent
{
    ValueTask<NoeResult<JournalReference>> FreezeAsync(TransferFence fence, CancellationToken ct);
    ValueTask<TransferPackage> ExportAsync(TransferFence fence, JournalReference frozen, CancellationToken ct);
    ValueTask UnfreezeAsync(TransferFence fence, CancellationToken ct);
    ValueTask RetireAsync(TransferFence fence, CancellationToken ct);
}

/// <summary>Prepare only inactive resources. A positive receipt must survive a restart.
/// Activation must be idempotent even when its acknowledgement is lost.</summary>
public interface ITransferDestinationAgent
{
    ValueTask<NoeResult<DestinationReceipt>> PrepareAsync(TransferFence fence, TransferPackage package, CancellationToken ct);
    ValueTask<DestinationReceipt?> LookupReceiptAsync(TransferId id, Sha256Digest digest, CancellationToken ct);
    ValueTask<NoeResult<HandoffState>> ActivateAsync(TransferFence fence, DestinationReceipt receipt, CancellationToken ct);
    ValueTask DiscardAsync(TransferFence fence, CancellationToken ct);
}

/// <summary>Standalone participant for tests without a workspace or a provider.</summary>
public sealed class InMemoryTransferAgent : ITransferSourceAgent, ITransferDestinationAgent
{
    private readonly Lock _gate = new();
    private readonly Dictionary<ThreadId, TransferRequest> _frozen = [];
    private readonly Dictionary<TransferId, TransferPackage> _staged = [];
    private readonly Dictionary<ThreadId, (PeerId Peer, OwnerEpoch Epoch)> _owners = [];
    private readonly HashSet<TransferId> _activated = [];

    public bool IsFrozen(ThreadId id) { lock (_gate) return _frozen.ContainsKey(id); }
    public bool IsActivated(TransferId id) { lock (_gate) return _activated.Contains(id); }

    public async ValueTask<NoeResult<JournalReference>> FreezeAsync(TransferFence fence, CancellationToken ct)
    {
        var request = fence.Request;
        await fence.RequireCurrentAsync(ct);
        lock (_gate)
        {
            fence.RequireAuthority();
            if ((_owners.TryGetValue(request.ThreadId, out var owner) && owner != (request.FromPeer, request.FromEpoch)) ||
                (_frozen.TryGetValue(request.ThreadId, out var other) && other != request))
                return NoeResult<JournalReference>.Failure(NoeErrorCode.StaleEpoch, "Source is fenced.");
            _frozen[request.ThreadId] = request;
            _owners[request.ThreadId] = (request.FromPeer, request.FromEpoch);
            return NoeResult<JournalReference>.Success(
                new(request.ThreadId, JournalGeneration.New(), 0, 0, JournalFrame.GenesisPrevSha256));
        }
    }

    public async ValueTask<TransferPackage> ExportAsync(TransferFence fence, JournalReference frozen, CancellationToken ct)
    {
        var request = fence.Request;
        await fence.RequireCurrentAsync(ct);
        lock (_gate)
        {
            fence.RequireAuthority();
            if (_frozen.GetValueOrDefault(request.ThreadId) != request)
                throw new InvalidOperationException("Export requires a frozen source.");
        }
        var empty = Sha256Digest.Compute("");
        var git = new GitTransferBundle(empty, 0, true, null, null, false, empty, empty, empty, [], false, false);
        var handoff = new ContextHandoffPackage(request.ThreadId, request.FromEpoch.Next(), HandoffState.Pending,
            "", 0, [], null, null, request.RequestedAt);
        return TransferPackage.Create(request, frozen, empty, git, empty, null, handoff, [], request.RequestedAt);
    }

    public async ValueTask UnfreezeAsync(TransferFence fence, CancellationToken ct)
    {
        var request = fence.Request;
        await fence.RequireCleanupAsync(ct);
        lock (_gate)
        {
            fence.RequireAuthority();
            if (!_activated.Contains(request.TransferId) && _frozen.GetValueOrDefault(request.ThreadId) == request)
                _frozen.Remove(request.ThreadId);
        }
    }

    public async ValueTask RetireAsync(TransferFence fence, CancellationToken ct)
    {
        var committed = fence.Record;
        await fence.RequireCurrentAsync(ct);
        lock (_gate)
        {
            fence.RequireAuthority();
            if (committed.State != TransferState.DestinationActivated) throw new InvalidOperationException();
            if (_frozen.GetValueOrDefault(committed.ThreadId)?.TransferId == committed.TransferId)
                _frozen.Remove(committed.ThreadId);
        }
    }

    public async ValueTask<NoeResult<DestinationReceipt>> PrepareAsync(TransferFence fence, TransferPackage package, CancellationToken ct)
    {
        var record = fence.Record;
        await fence.RequireCurrentAsync(ct);
        lock (_gate)
        {
            fence.RequireAuthority();
            var digest = package.Manifest.PackageDigest;
            if (!package.Matches(record) || (_staged.TryGetValue(record.TransferId, out var stored) && stored.Manifest.PackageDigest != digest))
                return NoeResult<DestinationReceipt>.Failure(NoeErrorCode.IdempotencyConflict, "Invalid package.");
            _staged[record.TransferId] = package;
            return NoeResult<DestinationReceipt>.Success(new(record.TransferId, digest));
        }
    }

    public ValueTask<DestinationReceipt?> LookupReceiptAsync(TransferId id, Sha256Digest digest, CancellationToken ct)
    {
        lock (_gate)
            return ValueTask.FromResult<DestinationReceipt?>(_staged.GetValueOrDefault(id)?.HasDigest(id, digest) == true
                ? new(id, digest) : null);
    }

    public async ValueTask<NoeResult<HandoffState>> ActivateAsync(TransferFence fence, DestinationReceipt receipt, CancellationToken ct)
    {
        var committed = fence.Record;
        await fence.RequireCurrentAsync(ct);
        lock (_gate)
        {
            fence.RequireAuthority();
            if (committed.State != TransferState.OwnershipCommitted || !committed.MatchesReceipt(receipt.TransferId, receipt.PackageDigest) ||
                !_staged.TryGetValue(receipt.TransferId, out var package) || !package.Matches(committed))
                return NoeResult<HandoffState>.Failure(NoeErrorCode.Conflict, "No verified staging.");
            if (_activated.Add(committed.TransferId))
                _owners[committed.ThreadId] = (committed.ToPeer, committed.DestinationEpoch);
            return NoeResult<HandoffState>.Success(HandoffState.Inline);
        }
    }

    public async ValueTask DiscardAsync(TransferFence fence, CancellationToken ct)
    {
        var request = fence.Request;
        await fence.RequireCleanupAsync(ct);
        lock (_gate)
        {
            fence.RequireAuthority();
            if (!_activated.Contains(request.TransferId)) _staged.Remove(request.TransferId);
        }
    }
}
