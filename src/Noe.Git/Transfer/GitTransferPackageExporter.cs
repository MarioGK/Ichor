using System.Text.Json;
using Noe.Git.Guards;
using Noe.Git.Runner;
using Noe.Git.Worktrees;
using Noe.Primitives;
using static Noe.Git.Transfer.GitTransferPackage;

namespace Noe.Git.Transfer;

/// <summary>Export a frozen worktree into a new or empty directory outside the source repository.</summary>
public sealed class GitTransferPackageExporter(GitProcessRunner runner, DirectorySync? sync = null)
{
    public async Task<GitTransferPackage> ExportAsync(string repository, string packageDirectory,
        GitTransferOptions options, CancellationToken cancellationToken = default)
    {
        options.Limits.Validate();
        using var git = new TransferGit(runner, cancellationToken);
        var root = await git.OutputAsync(repository, "rev-parse", "--show-toplevel");
        var output = Path.GetFullPath(packageDirectory);
        SymlinkGuard.EnsureNoEscapingSymlinks(Path.GetPathRoot(output)!, output);
        var relative = Path.GetRelativePath(root, output);
        if (!Path.IsPathRooted(relative) && !relative.StartsWith(".." + Path.DirectorySeparatorChar, StringComparison.Ordinal))
            throw new ArgumentException("The package directory must be outside the worktree.", nameof(packageDirectory));
        if (Directory.Exists(output) && Directory.EnumerateFileSystemEntries(output).Any())
            throw new IOException("Package directory must be empty.");

        var format = await git.OutputAsync(root, "rev-parse", "--show-object-format");
        await git.InitializeAsync(format, root);
        string[] shallow = [];
        if (await git.OutputAsync(root, "rev-parse", "--is-shallow-repository") == "true")
        {
            var file = await git.OutputAsync(root, "rev-parse", "--path-format=absolute", "--git-path", "shallow");
            shallow = File.ReadAllLines(file).Order(StringComparer.Ordinal).ToArray();
            File.WriteAllLines(Path.Combine(git.GitDir, "shallow"), shallow);
        }

        var head = await git.HeadAsync(root);
        var refs = await git.RefsAsync(root);
        foreach (var item in refs)
            await git.OutputAsync(git.Store, "update-ref", item.Name, item.ObjectId);
        var (index, entries) = await git.TreeAsync(await git.IndexAsync(root));
        var scan = new TransferScan(git, root, options, cancellationToken);
        await scan.ScanAsync(entries);
        var modules = await scan.SubmodulesAsync(entries);
        var workId = await git.WorktreeAsync(root, index.ObjectId, entries, scan.Omitted, scan.KeepIndex);
        var (worktree, _) = await git.TreeAsync(workId);

        // A synthetic pair of commits makes both trees reachable even on an unborn branch or
        // detached HEAD. The private ref is only for transport and never published at destination.
        string[] parent = head.Commit == null ? [] : ["-p", head.Commit];
        var staged = await git.OutputAsync(git.Store, ["commit-tree", index.ObjectId, "-m", "Index", .. parent]);
        var snapshot = await git.OutputAsync(git.Store, "commit-tree", workId, "-p", staged, "-m", "Worktree");
        await git.OutputAsync(git.Store, "update-ref", "refs/transfer/snapshot", snapshot);

        var bundle = Path.Combine(git.Temp, Bundle);
        var prerequisites = await CreateBundleAsync(git, bundle, options);
        var tar = Path.Combine(git.Temp, Tar);
        var files = scan.Files;
        using (var stream = File.Create(tar))
            HardenedTarArchive.Create(stream, root, files, options.Limits, cancellationToken: cancellationToken);

        var manifest = new GitTransferManifest(Schema, options.TransferId, options.ThreadId, options.JournalGeneration,
            options.OwnerEpoch, format, head, index, worktree, refs, prerequisites, shallow, modules, scan.Gaps, files,
            options.IncludeIgnored, await HashAsync(bundle, cancellationToken), await HashAsync(tar, cancellationToken));
        var bytes = JsonSerializer.SerializeToUtf8Bytes(manifest, Json);
        if (bytes.Length > MaxMetadataBytes) throw new InvalidDataException("Transfer manifest too large.");
        var digest = Sha256Digest.Compute(bytes);
        if (OperatingSystem.IsWindows()) Directory.CreateDirectory(output);
        else Directory.CreateDirectory(output, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
        File.Copy(bundle, Path.Combine(output, Bundle));
        File.Copy(tar, Path.Combine(output, Tar));
        File.WriteAllBytes(Path.Combine(output, Metadata), bytes);
        var barrier = sync ?? DirectorySync.Default;
        barrier.SyncTree(output, cancellationToken);
        barrier.Publish(Path.Combine(output, Receipt),
            stream => stream.Write(System.Text.Encoding.ASCII.GetBytes(digest.Value)));
        return new(manifest, digest);
    }

    private static async Task<string[]> CreateBundleAsync(TransferGit git, string bundle, GitTransferOptions options)
    {
        var exclusions = new List<string>();
        if (!options.SelfContained)
        {
            foreach (var id in options.DestinationBaseCommits.Distinct().Order(StringComparer.Ordinal))
            {
                GitArgGuard.RequireObjectId(id, nameof(options.DestinationBaseCommits));
                if ((await git.RunAsync(git.Store, "cat-file", "-e", id + "^{commit}")).ExitCode != 0)
                {
                    exclusions.Clear();
                    break;
                }
                exclusions.Add("^" + id);
            }
        }
        await git.OutputAsync(git.Store, ["bundle", "create", bundle, "--all", .. exclusions]);
        if (exclusions.Count > 0 && options.DestinationRepository is { } destination &&
            (!Directory.Exists(destination) || !Directory.EnumerateFileSystemEntries(destination).Any() ||
             (await git.RunAsync(destination, "bundle", "verify", bundle)).ExitCode != 0))
        {
            File.Delete(bundle);
            await git.OutputAsync(git.Store, "bundle", "create", bundle, "--all");
        }
        // Git records the actual revision walk boundary, which can differ from the exclusions.
        return ReadPrerequisites(bundle);
    }

    internal static string[] ReadPrerequisites(string bundle)
    {
        var ids = new List<string>();
        using var reader = File.OpenText(bundle);
        while (reader.ReadLine() is { Length: > 0 } line)
        {
            if (!line.StartsWith('-')) continue;
            var id = line[1..].Split(' ', 2)[0];
            GitArgGuard.RequireObjectId(id, nameof(bundle));
            ids.Add(id);
        }
        return ids.Order(StringComparer.Ordinal).ToArray();
    }
}
