using System.Formats.Tar;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using Noe.Web.Blazor.Adapters;
using Noe.Web.Features.Projects;

namespace Noe.Host.Agents.Servers;

/// <summary>What the coordinator knows about a project's files. It is sent when a server opens them.</summary>
/// <param name="Epoch">Changes each time the project moves to a server. Files from another epoch are out of date.</param>
internal sealed record CheckoutRequest(string Epoch, IReadOnlyList<CheckoutSource> Repositories);

/// <param name="Folder">The name of its folder. The first repository is the working directory.</param>
/// <param name="Import">The coordinator still has the folder from before and sends it once.</param>
internal sealed record CheckoutSource(string Id, string Folder, string Branch, string? Remote = null, bool Import = false,
    RepositoryCopy? Copy = null);

/// <summary>One repository with its unfinished work, as it can be built again on another server.</summary>
/// <param name="Head">A branch such as <c>refs/heads/main</c>, or a commit.</param>
/// <param name="Refs">Every ref with its object, or <c>ref: </c> and the ref it points to.</param>
/// <param name="Files">The tree of the files in the folder, also the new and the small ignored ones.</param>
/// <param name="Staged">The tree of the index.</param>
/// <param name="Config">Remotes, branches and the author.</param>
/// <param name="Shallow">The commits at which a shallow history ends.</param>
/// <param name="Packs">The files with its objects, oldest first. When a server saves, only the new one.</param>
internal sealed record RepositoryCopy(string Id, string Head, IReadOnlyDictionary<string, string> Refs, string Files, string Staged,
    IReadOnlyList<KeyValuePair<string, string>> Config, string? Shallow, IReadOnlyList<string> Packs)
{
    /// <summary>Replaces all earlier packs.</summary>
    public bool Full { get; init; }
}

/// <summary>The project's files cannot be opened here. The message says why.</summary>
internal sealed class CheckoutException(string message) : Exception(message);

/// <summary>
/// The project files on a server. Each project has one checkout, on one server at a time, and all its threads work in it.
/// The coordinator only keeps a copy, which is brought up to date after each step that changes files. When this server is
/// lost, another one builds the checkout from that copy. An older checkout is set aside then and never deleted.
/// </summary>
internal sealed partial class WorkerCheckouts(string folder, ILogger? logger = null)
{
    internal const int ChunkBytes = 4 * 1024 * 1024;
    internal static readonly TimeSpan LockPatience = TimeSpan.FromMinutes(30);

    private string Root => Path.Combine(folder, "projects");

    /// <summary>Unfinished downloads and builds.</summary>
    internal string Partial => Path.Combine(Root, ".partial");

    /// <summary>What this server knows about a checkout. It lies next to the repositories.</summary>
    internal sealed record Note(string Epoch, Dictionary<string, SavedRepository> Repositories);

    /// <param name="Known">Objects that the coordinator has, with everything they refer to.</param>
    /// <param name="State">The id of the last saved state.</param>
    internal sealed record SavedRepository(string Folder, string[] Known, string State)
    {
        /// <summary>The coordinator asked for one pack in place of many.</summary>
        public bool Full { get; init; }
    }

    public static bool Available { get; } = HasGit();

    private static bool HasGit()
    {
        try { return NoeGitCli.RunAsync(Path.GetTempPath(), ["--version"], TimeSpan.FromSeconds(20), CancellationToken.None).GetAwaiter().GetResult().Ok; }
        catch (Exception ex) when (ex is System.ComponentModel.Win32Exception or InvalidOperationException) { return false; }
    }

    internal Task<IDisposable> LockAsync(string project, TimeSpan patience, CancellationToken ct) =>
        MachineLock.AcquireAsync(Path.Combine(Root, project + ".lock"), patience, ct);

    private static bool IsHere(string root, Note note, CheckoutSource source) =>
        note.Repositories.TryGetValue(source.Id, out var here) && here.Folder == source.Folder && Directory.Exists(Path.Combine(root, source.Folder, ".git"));

    /// <summary>Opens the project and brings missing repositories here.</summary>
    /// <exception cref="CheckoutException">A repository could not be built.</exception>
    public async Task<WorkerCheckout> OpenAsync(string project, CheckoutRequest request, CoordinatorLink link, CancellationToken ct)
    {
        if (!SafeName().IsMatch(project) || request.Repositories.Count == 0 || request.Repositories.Any(r => !SafeName().IsMatch(r.Id) || !SafeName().IsMatch(r.Folder)))
            throw new CheckoutException("The project cannot have files here.");
        var root = Path.Combine(Root, project);
        var note = ReadNote(root);
        // Nothing is missing, so there is no need to wait for a step that is changing files.
        if (note?.Epoch == request.Epoch && request.Repositories.All(r => IsHere(root, note, r)))
            return new(this, project, root, note, request.Repositories, link);
        using var held = await LockAsync(project, LockPatience, ct);
        note = ReadNote(root);
        if (note?.Epoch != request.Epoch)
        {
            if (Directory.Exists(root)) SetAside(root, project);
            note = new(request.Epoch, new(StringComparer.Ordinal));
        }
        Directory.CreateDirectory(root);
        var checkout = new WorkerCheckout(this, project, root, note, request.Repositories, link);
        foreach (var source in request.Repositories)
        {
            if (IsHere(root, note, source)) continue;
            var path = Path.Combine(root, source.Folder);
            if (Directory.Exists(path)) SetAside(path, project + "-" + source.Folder);
            note.Repositories.Remove(source.Id);
            Directory.CreateDirectory(Partial);
            var partial = Path.Combine(Partial, Guid.NewGuid().ToString("N"));
            try
            {
                var known = await BuildAsync(partial, source, link, ct);
                Directory.Move(partial, path);
                if (known is not null) note.Repositories[source.Id] = new(source.Folder, known, "");
                else if (await checkout.SaveAsync(source, ct) is { } problem) throw new CheckoutException(problem);
            }
            finally { Delete(partial); }
            WriteNote(root, note);
        }
        return checkout;
    }

    /// <summary>Returns the objects that the coordinator already has. Null when it has no copy yet.</summary>
    private async Task<string[]?> BuildAsync(string path, CheckoutSource source, CoordinatorLink link, CancellationToken ct)
    {
        if (source.Copy is { } copy)
        {
            await RestoreAsync(path, copy, link, ct);
            return WorkerCheckout.Objects(copy);
        }
        if (source.Import)
        {
            Directory.CreateDirectory(path);
            var file = path + ".tar";
            try
            {
                await DownloadAsync(file, "import", source.Id, link, ct);
                await ExtractAsync(file, path, ct);
            }
            finally { File.Delete(file); }
            if (!Path.Exists(Path.Combine(path, ".git"))) await GitAsync(path, ct, "init", "--quiet", "--initial-branch", source.Branch);
            else if (!Directory.Exists(Path.Combine(path, ".git")))
                throw new CheckoutException($"The folder of {source.Folder} is a linked Git worktree or a submodule. Attach its main checkout.");
        }
        else if (source.Remote is { } remote)
        {
            await GitAsync(Partial, ct, "clone", "--quiet", "--", remote, path);
            await NoeGitCli.RunAsync(path, ["checkout", "--quiet", source.Branch], WorkerCheckout.GitTimeout, ct);
        }
        else
        {
            Directory.CreateDirectory(path);
            await GitAsync(path, ct, "init", "--quiet", "--initial-branch", source.Branch);
        }
        return null;
    }

    /// <summary>The coordinator sends links last, so no file is written through one. They may point anywhere, as in the original.</summary>
    private static async Task ExtractAsync(string file, string path, CancellationToken ct)
    {
        await using var stream = File.OpenRead(file);
        await using var reader = new TarReader(stream);
        while (await reader.GetNextEntryAsync(copyData: false, ct) is { } entry)
        {
            var full = Path.GetFullPath(Path.Combine(path, entry.Name));
            if (!full.StartsWith(path + Path.DirectorySeparatorChar, StringComparison.Ordinal)) throw new CheckoutException("The project files have an unsafe path.");
            Directory.CreateDirectory(entry.EntryType == TarEntryType.Directory ? full : Path.GetDirectoryName(full)!);
            if (entry.EntryType == TarEntryType.SymbolicLink) File.CreateSymbolicLink(full, entry.LinkName);
            else if (entry.EntryType != TarEntryType.Directory) await entry.ExtractToFileAsync(full, overwrite: true, ct);
        }
    }

    private async Task RestoreAsync(string path, RepositoryCopy copy, CoordinatorLink link, CancellationToken ct)
    {
        Directory.CreateDirectory(path);
        await GitAsync(path, ct, "init", "--quiet", "--initial-branch", "main");
        var git = Path.Combine(path, ".git");
        if (copy.Shallow is { } shallow) await File.WriteAllTextAsync(Path.Combine(git, "shallow"), shallow, ct);
        foreach (var pack in copy.Packs)
        {
            var file = path + ".pack";
            try
            {
                await DownloadAsync(file, "pack", pack, link, ct);
                await using var stream = File.OpenRead(file);
                await GitAsync(path, ct, ["index-pack", "--stdin", "--fix-thin"], stream);
            }
            finally { File.Delete(file); }
        }
        foreach (var (key, value) in copy.Config) await GitAsync(path, ct, "config", "--local", "--add", key, value);
        var refs = new StringBuilder();
        foreach (var (name, target) in copy.Refs)
            if (!target.StartsWith("ref: ", StringComparison.Ordinal)) refs.Append("create ").Append(name).Append(' ').Append(target).Append('\n');
        await GitAsync(path, ct, ["update-ref", "--create-reflog", "--stdin"], new MemoryStream(Encoding.UTF8.GetBytes(refs.ToString())));
        foreach (var (name, target) in copy.Refs)
            if (target.StartsWith("ref: ", StringComparison.Ordinal)) await GitAsync(path, ct, "symbolic-ref", name, target[5..]);
        if (copy.Head.StartsWith("refs/", StringComparison.Ordinal)) await GitAsync(path, ct, "symbolic-ref", "HEAD", copy.Head);
        else await GitAsync(path, ct, "update-ref", "--no-deref", "HEAD", copy.Head);

        var files = new Dictionary<string, string> { ["GIT_INDEX_FILE"] = Path.Combine(git, WorkerCheckout.IndexName) };
        await GitAsync(path, ct, ["read-tree", copy.Files], environment: files);
        await GitAsync(path, ct, ["checkout-index", "--all", "--force", "--quiet"], environment: files);
        await GitAsync(path, ct, "read-tree", copy.Staged);
        // Reports files that differ from the index with an exit code. That is their saved state.
        await NoeGitCli.RunAsync(path, ["update-index", "-q", "--refresh"], WorkerCheckout.GitTimeout, ct);
    }

    private static async Task DownloadAsync(string file, string kind, string name, CoordinatorLink link, CancellationToken ct)
    {
        await using var stream = new FileStream(file, FileMode.CreateNew, FileAccess.Write);
        while (true)
        {
            var part = await link.AskAsync(new("ask") { Name = kind, Text = name, Offset = stream.Position }, ct);
            if (!part.Flag) throw new CheckoutException(part.Text ?? "The coordinator does not have the project files.");
            if (part.Payload.Length == 0) return;
            await stream.WriteAsync(part.Payload, ct);
        }
    }

    private static Task GitAsync(string path, CancellationToken ct, params string[] arguments) => GitAsync(path, ct, arguments, null);

    private static async Task GitAsync(string path, CancellationToken ct, string[] arguments, Stream? input = null, Dictionary<string, string>? environment = null)
    {
        var result = await NoeGitCli.RunAsync(path, ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "gc.auto=0", .. arguments],
            WorkerCheckout.GitTimeout, ct, environment: environment, input: input);
        if (!result.Ok) throw new CheckoutException($"git {arguments[0]} failed. {Credentials().Replace(NoeGitCli.Summarize(result), "//")}");
    }

    internal static Note? ReadNote(string root)
    {
        try { return JsonSerializer.Deserialize<Note>(File.ReadAllText(Path.Combine(root, "checkout.json")), ServerProtocol.Json); }
        catch (Exception ex) when (ex is IOException or JsonException or UnauthorizedAccessException) { return null; }
    }

    internal static void WriteNote(string root, Note note)
    {
        var file = Path.Combine(root, "checkout.json");
        File.WriteAllText(file + ".new", JsonSerializer.Serialize(note, ServerProtocol.Json));
        File.Move(file + ".new", file, overwrite: true);
    }

    /// <summary>It may hold work that was never saved, so a person decides when it goes.</summary>
    private void SetAside(string path, string name)
    {
        var target = Path.Combine(Directory.CreateDirectory(Path.Combine(Root, "older")).FullName, $"{name}-{DateTime.UtcNow:yyyyMMdd-HHmmss-fff}");
        Directory.Move(path, target);
        logger?.LogWarning("Set an older checkout aside in {Folder}", target);
    }

    private static void Delete(string path)
    {
        try { if (Directory.Exists(path)) Directory.Delete(path, recursive: true); }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { }
    }

    /// <summary>Deletes builds that a killed worker left behind.</summary>
    public void Clean()
    {
        if (!Directory.Exists(Partial)) return;
        foreach (var path in Directory.GetFileSystemEntries(Partial))
        {
            if (DateTime.UtcNow - File.GetLastWriteTimeUtc(path) < TimeSpan.FromDays(1)) continue;
            if (Directory.Exists(path)) Delete(path);
            else File.Delete(path);
        }
    }

    [GeneratedRegex(@"\A[A-Za-z0-9][A-Za-z0-9._-]{0,127}\z")]
    private static partial Regex SafeName();

    [GeneratedRegex(@"//[^/@\s]+@")]
    private static partial Regex Credentials();
}

/// <summary>The files of one project while a turn or a person works with them.</summary>
internal sealed class WorkerCheckout(WorkerCheckouts owner, string project, string root, WorkerCheckouts.Note note,
    IReadOnlyList<CheckoutSource> repositories, CoordinatorLink link)
{
    /// <summary>The index of the saved files. The project's own index stays as the project left it.</summary>
    internal const string IndexName = "noe-index";

    /// <summary>Ignored files up to this size are saved, because an ignored <c>.env</c> cannot be made again.</summary>
    private const long MaxIgnoredBytes = 256 * 1024;
    private const int MaxIgnoredFiles = 500;

    /// <summary>New files above this size are not saved unless they are committed.</summary>
    private const long MaxNewBytes = 64 * 1024 * 1024;
    private const int MaxListBytes = 256 * 1024 * 1024;
    internal static readonly TimeSpan GitTimeout = TimeSpan.FromMinutes(20);

    private const string Left = "The project has moved to another server.";

    /// <summary>The project moved to another server while this one was cut off.</summary>
    public bool Moved { get; private set; }

    /// <summary>The working directory: the primary repository.</summary>
    public string Directory => Path.Combine(root, repositories[0].Folder);

    public IEnumerable<ProjectFolder> Folders => repositories.Select((r, i) => new ProjectFolder(r.Folder, Path.Combine(root, r.Folder), r.Branch, i == 0));

    /// <summary>Worktrees that a person creates. A repository cannot have this name.</summary>
    public string Worktrees => Path.Combine(root, ".worktrees");

    /// <exception cref="IOException">Another step worked on the files for longer than <paramref name="patience"/>.</exception>
    public Task<IDisposable> LockAsync(CancellationToken ct, TimeSpan? patience = null) => owner.LockAsync(project, patience ?? WorkerCheckouts.LockPatience, ct);

    /// <summary>Everything that has to exist so that a pack may leave it out.</summary>
    internal static string[] Objects(RepositoryCopy copy) =>
        [.. copy.Refs.Values.Where(v => !v.StartsWith("ref: ", StringComparison.Ordinal))
            .Concat(copy.Head.StartsWith("refs/", StringComparison.Ordinal) ? [] : [copy.Head]).Append(copy.Files).Append(copy.Staged)
            .Distinct(StringComparer.Ordinal)];

    /// <summary>Brings the coordinator's copy up to date. The caller holds the lock.</summary>
    /// <returns>Null when it is up to date, or why not.</returns>
    public async Task<string?> SaveAsync(CancellationToken ct)
    {
        string? problem = null;
        // Another turn may have saved since this one looked, or the project left and came back.
        var current = WorkerCheckouts.ReadNote(root) ?? note;
        if (current.Epoch != note.Epoch)
        {
            Moved = true;
            return Left;
        }
        note = current;
        foreach (var repository in repositories)
        {
            if (Moved) break;
            problem = await SaveAsync(repository, ct) ?? problem;
        }
        return problem;
    }

    internal async Task<string?> SaveAsync(CheckoutSource repository, CancellationToken ct)
    {
        var path = Path.Combine(root, repository.Folder);
        try
        {
            if (!System.IO.Directory.Exists(Path.Combine(path, ".git"))) throw new CheckoutException($"{repository.Folder} has no .git folder any more.");
            var last = note.Repositories.GetValueOrDefault(repository.Id);
            var copy = await CaptureAsync(path, repository.Id, ct);
            var state = ServerProtocol.Hash(JsonSerializer.SerializeToUtf8Bytes(copy, ServerProtocol.Json));
            if (last?.State == state) return null;

            var full = last is null || last.Full;
            var pack = await PackAsync(path, Objects(copy), full ? [] : last!.Known, ct);
            if (pack is null && !full) (full, pack) = (true, await PackAsync(path, Objects(copy), [], ct));
            if (pack is null) throw new CheckoutException("Git could not pack the project files.");
            try
            {
                if (await UploadAsync(pack, ct) is { } id) copy = copy with { Packs = [id] };
            }
            finally { File.Delete(pack); }
            var answer = await link.AskAsync(new("ask") { Name = "save", Copy = copy with { Full = full } }, ct);
            if (!answer.Flag)
            {
                if (answer.Text is { } reason) throw new CheckoutException(reason);
                Moved = true;
                return Left;
            }
            note.Repositories[repository.Id] = new(repository.Folder, Objects(copy), state) { Full = answer.Text == "full" };
            WorkerCheckouts.WriteNote(root, note);
            return null;
        }
        catch (Exception ex) when (ex is CheckoutException or IOException or UnauthorizedAccessException or InvalidOperationException)
        {
            return $"The latest state of {repository.Folder} could not be copied to Noe, so it exists only on this server: {ex.Message}";
        }
    }

    private async Task<RepositoryCopy> CaptureAsync(string path, string id, CancellationToken ct)
    {
        var git = Path.Combine(path, ".git");
        var head = (await NoeGitCli.RunAsync(path, ["symbolic-ref", "--quiet", "HEAD"], GitTimeout, ct, readOnly: true)).Stdout.Trim();
        if (head.Length == 0) head = (await GitAsync(path, ct, ["rev-parse", "HEAD"])).Trim();
        var refs = new SortedDictionary<string, string>(StringComparer.Ordinal);
        foreach (var line in (await GitAsync(path, ct, ["for-each-ref", "--format=%(refname) %(objectname) %(symref)"])).Split('\n', StringSplitOptions.RemoveEmptyEntries))
            if (line.Split(' ') is [var name, var target, var symbolic]) refs[name] = symbolic.Length > 0 ? "ref: " + symbolic : target;
        var config = (await NoeGitCli.RunAsync(path, ["config", "--local", "-z", "--get-regexp", @"^(remote|branch|user)\."], GitTimeout, ct, readOnly: true)).Stdout
            .Split('\0', StringSplitOptions.RemoveEmptyEntries).Select(v => v.Split('\n', 2)).Where(v => v.Length == 2)
            .Select(v => KeyValuePair.Create(v[0], v[1])).ToArray();
        var shallow = Path.Combine(git, "shallow");

        // The project's own index is only read, so a Git command that runs at the same time is not disturbed.
        var staged = Path.Combine(git, "noe-staged");
        File.Delete(staged);
        if (File.Exists(Path.Combine(git, "index"))) File.Copy(Path.Combine(git, "index"), staged);
        string stagedTree;
        try
        {
            // An index with conflicts has no tree. The files with their markers are saved below.
            var tree = await RunAsync(path, ct, ["write-tree"], staged);
            stagedTree = tree.Ok ? tree.Stdout.Trim()
                : head.StartsWith("refs/", StringComparison.Ordinal) && !refs.ContainsKey(head) ? (await RunAsync(path, ct, ["write-tree"], staged + "-none")).Stdout.Trim()
                : (await GitAsync(path, ct, ["rev-parse", "HEAD^{tree}"])).Trim();
        }
        finally { File.Delete(staged); }
        return new(id, head, refs, await FilesAsync(path, git, ct), stagedTree, config, File.Exists(shallow) ? await File.ReadAllTextAsync(shallow, ct) : null, []);
    }

    /// <summary>The tree of the files as they are now. Its index is kept, so the next time only changed files are read.</summary>
    private static async Task<string> FilesAsync(string path, string git, CancellationToken ct)
    {
        var index = Path.Combine(git, IndexName);
        // Only a killed worker leaves this behind, because the caller holds the lock.
        File.Delete(index + ".lock");
        if (!File.Exists(index) && File.Exists(Path.Combine(git, "index"))) File.Copy(Path.Combine(git, "index"), index);
        for (var attempt = 1; ; attempt++)
        {
            await RunAsync(path, ct, ["add", "--update", "--ignore-errors", "--", "."], index);
            var list = new List<string>();
            foreach (var file in await ListAsync(path, index, ct, "--exclude-standard"))
                if (Size(path, file) is { } size && size <= MaxNewBytes) list.Add(file);
            list.AddRange((await ListAsync(path, index, ct, "--ignored", "--exclude-standard", "--directory", "--no-empty-directory"))
                .Where(file => Size(path, file) is <= MaxIgnoredBytes).Take(MaxIgnoredFiles));
            if (list.Count > 0)
                await RunAsync(path, ct, ["update-index", "--add", "--remove", "-z", "--stdin"], index,
                    new MemoryStream(Encoding.UTF8.GetBytes(string.Join('\0', list) + "\0")));
            var tree = await RunAsync(path, ct, ["write-tree"], index);
            if (tree.Ok) return tree.Stdout.Trim();
            if (attempt == 2) throw new CheckoutException(NoeGitCli.Summarize(tree));
            // It started as a copy of an index with conflicts, or is damaged. Read everything again.
            File.Delete(index);
        }
    }

    /// <summary>Files that the index does not have. Folders are left out: a repository inside the repository and ignored output.</summary>
    private static async Task<IEnumerable<string>> ListAsync(string path, string index, CancellationToken ct, params string[] options) =>
        (await RunAsync(path, ct, ["ls-files", "--others", "-z", .. options], index)).Stdout.Split('\0', StringSplitOptions.RemoveEmptyEntries)
            .Where(file => !file.EndsWith('/'));

    /// <summary>Null when it cannot be saved.</summary>
    private static long? Size(string path, string file)
    {
        try
        {
            var info = new FileInfo(Path.Combine(path, file));
            if (info.LinkTarget is not null) return 0;
            if (!info.Exists || (info.Attributes & (FileAttributes.Device | FileAttributes.Directory)) != 0) return null;
            // A file that only root can read would stop Git.
            using var readable = info.OpenRead();
            return info.Length;
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { return null; }
    }

    /// <summary>Writes the objects that <paramref name="known"/> does not cover. Null when Git fails, for example because a known object is gone.</summary>
    private async Task<string?> PackAsync(string path, string[] objects, string[] known, CancellationToken ct)
    {
        System.IO.Directory.CreateDirectory(owner.Partial);
        var file = Path.Combine(owner.Partial, Guid.NewGuid().ToString("N") + ".pack");
        var wanted = string.Concat(objects.Select(o => o + "\n").Concat(known.Select(o => "^" + o + "\n")));
        NoeGitProcessResult result;
        await using (var output = new FileStream(file, FileMode.CreateNew, FileAccess.Write))
            result = await RunAsync(path, ct, ["pack-objects", "--revs", "--stdout", "--quiet", "--thin", "--delta-base-offset"], null,
                new MemoryStream(Encoding.UTF8.GetBytes(wanted)), output);
        if (result.Ok) return file;
        File.Delete(file);
        return null;
    }

    /// <summary>Null for a pack without objects: only a ref or the configuration changed.</summary>
    private async Task<string?> UploadAsync(string pack, CancellationToken ct)
    {
        await using var stream = File.OpenRead(pack);
        var header = new byte[12];
        await stream.ReadExactlyAsync(header, ct);
        if (header.AsSpan(8).SequenceEqual(new byte[4])) return null;
        stream.Position = 0;
        var id = Guid.NewGuid().ToString("N");
        var buffer = new byte[WorkerCheckouts.ChunkBytes];
        while (await stream.ReadAtLeastAsync(buffer, buffer.Length, throwOnEndOfStream: false, ct) is > 0 and var count)
            if (!(await link.AskAsync(new("ask") { Name = "part", Text = id, Payload = buffer.AsMemory(0, count) }, ct)).Flag)
                throw new IOException("The coordinator did not store it.");
        return id;
    }

    private static async Task<string> GitAsync(string path, CancellationToken ct, string[] arguments)
    {
        var result = await RunAsync(path, ct, arguments);
        return result.Ok ? result.Stdout : throw new CheckoutException(NoeGitCli.Summarize(result));
    }

    private static Task<NoeGitProcessResult> RunAsync(string path, CancellationToken ct, string[] arguments, string? index = null, Stream? input = null, Stream? output = null) =>
        NoeGitCli.RunAsync(path, ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "core.splitIndex=false", "-c", "gc.auto=0", .. arguments], GitTimeout, ct,
            environment: index is null ? null : new Dictionary<string, string> { ["GIT_INDEX_FILE"] = index }, input: input, output: output, maxOutputBytes: MaxListBytes);
}
