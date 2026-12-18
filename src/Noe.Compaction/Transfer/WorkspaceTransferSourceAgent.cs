using System.Security.Cryptography;
using System.Text.Json;
using Noe.Compaction.Handoff;
using Noe.Contracts.Providers;
using Noe.Data.Journals;
using Noe.Git.Guards;
using Noe.Git.Transfer;
using Noe.Git.Worktrees;
using Noe.Primitives;
using Noe.Primitives.Serialization;

namespace Noe.Compaction.Transfer;

public sealed record FrozenWorkspace(string Repository, JournalGeneration Generation,
    IReadOnlyList<ContextHandoff> History, HandoffTurn FirstTurn, IReadOnlyList<string> DestinationBaseCommits,
    IReadOnlyList<Sha256Digest> Attachments);

/// <summary>Host integration for the admission gate and K01 cancellation. Freeze must
/// compare the current owner and reject running children unless carried as branches.
/// Drain waits for active turns, child branches, checkpoints and journal writers.</summary>
public interface ITransferSourceRuntime
{
    ValueTask<NoeResult<bool>> FreezeAdmissionAsync(TransferRequest request, CancellationToken ct);
    ValueTask CancelCompactionAsync(ThreadId threadId, OwnerEpoch epoch, CancellationToken ct);
    ValueTask DrainAsync(TransferRequest request, CancellationToken ct);
    ValueTask<FrozenWorkspace> SnapshotAsync(TransferRequest request, CancellationToken ct);
    ValueTask UnfreezeAsync(TransferRequest request, CancellationToken ct);
    ValueTask RetireAsync(ThreadTransferRecord committed, OwnerEpoch higherEpoch, CancellationToken ct);
}

/// <summary>Private, transfer-scoped spool shared by local agents or mounted by the transport.
/// No caller-provided identifier is used directly as a filesystem path.</summary>
public sealed class TransferSpool(string root)
{
    private readonly string _root = Path.GetFullPath(root);

    public string PackagePath(TransferId id) => Resolve("packages", id);
    public string DestinationPath(TransferId id) => Resolve("destinations", id);

    private string Resolve(string area, TransferId id)
    {
        var path = Path.Combine(_root, area, Sha256Digest.Compute(id.Value).Value);
        SymlinkGuard.EnsureNoEscapingSymlinks(Path.GetPathRoot(path)!, path);
        return path;
    }

    internal static void Reset(string path)
    {
        Delete(path);
        if (OperatingSystem.IsWindows()) Directory.CreateDirectory(path);
        else Directory.CreateDirectory(path, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
    }

    internal static void Delete(string path)
    {
        if (Directory.Exists(path)) Directory.Delete(path, recursive: true);
    }

    internal static void Publish<T>(string directory, string name, T value)
    {
        var path = Path.Combine(directory, name);
        using (var stream = File.Create(path + ".tmp"))
        {
            JsonSerializer.Serialize(stream, value, NoeJsonConventions.Options);
            stream.Flush(flushToDisk: true);
        }
        File.Move(path + ".tmp", path, overwrite: true);
    }

    internal static T? Read<T>(string directory, string name) where T : class
    {
        var path = Path.Combine(directory, name);
        SymlinkGuard.EnsureNoEscapingSymlinks(directory, path);
        if (!File.Exists(path)) return null;
        using var stream = File.OpenRead(path);
        return JsonSerializer.Deserialize<T>(stream, NoeJsonConventions.Options) ?? throw new InvalidDataException("Invalid staging record.");
    }

    internal static ThreadJournalStore Journal(string root) =>
        new(new() { DataDirectory = root }, new InMemoryJournalReferenceStore());

    internal static async Task<Sha256Digest> CopyJournalAsync(ThreadJournalStore source, string target,
        JournalReference frozen, OwnerEpoch epoch, CancellationToken ct)
    {
        var staged = Journal(target);
        using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        JournalReference? tip = null;
        long offset = 0;
        while (offset < frozen.ByteEnd)
        {
            var chunk = await source.ReadChunkAsync(frozen.ThreadId, frozen.Generation, offset,
                JournalStorageOptions.DefaultMaxFrameLineBytes + 1, frozen.ByteEnd, alignToFrameBoundary: true, ct: ct);
            hash.AppendData(chunk.Bytes.Span);
            var append = await staged.AppendVerifiedFramesAsync(frozen.ThreadId, frozen.Generation, offset,
                chunk.Bytes, chunk.ChunkDigest, maxAllowedEpoch: epoch, ct: ct);
            tip = append.Reference;
            offset = chunk.NextOffset;
        }
        if (frozen.ByteEnd != 0 && tip != frozen) throw new InvalidDataException("Journal tip mismatch.");
        return new(Convert.ToHexStringLower(hash.GetHashAndReset()));
    }

    internal static async Task CopyAttachmentsAsync(AttachmentCasStore source, string target,
        IReadOnlyList<Sha256Digest> attachments, CancellationToken ct)
    {
        var staged = new AttachmentCasStore(new() { DataDirectory = target });
        foreach (var digest in attachments)
        {
            await using var data = await source.OpenReadAsync(digest, ct);
            if ((await staged.StageAsync(data, ct: ct)).Digest != digest)
                throw new InvalidDataException("Attachment digest mismatch.");
        }
    }
}

public sealed class WorkspaceTransferSourceAgent(ITransferSourceRuntime runtime, TransferSpool spool,
    ThreadJournalStore journals, IJournalReferenceStore references, AttachmentCasStore attachments,
    GitTransferPackageExporter exporter, WorktreeMutationLeaseManager leases, TimeProvider clock) : ITransferSourceAgent
{
    public async ValueTask<NoeResult<JournalReference>> FreezeAsync(TransferRequest request, CancellationToken ct)
    {
        var gate = await runtime.FreezeAdmissionAsync(request, ct);
        if (!gate.IsSuccess) return NoeResult<JournalReference>.Failure(gate.Error);
        if (!gate.Value) return NoeResult<JournalReference>.Failure(NoeErrorCode.Conflict, "Source admission still open.");
        await runtime.CancelCompactionAsync(request.ThreadId, request.FromEpoch, ct);
        await runtime.DrainAsync(request, ct);
        var workspace = await runtime.SnapshotAsync(request, ct);
        // D08 flushes to disk before publishing a reference. Never include an uncommitted tail.
        var tip = await references.GetReferenceAsync(request.ThreadId, workspace.Generation, ct) ??
            new JournalReference(request.ThreadId, workspace.Generation, 0, 0, JournalFrame.GenesisPrevSha256);
        var file = new FileInfo(journals.GetJournalPath(request.ThreadId, workspace.Generation));
        if ((file.Exists ? file.Length : 0) != tip.ByteEnd)
            return NoeResult<JournalReference>.Failure(NoeErrorCode.Conflict, "Journal recovery required before transfer.");
        return NoeResult<JournalReference>.Success(tip);
    }

    public async ValueTask<TransferPackage> ExportAsync(TransferRequest request, JournalReference frozen, CancellationToken ct)
    {
        var path = spool.PackagePath(request.TransferId);
        if (TransferSpool.Read<TransferPackage>(path, "package.json") is { } prior) return prior;
        var workspace = await runtime.SnapshotAsync(request, ct);
        if (workspace.Generation != frozen.Generation) throw new InvalidDataException("Journal generation changed.");
        await using var lease = await leases.AcquireAllAsync(
            [new(workspace.Repository, request.ThreadId, request.FromEpoch.Value, "Thread transfer export")],
            cancellationToken: ct);
        TransferSpool.Reset(path);
        var options = new GitTransferOptions(request.TransferId, request.ThreadId, frozen.Generation, request.FromEpoch)
            { DestinationBaseCommits = workspace.DestinationBaseCommits };
        var git = await exporter.ExportAsync(workspace.Repository, Path.Combine(path, "git"), options, ct);
        var m = git.Manifest;
        Sha256Digest? fallback = null;
        if (m.Prerequisites.Length != 0)
        {
            var full = await exporter.ExportAsync(workspace.Repository, Path.Combine(path, "full"), options with { SelfContained = true }, ct);
            var comparable = full.Manifest with { BundleSha256 = m.BundleSha256, Prerequisites = m.Prerequisites };
            if (full.Manifest.Prerequisites.Length != 0 ||
                JsonSerializer.Serialize(comparable, NoeJsonConventions.Options) != JsonSerializer.Serialize(m, NoeJsonConventions.Options))
                throw new InvalidDataException("Worktree changed during fallback export.");
            fallback = full.ManifestSha256;
        }
        var bundle = new GitTransferBundle(m.BundleSha256, new FileInfo(Path.Combine(path, "git", "repository.bundle")).Length,
            m.Prerequisites.Length == 0, m.Head.Commit is { } head ? new GitRevision(head) : null, m.Head.RefName,
            m.Head.RefName == null && m.Head.Commit != null, m.Index.Sha256, m.Worktree.Sha256, m.UntrackedSha256,
            m.Refs.Select(r => new CarriedGitRef(r.Name, new(r.ObjectId))).ToArray(), m.ShallowBoundaries.Length != 0,
            m.CheckpointGaps.Any(g => g.Reason == "LfsPointer"));
        var digest = await TransferSpool.CopyJournalAsync(journals, path, frozen, request.FromEpoch, ct);
        await TransferSpool.CopyAttachmentsAsync(attachments, path, workspace.Attachments, ct);

        var turn = workspace.FirstTurn with { MeasuredUsage = null, NativeContextEstimate = 0 };
        var budget = new HandoffBudgetCalculator().Calculate(turn);
        var history = HandoffHistorySelector.Select(workspace.History, budget);
        var now = clock.GetUtcNow();
        var handoff = new ContextHandoffPackage(request.ThreadId, request.FromEpoch.Next(), HandoffState.Pending,
            history.InlinePrefix, budget, history.Omitted.Select(i => i.ItemId).ToArray(), null, null, now);
        var package = TransferPackage.Create(request, frozen, digest, bundle, git.ManifestSha256, fallback,
            handoff, workspace.Attachments, now);
        TransferSpool.Publish(path, "package.json", package);
        return package;
    }

    public async ValueTask UnfreezeAsync(TransferRequest request, CancellationToken ct)
    {
        await runtime.UnfreezeAsync(request, ct);
        TransferSpool.Delete(spool.PackagePath(request.TransferId));
    }

    public async ValueTask RetireAsync(ThreadTransferRecord committed, CancellationToken ct)
    {
        if (committed.State != TransferState.DestinationActivated) throw new InvalidOperationException("Destination inactive.");
        await runtime.RetireAsync(committed, committed.DestinationEpoch, ct);
        TransferSpool.Delete(spool.PackagePath(committed.TransferId));
    }
}
