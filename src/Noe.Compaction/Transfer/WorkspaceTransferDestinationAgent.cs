using Noe.Contracts.Providers;
using Noe.Contracts.Sandboxes;
using Noe.Data.Journals;
using Noe.Git.Transfer;
using Noe.Git.Worktrees;
using Noe.Primitives;

namespace Noe.Compaction.Transfer;

public sealed record TransferActivation(TransferFence Fence, string DataDirectory,
    string Worktree, JournalReference Journal, ContextHandoffPackage Handoff)
{
    public ThreadTransferRecord Ownership => Fence.Record;
}

public interface ITransferDestinationRuntime
{
    /// <summary>Wake if needed, authenticate, synchronize and probe the guest.</summary>
    ValueTask<GuestReadiness> EnsureAwakeAsync(TransferFence fence, CancellationToken ct);

    /// <summary>Optionally populate an inactive repository with available prerequisites.</summary>
    ValueTask SeedRepositoryAsync(TransferFence fence, string worktree, CancellationToken ct) => ValueTask.CompletedTask;

    /// <summary>True only for a durable adoption and completed handoff with this exact identity.
    /// The runtime must record it before allowing changes to the adopted workspace.</summary>
    ValueTask<bool> IsActivatedAsync(TransferId id, OwnerEpoch epoch, Sha256Digest packageDigest, CancellationToken ct);

    /// <summary>Adopt the staged D08 reference and worktree and open a fresh native session.
    /// Deduplicate by transfer ID and epoch. Return false only on a proven pre-delivery refusal.</summary>
    ValueTask<bool> ActivateAsync(TransferActivation activation, CancellationToken ct);
}

public sealed class WorkspaceTransferDestinationAgent(ITransferDestinationRuntime runtime, TransferSpool spool,
    GitTransferPackageImporter importer, CloneLockRegistry locks, WorktreeMutationLeaseManager leases) : ITransferDestinationAgent
{
    private sealed record Staging(DestinationReceipt Receipt, TransferPackage Package, GitTransferManifest Git);
    private const string ReceiptFile = "prepared.json";
    private const string ActivatedFile = "activated.json";

    public async ValueTask<NoeResult<DestinationReceipt>> PrepareAsync(TransferFence fence, TransferPackage package,
        CancellationToken ct)
    {
        var record = fence.Record;
        if (record.State != TransferState.PackageDurable || !package.Matches(record))
            return NoeResult<DestinationReceipt>.Failure(NoeErrorCode.IdempotencyConflict, "Wrong package.");
        await fence.RequireCurrentAsync(ct);
        if (!(await runtime.EnsureAwakeAsync(fence, ct)).IsPlacementEligible)
            return NoeResult<DestinationReceipt>.Failure(NoeErrorCode.Conflict, "Destination is not ExecutionReady.");

        var root = spool.DestinationPath(record.TransferId);
        var worktree = Path.Combine(root, "worktree");
        await using var cloneLock = await locks.AcquireAsync(worktree, cancellationToken: ct);
        if (spool.Read<Staging>(root, ReceiptFile) is { } existing)
            return existing.Package.Matches(record) && record.MatchesReceipt(existing.Receipt.TransferId, existing.Receipt.PackageDigest)
                && await VerifyStagingAsync(root, existing, ct)
                ? NoeResult<DestinationReceipt>.Success(existing.Receipt)
                : NoeResult<DestinationReceipt>.Failure(NoeErrorCode.IdempotencyConflict, "Conflicting staging.");
        if (File.Exists(Path.Combine(root, ActivatedFile))) throw new InvalidDataException("Already active.");

        var input = spool.PackagePath(record.TransferId);
        if (spool.Read<TransferPackage>(input, "package.json")?.Matches(record) != true)
            throw new InvalidDataException("Source manifest mismatch.");
        await using var lease = await leases.AcquireAllAsync(
            [new(worktree, record.ThreadId, record.DestinationEpoch.Value, "Thread transfer import")], cancellationToken: ct);
        await fence.RequireCurrentAsync(ct);
        TransferSpool.Reset(root);
        var digest = await TransferSpool.CopyJournalAsync(TransferSpool.Journal(input), root, package.Journal, record.FromEpoch, ct);
        if (package.Journal.ByteEnd != 0 && digest != package.Manifest.JournalRefs.Single().Digest)
            throw new InvalidDataException("Journal digest mismatch.");
        await TransferSpool.CopyAttachmentsAsync(new AttachmentCasStore(new() { DataDirectory = input }), root, package.Attachments, ct);

        await fence.RequireCurrentAsync(ct);
        await runtime.SeedRepositoryAsync(fence, worktree, ct);
        await fence.RequireCurrentAsync(ct);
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
        spool.SyncData(root, package, ct);
        await fence.RequireCurrentAsync(ct);
        spool.Publish(root, ReceiptFile, new Staging(receipt, package, git));
        return NoeResult<DestinationReceipt>.Success(receipt);
    }

    public async ValueTask<DestinationReceipt?> LookupReceiptAsync(TransferId id, Sha256Digest digest, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        var root = spool.DestinationPath(id);
        var staged = spool.Read<Staging>(root, ReceiptFile);
        if (staged == null || staged.Receipt.TransferId != id || staged.Receipt.PackageDigest != digest ||
            !staged.Package.HasDigest(id, digest)) return null;
        if (await FindActivationAsync(root, staged, ct) is { } active)
            return active == staged.Receipt ? active : null;
        return await VerifyStagingAsync(root, staged, ct) ? staged.Receipt : null;
    }

    private async ValueTask<DestinationReceipt?> FindActivationAsync(string root, Staging staged, CancellationToken ct)
    {
        if (spool.Read<DestinationReceipt>(root, ActivatedFile) is { } active) return active;
        // The runtime may have started normal turns before the activation reply or
        // marker survived. Consult its durable decision before inspecting inactive bytes.
        var receipt = staged.Receipt;
        if (!await runtime.IsActivatedAsync(receipt.TransferId, staged.Package.Manifest.SourceEpoch.Next(),
            receipt.PackageDigest, ct)) return null;
        spool.Publish(root, ActivatedFile, receipt);
        return receipt;
    }

    private async Task<bool> VerifyStagingAsync(string root, Staging staged, CancellationToken ct)
    {
        var expected = staged.Receipt.UsedFallback ? staged.Package.FallbackManifestDigest : staged.Package.GitManifestDigest;
        if (expected == null || staged.Git == null) return false;
        try
        {
            await TransferSpool.VerifyDataAsync(root, staged.Package, ct);
            await importer.VerifyRestoredAsync(Path.Combine(root, "worktree"), staged.Git, expected.Value, ct);
            return true;
        }
        catch (Exception e) when (e is IOException or InvalidDataException or UnauthorizedAccessException or InvalidOperationException)
        {
            return false;
        }
    }

    public async ValueTask<NoeResult<HandoffState>> ActivateAsync(TransferFence fence, DestinationReceipt receipt,
        CancellationToken ct)
    {
        var committed = fence.Record;
        var root = spool.DestinationPath(committed.TransferId);
        var staged = spool.Read<Staging>(root, ReceiptFile);
        if (committed.State != TransferState.OwnershipCommitted || !committed.MatchesReceipt(receipt.TransferId, receipt.PackageDigest) ||
            staged?.Receipt != receipt || !staged.Package.Matches(committed))
            return NoeResult<HandoffState>.Failure(NoeErrorCode.IdempotencyConflict, "Staging no longer matches the commit.");
        await fence.RequireCurrentAsync(ct);
        if (await FindActivationAsync(root, staged, ct) is { } active)
            return active == receipt ? NoeResult<HandoffState>.Success(HandoffState.Inline)
                : NoeResult<HandoffState>.Failure(NoeErrorCode.IdempotencyConflict, "Conflicting activation.");
        if (!(await runtime.EnsureAwakeAsync(fence, ct)).IsPlacementEligible)
            return NoeResult<HandoffState>.Failure(NoeErrorCode.Conflict, "Destination is not ExecutionReady.");
        if (!await VerifyStagingAsync(root, staged, ct))
            return NoeResult<HandoffState>.Failure(NoeErrorCode.ValidationFailed, "Staged content changed.");
        var activation = new TransferActivation(fence, root, Path.Combine(root, "worktree"),
            staged.Package.Journal, staged.Package.Handoff.WithState(HandoffState.Inline).Value);
        await fence.RequireCurrentAsync(ct);
        if (!await runtime.ActivateAsync(activation, ct))
            return NoeResult<HandoffState>.Success(HandoffState.ConfirmedUnsent);
        await fence.RequireCurrentAsync(ct);
        spool.Publish(root, ActivatedFile, receipt);
        return NoeResult<HandoffState>.Success(HandoffState.Inline);
    }

    public async ValueTask DiscardAsync(TransferFence fence, CancellationToken ct)
    {
        var root = spool.DestinationPath(fence.TransferId);
        await using var cloneLock = await locks.AcquireAsync(Path.Combine(root, "worktree"), cancellationToken: ct);
        if (File.Exists(Path.Combine(root, ActivatedFile))) throw new InvalidOperationException("Cannot discard an active workspace.");
        await fence.RequireCleanupAsync(ct);
        TransferSpool.Delete(root, spool.Sync);
    }
}
