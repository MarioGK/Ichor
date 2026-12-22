using System.Collections.Concurrent;
using System.Formats.Tar;
using System.IO.Pipelines;
using System.Text.Json;
using System.Text.RegularExpressions;
using Noe.Contracts.Ui;
using Noe.Primitives;

namespace Noe.Host.Agents.Servers;

/// <summary>The copy of a project's files, and the server that works on them.</summary>
/// <param name="Managed">Started by Noe on Agent 37. It does not come back after it stopped.</param>
/// <param name="Epoch">Changes each time the project moves. Only a server with this value may change the copy.</param>
internal sealed record ProjectCopy(string Server, bool Managed, string Epoch, IReadOnlyDictionary<string, RepositoryCopy> Repositories);

/// <summary>
/// The coordinator's side of the project checkouts. Project files are used only on servers: Git, the file tools and every
/// command run there. This host decides which server has a project and keeps a copy of the files, as data in
/// <c>project-copies</c>. When the server is away for too long, another one continues from that copy.
/// </summary>
internal sealed partial class ProjectCheckouts(ServerPool pool, string dataDir, Func<WorkspaceId, ProjectId, IReadOnlyList<ProjectRepoSummary>> repositories,
    TimeSpan serverPatience, ILogger<ProjectCheckouts>? logger = null)
{
    private readonly ILogger? _logger = logger;

    /// <summary>The repository of a project that has none.</summary>
    private const string OwnFiles = "files";

    /// <summary>One new pack for each save. A single pack replaces them once there are many.</summary>
    private const int MaxPacks = 100;

    /// <summary>A server that was started for the work does not come back.</summary>
    private static readonly TimeSpan ManagedPatience = TimeSpan.FromSeconds(20);
    private readonly ConcurrentDictionary<string, Gates> _gates = new(StringComparer.Ordinal);

    /// <param name="Placing">Held while a server opens the project.</param>
    /// <param name="Copy">Held while the copy changes.</param>
    private sealed record Gates(SemaphoreSlim Placing, SemaphoreSlim Copy);

    internal const string BeingPrepared = "The project files are being prepared on a server. Try again in a moment.";

    /// <summary>A server has, or had, the files of the project.</summary>
    public bool Knows(ProjectId project) => SafeName().IsMatch(project.Value) && File.Exists(Path.Combine(Folder(project), "copy.json"));

    private Gates GatesOf(ProjectId project) => _gates.GetOrAdd(project.Value, static _ => new(new(1, 1), new(1, 1)));

    private string Folder(ProjectId project) => Path.Combine(dataDir, "project-copies", SafeName().IsMatch(project.Value) ? project.Value
        : throw new RepositoryUnavailableException("The project cannot have files."));

    private static ProjectCopy? Read(string folder)
    {
        var file = Path.Combine(folder, "copy.json");
        if (!File.Exists(file)) return null;
        try { return JsonSerializer.Deserialize<ProjectCopy>(File.ReadAllText(file), ServerProtocol.Json); }
        catch (Exception ex) when (ex is IOException or JsonException or UnauthorizedAccessException)
        {
            // Unknown is not "none": that would start the project again from its first files.
            throw new RepositoryUnavailableException("The copy of the project files cannot be read.", ex);
        }
    }

    private static void Write(string folder, ProjectCopy copy)
    {
        var file = Path.Combine(folder, "copy.json");
        using (var stream = new FileStream(file + ".new", FileMode.Create, FileAccess.Write))
        {
            JsonSerializer.Serialize(stream, copy, ServerProtocol.Json);
            stream.Flush(flushToDisk: true);
        }
        File.Move(file + ".new", file, overwrite: true);
    }

    /// <summary>
    /// Finds the project's server, or chooses one, and prepares what it needs to open the files. Dispose the result after
    /// the server answered.
    /// </summary>
    /// <param name="patience">Set for a person who waits. The files do not move then, because the server may come back.</param>
    /// <exception cref="RepositoryUnavailableException">No server connected in time.</exception>
    public async Task<Opening> PlaceAsync(WorkspaceId workspace, ProjectId project, ThreadId? thread, CancellationToken ct, TimeSpan? patience = null)
    {
        var folder = Folder(project);
        var gate = GatesOf(project).Placing;
        if (!await gate.WaitAsync(patience ?? Timeout.InfiniteTimeSpan, ct)) throw new RepositoryUnavailableException(BeingPrepared);
        ServerLease? lease = null;
        try
        {
            var copy = Read(folder);
            lease = await pool.AcquireCheckoutAsync(workspace, thread, copy?.Server,
                patience ?? (copy is { Managed: true } && serverPatience > ManagedPatience ? ManagedPatience : serverPatience), mayMove: patience is null, ct);
            var moves = copy is null || copy.Server != lease.Server.Id;
            var epoch = moves ? Guid.NewGuid().ToString("N") : copy!.Epoch;
            var folders = new Dictionary<string, string>(StringComparer.Ordinal);
            var sources = new List<CheckoutSource>();
            foreach (var repository in repositories(workspace, project))
            {
                var saved = copy?.Repositories.GetValueOrDefault(repository.RepoId);
                var local = saved is null && Directory.Exists(repository.LocalPath);
                if (!local && saved is null && !string.IsNullOrWhiteSpace(repository.LocalPath) && repository.RemoteUrl is null)
                    throw new RepositoryUnavailableException($"The folder of repository {repository.Alias} does not exist.");
                if (local) folders[repository.RepoId] = repository.LocalPath;
                sources.Add(new(repository.RepoId, repository.Alias, repository.DefaultBranch, repository.RemoteUrl, local, saved));
            }
            // Files from before the first repository was attached stay next to it.
            if (sources.Count == 0 || copy?.Repositories.ContainsKey(OwnFiles) == true)
                sources.Add(new(OwnFiles, OwnFiles, "main", Copy: copy?.Repositories.GetValueOrDefault(OwnFiles)));
            if (moves && copy is not null) _logger?.LogWarning("Project {Project} moves to server {Server}", project, lease.Server.Name);
            return new(this, project, folder, gate, lease, new(epoch, sources), folders, moves);
        }
        catch
        {
            lease?.Dispose();
            gate.Release();
            throw;
        }
    }

    /// <summary>One server that opens a project, and then the transfers of that connection.</summary>
    internal sealed class Opening(ProjectCheckouts owner, ProjectId project, string folder, SemaphoreSlim gate, ServerLease lease, CheckoutRequest request,
        Dictionary<string, string> folders, bool moves) : IDisposable
    {
        private readonly HashSet<string> _received = new(StringComparer.Ordinal);
        private Dictionary<string, RepositoryCopy>? _first = moves ? new(StringComparer.Ordinal) : null;
        private ArchiveReader? _archive;
        private bool _placed;

        public ServerLease Lease => lease;

        public CheckoutRequest Request => request;

        /// <summary>The server has the files and is ready. From now on it alone may change the copy.</summary>
        public async Task ReadyAsync()
        {
            if (_first is { } first)
            {
                var copies = owner.GatesOf(project).Copy;
                await copies.WaitAsync();
                try
                {
                    var kept = Read(folder)?.Repositories.ToDictionary(StringComparer.Ordinal) ?? new(StringComparer.Ordinal);
                    foreach (var (id, copy) in first) kept[id] = copy;
                    Directory.CreateDirectory(folder);
                    Write(folder, new(lease.Server.Id, lease.Server.Managed, request.Epoch, kept));
                    RemoveUnused(kept.Values, TimeSpan.Zero);
                }
                finally { copies.Release(); }
                _first = null;
            }
            Release();
        }

        internal static bool Handles(string? question) => question is "pack" or "import" or "part" or "save";

        /// <summary>Answers a question of the server about the files.</summary>
        public async Task<RepositoryMessage> AnswerAsync(RepositoryMessage question, CancellationToken ct)
        {
            try { return await AnswerCoreAsync(question, ct); }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
            {
                owner._logger?.LogError(ex, "The files of project {Project} could not be copied ({Step})", project, question.Name);
                return new("answer") { Text = "Noe could not read or store the project files." };
            }
        }

        private async Task<RepositoryMessage> AnswerCoreAsync(RepositoryMessage question, CancellationToken ct)
        {
            var no = new RepositoryMessage("answer");
            switch (question)
            {
                case { Name: "pack", Text: { } pack } when request.Repositories.Any(r => r.Copy?.Packs.Contains(pack) == true):
                {
                    await using var stream = File.OpenRead(Path.Combine(folder, pack + ".pack"));
                    stream.Position = question.Offset;
                    return no with { Flag = true, Payload = await ReadAsync(stream, ct) };
                }
                case { Name: "import", Text: { } id } when folders.TryGetValue(id, out var source):
                {
                    if (question.Offset == 0)
                    {
                        if (_archive is not null) await _archive.DisposeAsync();
                        _archive = new(source, owner.IsOwnData);
                    }
                    return no with { Flag = true, Payload = await ReadAsync(_archive!.Stream, ct) };
                }
                case { Name: "part", Text: { } name } when Guid.TryParseExact(name, "N", out _):
                {
                    Directory.CreateDirectory(folder);
                    await using var stream = new FileStream(Path.Combine(folder, name + ".pack"), _received.Add(name) ? FileMode.CreateNew : FileMode.Append, FileAccess.Write);
                    await stream.WriteAsync(question.Payload, ct);
                    return no with { Flag = true };
                }
                case { Name: "save", Copy: { } copy } when request.Repositories.Any(r => r.Id == copy.Id) && copy.Packs.All(_received.Contains):
                    return await SaveAsync(copy);
                default:
                    return no;
            }
        }

        private static async Task<ReadOnlyMemory<byte>> ReadAsync(Stream stream, CancellationToken ct)
        {
            var buffer = new byte[WorkerCheckouts.ChunkBytes];
            return buffer.AsMemory(0, await stream.ReadAtLeastAsync(buffer, buffer.Length, throwOnEndOfStream: false, ct));
        }

        /// <summary>A change that arrived is stored completely, also while the turn is being stopped.</summary>
        private async Task<RepositoryMessage> SaveAsync(RepositoryCopy copy)
        {
            foreach (var pack in copy.Packs)
                await using (var stream = new FileStream(Path.Combine(folder, pack + ".pack"), FileMode.Open, FileAccess.Write)) stream.Flush(flushToDisk: true);
            // The server is still opening the project, so the copy belongs to the previous one until it is ready.
            if (_first is not null)
            {
                _first[copy.Id] = copy with { Full = false };
                return new("answer") { Flag = true };
            }
            var copies = owner.GatesOf(project).Copy;
            await copies.WaitAsync();
            try
            {
                if (Read(folder) is not { } current || current.Epoch != request.Epoch) return new("answer");
                var last = current.Repositories.GetValueOrDefault(copy.Id);
                var packs = copy.Full ? copy.Packs : [.. last?.Packs ?? [], .. copy.Packs];
                var kept = current.Repositories.ToDictionary(StringComparer.Ordinal);
                kept[copy.Id] = copy with { Packs = packs, Full = false };
                Write(folder, current with { Repositories = kept });
                if (copy.Full)
                {
                    foreach (var pack in last?.Packs ?? []) File.Delete(Path.Combine(folder, pack + ".pack"));
                    RemoveUnused(kept.Values, TimeSpan.FromDays(1));
                }
                return new("answer") { Flag = true, Text = packs.Count >= MaxPacks ? "full" : null };
            }
            finally { copies.Release(); }
        }

        /// <summary>Deletes packs that an interrupted transfer left behind.</summary>
        /// <param name="age">Younger ones may belong to a transfer that is still running.</param>
        private void RemoveUnused(IEnumerable<RepositoryCopy> copies, TimeSpan age)
        {
            var used = copies.SelectMany(c => c.Packs).ToHashSet(StringComparer.Ordinal);
            foreach (var file in Directory.EnumerateFiles(folder, "*.pack"))
                if (!used.Contains(Path.GetFileNameWithoutExtension(file)) && DateTime.UtcNow - File.GetLastWriteTimeUtc(file) >= age) File.Delete(file);
        }

        private void Release()
        {
            if (_placed) return;
            _placed = true;
            gate.Release();
        }

        public void Dispose()
        {
            Release();
            _ = _archive?.DisposeAsync().AsTask();
        }
    }

    /// <summary>A checkout that contains the data folder must not send the data.</summary>
    private bool IsOwnData(string path) => Path.GetFullPath(path) == Path.TrimEndingDirectorySeparator(Path.GetFullPath(dataDir));

    /// <summary>A folder as an archive, made while it is read. Links come last.</summary>
    private sealed class ArchiveReader : IAsyncDisposable
    {
        private readonly Pipe _pipe = new();
        private readonly CancellationTokenSource _stop = new();
        private readonly Task _writing;

        public ArchiveReader(string folder, Func<string, bool> skip)
        {
            Stream = _pipe.Reader.AsStream();
            _writing = WriteAsync(folder, skip);
        }

        public Stream Stream { get; }

        private async Task WriteAsync(string folder, Func<string, bool> skip)
        {
            await Task.Yield();
            Exception? error = null;
            try
            {
                await using var archive = new TarWriter(_pipe.Writer.AsStream(leaveOpen: true), TarEntryFormat.Pax);
                var links = new List<FileSystemInfo>();
                var pending = new Stack<DirectoryInfo>([new(folder)]);
                while (pending.TryPop(out var directory))
                    foreach (var entry in directory.EnumerateFileSystemInfos())
                    {
                        var name = Path.GetRelativePath(folder, entry.FullName).Replace('\\', '/');
                        if (entry.LinkTarget is not null) links.Add(entry);
                        else if (entry is DirectoryInfo child)
                        {
                            if (skip(child.FullName)) continue;
                            pending.Push(child);
                            await archive.WriteEntryAsync(child.FullName, name, _stop.Token);
                        }
                        else await archive.WriteEntryAsync(entry.FullName, name, _stop.Token);
                    }
                foreach (var link in links)
                    await archive.WriteEntryAsync(link.FullName, Path.GetRelativePath(folder, link.FullName).Replace('\\', '/'), _stop.Token);
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or OperationCanceledException) { error = ex; }
            await _pipe.Writer.CompleteAsync(error);
        }

        public async ValueTask DisposeAsync()
        {
            await _stop.CancelAsync();
            await _pipe.Reader.CompleteAsync();
            await _writing;
            _stop.Dispose();
        }
    }

    [GeneratedRegex(@"\A[A-Za-z0-9][A-Za-z0-9_-]{0,127}\z")]
    private static partial Regex SafeName();
}
