using System.Text.Json;
using Noe.Git.Guards;
using Noe.Git.Runner;
using Noe.Git.Worktrees;
using Noe.Primitives;
using static Noe.Git.Transfer.GitTransferPackage;

namespace Noe.Git.Transfer;

/// <summary>Import under the caller's repository mutation lease. Supply the anchor's manifest
/// digest to authenticate the package independently of its adjacent checksum.</summary>
public sealed class GitTransferPackageImporter(GitProcessRunner runner, DirectorySync? sync = null)
{
    public async Task<GitImportResult> ImportAsync(string packageDirectory, string destinationRepository,
        Sha256Digest? expectedManifestSha256 = null, string? bareWorktreePath = null,
        TarLimits? limits = null, CancellationToken cancellationToken = default)
    {
        using var git = new TransferGit(runner, cancellationToken);
        var package = await ReadPackageAsync(git, Path.GetFullPath(packageDirectory), expectedManifestSha256, cancellationToken);
        var manifest = package.Manifest;
        var repo = Path.TrimEndingDirectorySeparator(Path.GetFullPath(destinationRepository));
        SymlinkGuard.EnsureNoEscapingSymlinks(Path.GetPathRoot(repo)!, repo);
        bool fresh = !Directory.Exists(repo) || !Directory.EnumerateFileSystemEntries(repo).Any();
        bool bare = false;
        if (!fresh)
        {
            bare = await git.OutputAsync(repo, "rev-parse", "--is-bare-repository") == "true";
            var root = await git.OutputAsync(repo, "rev-parse", bare ? "--absolute-git-dir" : "--show-toplevel");
            if (Path.GetRelativePath(root, repo) != ".") throw new IOException("Expected a repository root.");
            if (await git.OutputAsync(repo, "rev-parse", "--show-object-format") != manifest.ObjectFormat)
                throw new GitTransferException(GitTransferError.ObjectFormatMismatch, "Destination object format differs.");
        }

        var work = bare ? Path.GetFullPath(bareWorktreePath ?? repo + ".worktree") : repo;
        SymlinkGuard.EnsureNoEscapingSymlinks(Path.GetPathRoot(work)!, work);
        await git.InitializeAsync(manifest.ObjectFormat, fresh ? null : repo);
        var bundle = Path.Combine(git.Temp, Bundle);
        var tar = Path.Combine(git.Temp, Tar);
        var snapshot = await VerifyBundleAsync(git, manifest, bundle);
        var (index, entries) = await git.TreeAsync(manifest.Index.ObjectId);
        var (tree, tracked) = await git.TreeAsync(manifest.Worktree.ObjectId);
        if (index != manifest.Index || tree != manifest.Worktree)
            throw new InvalidDataException("Tree digest mismatch.");
        foreach (var link in tracked.Where(e => e.Mode == "120000"))
        {
            var target = (await git.RunAsync(git.Store, "cat-file", "blob", link.ObjectId)).RequireOutput();
            if (!HardenedTarArchive.SafePath(target, 4096)) throw new InvalidDataException("Unsafe tracked link.");
        }

        // Exercise the complete restore (including tar collisions with tracked files) in quarantine.
        await git.OutputAsync(git.Store, "read-tree", "--reset", "-u", tree.ObjectId);
        Extract(tar, git.Store, limits, cancellationToken);
        await VerifyWorktreeAsync(git, manifest, entries, git.Store, limits, cancellationToken);
        if (bare && (File.Exists(work) || Directory.Exists(work) && Directory.EnumerateFileSystemEntries(work).Any()))
            throw new GitTransferException(GitTransferError.DirtyDestination, "Bare repository needs an empty worktree path.");
        if (!fresh && !bare && (await git.OutputAsync(repo, "status", "--porcelain=v2", "-z",
            "--ignored=matching", "--untracked-files=all", "--ignore-submodules=none")).Length != 0)
            throw new GitTransferException(GitTransferError.DirtyDestination, "Destination worktree has local changes.");

        // Only now can the destination be changed.
        if (fresh)
        {
            Directory.CreateDirectory(repo);
            await git.OutputAsync(repo, "init", "--template=", "--object-format=" + manifest.ObjectFormat);
        }
        await git.OutputAsync(repo, "bundle", "unbundle", bundle);
        await InstallShallowBoundariesAsync(git, repo, manifest.ShallowBoundaries);
        if (bare)
            await git.OutputAsync(repo, "worktree", "add", "--detach", "--no-checkout", work, snapshot);

        // Use the private repository's attribute overrides so destination filters cannot transform
        // raw worktree bytes. Then replace the index alone, without checking it out.
        var indexPath = await git.OutputAsync(work, "rev-parse", "--path-format=absolute", "--git-path", "index");
        var checkout = await git.RunWithAsync(work, new()
        {
            ["GIT_DIR"] = git.GitDir, ["GIT_INDEX_FILE"] = indexPath, ["GIT_WORK_TREE"] = work
        }, "read-tree", "-m", "-u", "--no-sparse-checkout", tree.ObjectId);
        checkout.RequireOutput();
        await git.OutputAsync(work, "read-tree", index.ObjectId);
        Extract(tar, work, limits, cancellationToken);
        if (await git.IndexAsync(work) != index.ObjectId) throw new InvalidDataException("Restored index mismatch.");
        await VerifyWorktreeAsync(git, manifest, entries, work, limits, cancellationToken);
        var (head, conflicts) = await RestoreRefsAsync(git, work, manifest);
        await RestoreHeadAsync(git, work, head);
        if (bare) await RestoreHeadAsync(git, repo, head);
        if (await git.HeadAsync(work) != head) throw new InvalidDataException("Restored HEAD mismatch.");
        var barrier = sync ?? DirectorySync.Default;
        barrier.SyncTree(work, cancellationToken);
        // Linked worktrees keep the index, refs and objects outside the checkout.
        if (bare || File.Exists(Path.Combine(work, ".git")))
        {
            var common = await git.OutputAsync(work, "rev-parse", "--path-format=absolute", "--git-common-dir");
            barrier.SyncTree(common, cancellationToken);
        }
        return new(package, work, conflicts);
    }

    /// <summary>Recheck inactive staging against the sealed manifest without changing the live index or refs.</summary>
    public async Task VerifyRestoredAsync(string work, GitTransferManifest manifest, Sha256Digest expected,
        CancellationToken cancellationToken = default)
    {
        if (Sha256Digest.Compute(JsonSerializer.SerializeToUtf8Bytes(manifest, Json)) != expected)
            throw new InvalidDataException("Staged Git manifest digest mismatch.");
        SymlinkGuard.EnsureNoEscapingSymlinks(Path.GetPathRoot(work)!, Path.Combine(work, ".git"));
        if (!Directory.Exists(Path.Combine(work, ".git"))) throw new InvalidDataException("Missing staged repository.");
        using var git = new TransferGit(runner, cancellationToken);
        await git.InitializeAsync(manifest.ObjectFormat, work);
        var (index, entries) = await git.TreeAsync(await git.IndexAsync(work));
        if (index != manifest.Index || await git.HeadAsync(work) != manifest.Head ||
            manifest.Refs.Except(await git.RefsAsync(work)).Any())
            throw new InvalidDataException("Staged Git index or refs changed.");
        var untracked = TransferGit.Records(await git.OutputAsync(work, "ls-files", "-z", "--others"));
        if (!untracked.ToHashSet(StringComparer.Ordinal).SetEquals(manifest.UntrackedPaths))
            throw new InvalidDataException("Staged untracked paths changed.");
        await VerifyWorktreeAsync(git, manifest, entries, work, null, cancellationToken);
    }

    /// <summary>Validate files in an already published export before reusing it after restart.</summary>
    public static async Task VerifyExportAsync(string source, Sha256Digest expected, CancellationToken token)
    {
        var package = await ReadManifestAsync(source, expected, token);
        if (await HashAsync(Path.Combine(source, Bundle), token) != package.Manifest.BundleSha256 ||
            await HashAsync(Path.Combine(source, Tar), token) != package.Manifest.UntrackedSha256)
            throw new InvalidDataException("Exported Git content digest mismatch.");
    }

    private static async Task<GitTransferPackage> ReadManifestAsync(string source, Sha256Digest? expected, CancellationToken token)
    {
        foreach (var file in new[] { Metadata, Receipt, Bundle, Tar })
            SymlinkGuard.EnsureNoEscapingSymlinks(source, file);
        var metadata = Path.Combine(source, Metadata);
        var receipt = Path.Combine(source, Receipt);
        if (new FileInfo(metadata).Length > MaxMetadataBytes || new FileInfo(receipt).Length != 64)
            throw new InvalidDataException("Invalid transfer metadata length.");
        var bytes = await File.ReadAllBytesAsync(metadata, token);
        var digest = Sha256Digest.Compute(bytes);
        if (digest.Value != File.ReadAllText(receipt) || expected != null && digest != expected)
            throw new InvalidDataException("Manifest digest mismatch.");
        DirectorySync.Default.SyncDirectory(source);
        GitTransferManifest manifest;
        try
        {
            manifest = JsonSerializer.Deserialize<GitTransferManifest>(bytes, Json) ?? throw new JsonException();
        }
        catch (JsonException e) { throw new InvalidDataException("Invalid transfer metadata.", e); }
        if (manifest.SchemaVersion != Schema || manifest.ObjectFormat is not ("sha1" or "sha256"))
            throw new InvalidDataException("Unsupported transfer schema or object format.");

        return new(manifest, digest);
    }

    private static async Task<GitTransferPackage> ReadPackageAsync(TransferGit git, string source,
        Sha256Digest? expected, CancellationToken token)
    {
        var package = await ReadManifestAsync(source, expected, token);
        var manifest = package.Manifest;
        // Reopen only private copies after hashing, even if the transport can replace package files.
        foreach (var (file, hash) in new[] { (Bundle, manifest.BundleSha256), (Tar, manifest.UntrackedSha256) })
        {
            var path = Path.Combine(git.Temp, file);
            File.Copy(Path.Combine(source, file), path);
            if (await HashAsync(path, token) != hash) throw new InvalidDataException(file + " digest mismatch.");
        }
        return package;
    }

    private static async Task<string> VerifyBundleAsync(TransferGit git, GitTransferManifest manifest, string bundle)
    {
        void CheckId(string id)
        {
            GitArgGuard.RequireObjectId(id, nameof(manifest));
            if (id.Length != (manifest.ObjectFormat == "sha1" ? 40 : 64))
                throw new InvalidDataException("Object format mismatch.");
        }

        CheckId(manifest.Index.ObjectId);
        CheckId(manifest.Worktree.ObjectId);
        if (manifest.Head.Commit is { } commit) CheckId(commit);
        if (!GitTransferPackageExporter.ReadPrerequisites(bundle).SequenceEqual(manifest.Prerequisites))
            throw new InvalidDataException("Prerequisites differ from bundle.");
        foreach (var id in manifest.Prerequisites)
        {
            CheckId(id);
            if ((await git.RunAsync(git.Store, "cat-file", "-e", id + "^{commit}")).ExitCode != 0)
                throw new GitTransferException(GitTransferError.MissingPrerequisites, "Missing prerequisite " + id);
        }
        var verify = await git.RunAsync(git.Store, "bundle", "verify", bundle);
        if (verify.ExitCode != 0 && manifest.Prerequisites.Length > 0)
            throw new GitTransferException(GitTransferError.MissingPrerequisites, "Incomplete prerequisite history.");
        verify.RequireOutput();
        foreach (var id in manifest.ShallowBoundaries) CheckId(id);
        if (manifest.ShallowBoundaries.Length != 0)
            File.WriteAllLines(Path.Combine(git.GitDir, "shallow"), manifest.ShallowBoundaries);
        var listing = await git.OutputAsync(git.Store, "bundle", "unbundle", bundle);
        var snapshot = listing.Split('\n').Single(l => l.EndsWith(" refs/transfer/snapshot", StringComparison.Ordinal)).Split(' ')[0];
        CheckId(snapshot);
        if (await git.OutputAsync(git.Store, "rev-parse", snapshot + "^{tree}") != manifest.Worktree.ObjectId ||
            await git.OutputAsync(git.Store, "rev-parse", snapshot + "~1^{tree}") != manifest.Index.ObjectId ||
            await git.OptionalAsync(git.Store, "rev-parse", "-q", "--verify", snapshot + "~2") != manifest.Head.Commit)
            throw new InvalidDataException("Snapshot does not match manifest.");

        var names = new HashSet<string>(StringComparer.Ordinal);
        foreach (var item in manifest.Refs)
        {
            CheckId(item.ObjectId);
            if (!names.Add(item.Name) || !(item.Name.StartsWith("refs/heads/", StringComparison.Ordinal) ||
                item.Name.StartsWith("refs/noe/", StringComparison.Ordinal)))
                throw new InvalidDataException("Unexpected transfer ref.");
            // Ask Git to validate the complete namespace in quarantine. This also rejects
            // file/directory ref collisions and non-commit objects masquerading as branches.
            if ((await git.RunAsync(git.Store, "update-ref", "--no-deref", item.Name, item.ObjectId)).ExitCode != 0)
                throw new InvalidDataException("Invalid transfer ref or missing object.");
        }
        if (manifest.Head.RefName is { } branch)
        {
            if (!branch.StartsWith("refs/heads/", StringComparison.Ordinal) ||
                manifest.Refs.SingleOrDefault(r => r.Name == branch)?.ObjectId != manifest.Head.Commit)
                throw new InvalidDataException("Branch tip mismatch.");
            await git.OutputAsync(git.Store, "check-ref-format", branch);
        }
        else if (manifest.Head.Commit == null) throw new InvalidDataException("Missing HEAD.");
        return snapshot;
    }

    private static void Extract(string archive, string root, TarLimits? limits, CancellationToken token)
    {
        using var input = File.OpenRead(archive);
        HardenedTarArchive.Extract(input, root, limits, cancellationToken: token);
    }

    private static async Task VerifyWorktreeAsync(TransferGit git, GitTransferManifest manifest,
        TreeEntry[] entries, string work, TarLimits? limits, CancellationToken token)
    {
        var id = await git.WorktreeAsync(work, manifest.Index.ObjectId, entries);
        if (id != manifest.Worktree.ObjectId) throw new InvalidDataException("Restored worktree mismatch.");
        var tar = Path.Combine(git.Temp, "verify.tar");
        using (var output = File.Create(tar))
            HardenedTarArchive.Create(output, work, manifest.UntrackedPaths, limits, cancellationToken: token);
        if (await HashAsync(tar, token) != manifest.UntrackedSha256)
            throw new InvalidDataException("Restored untracked files mismatch.");
    }

    private static async Task InstallShallowBoundariesAsync(TransferGit git, string repo, string[] boundaries)
    {
        if (boundaries.Length == 0) return;
        var path = await git.OutputAsync(repo, "rev-parse", "--path-format=absolute", "--git-path", "shallow");
        var existing = File.Exists(path) ? File.ReadAllLines(path).ToHashSet(StringComparer.Ordinal) : [];
        var missing = new List<string>();
        foreach (var id in boundaries)
            if (!existing.Contains(id) && (await git.RunAsync(repo, "cat-file", "-e", id + "^{commit}")).ExitCode == 0 &&
                (await git.RunAsync(repo, "cat-file", "-e", id + "^")).ExitCode != 0) missing.Add(id);
        if (missing.Count > 0) File.AppendAllLines(path, missing);
    }

    private static async Task<(GitTransferHead, List<string>)> RestoreRefsAsync(TransferGit git,
        string work, GitTransferManifest manifest)
    {
        var current = (await git.RefsAsync(work)).ToDictionary(r => r.Name, r => r.ObjectId);
        var head = manifest.Head;
        var conflicts = new List<string>();
        var occupied = new HashSet<string>(StringComparer.Ordinal);
        bool other = false;
        foreach (var field in TransferGit.Records(await git.OutputAsync(work, "worktree", "list", "--porcelain", "-z")))
        {
            if (field.StartsWith("worktree ", StringComparison.Ordinal)) other = Path.GetRelativePath(work, field[9..]) != ".";
            if (other && field.StartsWith("branch ", StringComparison.Ordinal)) occupied.Add(field[7..]);
        }
        foreach (var item in manifest.Refs)
        {
            var name = item.Name;
            var old = current.GetValueOrDefault(name);
            if (occupied.Contains(name) && (old != item.ObjectId || head.RefName == name) ||
                old != null && old != item.ObjectId &&
                (await git.RunAsync(work, "merge-base", "--is-ancestor", old, item.ObjectId)).ExitCode != 0)
            {
                // Checkpoint refs can point directly to trees. Git rejects trees under refs/heads.
                var prefix = name.StartsWith("refs/heads/", StringComparison.Ordinal)
                    ? "refs/heads/noe/conflict/" : "refs/noe/conflict/";
                name = prefix + GitTransferKey(manifest) + "/" + name[5..];
                conflicts.Add(name);
                if (head.RefName == item.Name) head = head with { RefName = name };
                old = null;
            }
            if (old != item.ObjectId)
                await git.OutputAsync(work, "update-ref", "--no-deref", name, item.ObjectId,
                    old ?? new string('0', item.ObjectId.Length));
        }
        if (head.Commit == null && current.ContainsKey(head.RefName!))
        {
            var name = "refs/heads/noe/conflict/" + GitTransferKey(manifest) + "/unborn";
            conflicts.Add(name);
            head = head with { RefName = name };
        }
        return (head, conflicts);
    }

    private static string GitTransferKey(GitTransferManifest manifest) =>
        Sha256Digest.Compute(manifest.TransferId.Value).Value[..16];

    private static async Task RestoreHeadAsync(TransferGit git, string repo, GitTransferHead head)
    {
        if (head.RefName != null) await git.OutputAsync(repo, "symbolic-ref", "HEAD", head.RefName);
        else await git.OutputAsync(repo, "update-ref", "--no-deref", "HEAD", head.Commit!);
    }
}
