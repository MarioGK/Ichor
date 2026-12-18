using Noe.Contracts.Providers;
using Noe.Contracts.Sandboxes;
using Noe.Data.Journals;
using Noe.Git.Transfer;
using Noe.Git.Worktrees;
using Noe.Primitives;

namespace Noe.Compaction.Transfer;

public sealed record TransferActivation(ThreadTransferRecord Ownership, string DataDirectory,
    string Worktree, JournalReference Journal, ContextHandoffPackage Handoff);

public interface ITransferDestinationRuntime
{
    /// <summary>Wake if needed, authenticate, synchronize and probe the guest.</summary>
    ValueTask<GuestReadiness> EnsureAwakeAsync(ThreadTransferRecord record, CancellationToken ct);

    /// <summary>Optionally populate an inactive repository with available prerequisites.</summary>
    ValueTask SeedRepositoryAsync(ThreadTransferRecord record, string worktree, CancellationToken ct) => ValueTask.CompletedTask;

    /// <summary>Adopt the staged D08 reference and worktree and open a fresh native session.
    /// Deduplicate by transfer ID and epoch. Return false only on a proven pre-delivery refusal.</summary>
    ValueTask<bool> ActivateAsync(TransferActivation activation, CancellationToken ct);
}

public sealed class WorkspaceTransferDestinationAgent(ITransferDestinationRuntime runtime, TransferSpool spool,
    GitTransferPackageImporter importer, CloneLockRegistry locks, WorktreeMutationLeaseManager leases) : ITransferDestinationAgent
{
    private sealed record Staging(DestinationReceipt Receipt, TransferPackage Package);
    private const string ReceiptFile = "prepared.json";
    private const string ActivatedFile = "activated.json";

    public async ValueTask<NoeResult<DestinationReceipt>> PrepareAsync(ThreadTransferRecord record, TransferPackage package,
        CancellationToken ct)
    {
        if (record.State != TransferState.PackageDurable || !package.Matches(record))
            return NoeResult<DestinationReceipt>.Failure(NoeErrorCode.IdempotencyConflict, "Wrong package.");
        if (!(await runtime.EnsureAwakeAsync(record, ct)).IsPlacementEligible)
            return NoeResult<DestinationReceipt>.Failure(NoeErrorCode.Conflict, "Destination is not ExecutionReady.");

        var root = spool.DestinationPath(record.TransferId);
        var worktree = Path.Combine(root, "worktree");
        await using var cloneLock = await locks.AcquireAsync(worktree, cancellationToken: ct);
        if (TransferSpool.Read<Staging>(root, ReceiptFile) is { } existing)
            return existing.Package.Matches(record) && record.MatchesReceipt(existing.Receipt.TransferId, existing.Receipt.PackageDigest)
                ? NoeResult<DestinationReceipt>.Success(existing.Receipt)
                : NoeResult<DestinationReceipt>.Failure(NoeErrorCode.IdempotencyConflict, "Conflicting staging.");
        if (File.Exists(Path.Combine(root, ActivatedFile))) throw new InvalidDataException("Already active.");

        var input = spool.PackagePath(record.TransferId);
        if (TransferSpool.Read<TransferPackage>(input, "package.json")?.Matches(record) != true)
            throw new InvalidDataException("Source manifest mismatch.");
        await using var lease = await leases.AcquireAllAsync(
            [new(worktree, record.ThreadId, record.DestinationEpoch.Value, "Thread transfer import")], cancellationToken: ct);
        TransferSpool.Reset(root);
        var digest = await TransferSpool.CopyJournalAsync(TransferSpool.Journal(input), root, package.Journal, record.FromEpoch, ct);
        if (package.Journal.ByteEnd != 0 && digest != package.Manifest.JournalRefs.Single().Digest)
            throw new InvalidDataException("Journal digest mismatch.");
        await TransferSpool.CopyAttachmentsAsync(new AttachmentCasStore(new() { DataDirectory = input }), root, package.Attachments, ct);

        await runtime.SeedRepositoryAsync(record, worktree, ct);
        bool fallback = false;
        GitImportResult result;
        try
        {
            result = await importer.ImportAsync(Path.Combine(input, "git"), worktree, package.GitManifestDigest,
                cancellationToken: ct);
        }
        catch (GitTransferException e) when (e.Error == GitTransferError.MissingPrerequisites && package.FallbackManifestDigest.HasValue)
        {
            fallback = true;
            result = await importer.ImportAsync(Path.Combine(input, "full"), worktree, package.FallbackManifestDigest.Value,
                cancellationToken: ct);
        }
        var git = result.Package.Manifest;
        if (git.TransferId != record.TransferId || git.ThreadId != record.ThreadId || git.OwnerEpoch != record.FromEpoch ||
            git.JournalGeneration != package.Journal.Generation || git.Index.Sha256 != package.Manifest.Git.IndexTreeDigest ||
            git.Worktree.Sha256 != package.Manifest.Git.WorkingTreeDigest || git.UntrackedSha256 != package.Manifest.Git.UntrackedManifestDigest ||
            (fallback && git.Prerequisites.Length != 0))
            throw new InvalidDataException("Restored Git snapshot mismatch.");
        if (result.ConflictRefs.Count != 0)
            return NoeResult<DestinationReceipt>.Failure(NoeErrorCode.Conflict, "Git branch conflicts require resolution.");

        var receipt = new DestinationReceipt(record.TransferId, package.Manifest.PackageDigest, fallback);
        TransferSpool.Publish(root, ReceiptFile, new Staging(receipt, package));
        return NoeResult<DestinationReceipt>.Success(receipt);
    }

    public ValueTask<DestinationReceipt?> LookupReceiptAsync(TransferId id, Sha256Digest digest, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        var staged = TransferSpool.Read<Staging>(spool.DestinationPath(id), ReceiptFile);
        return ValueTask.FromResult(staged != null && staged.Receipt.TransferId == id && staged.Receipt.PackageDigest == digest &&
            staged.Package.HasDigest(id, digest) ? staged.Receipt : null);
    }

    public async ValueTask<NoeResult<HandoffState>> ActivateAsync(ThreadTransferRecord committed, DestinationReceipt receipt,
        CancellationToken ct)
    {
        var root = spool.DestinationPath(committed.TransferId);
        var staged = TransferSpool.Read<Staging>(root, ReceiptFile);
        if (committed.State != TransferState.OwnershipCommitted || !committed.MatchesReceipt(receipt.TransferId, receipt.PackageDigest) ||
            staged?.Receipt != receipt || !staged.Package.Matches(committed))
            return NoeResult<HandoffState>.Failure(NoeErrorCode.IdempotencyConflict, "Staging no longer matches the commit.");
        if (TransferSpool.Read<DestinationReceipt>(root, ActivatedFile) == receipt)
            return NoeResult<HandoffState>.Success(HandoffState.Inline);
        if (!(await runtime.EnsureAwakeAsync(committed, ct)).IsPlacementEligible)
            return NoeResult<HandoffState>.Failure(NoeErrorCode.Conflict, "Destination is not ExecutionReady.");
        var activation = new TransferActivation(committed, root, Path.Combine(root, "worktree"),
            staged.Package.Journal, staged.Package.Handoff.WithState(HandoffState.Inline).Value);
        if (!await runtime.ActivateAsync(activation, ct))
            return NoeResult<HandoffState>.Success(HandoffState.ConfirmedUnsent);
        TransferSpool.Publish(root, ActivatedFile, receipt);
        return NoeResult<HandoffState>.Success(HandoffState.Inline);
    }

    public async ValueTask DiscardAsync(TransferRequest request, CancellationToken ct)
    {
        var root = spool.DestinationPath(request.TransferId);
        await using var cloneLock = await locks.AcquireAsync(Path.Combine(root, "worktree"), cancellationToken: ct);
        if (File.Exists(Path.Combine(root, ActivatedFile))) throw new InvalidOperationException("Cannot discard an active workspace.");
        TransferSpool.Delete(root);
    }
}
