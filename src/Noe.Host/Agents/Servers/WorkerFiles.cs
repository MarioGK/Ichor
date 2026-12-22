using System.Collections.Concurrent;
using System.Text.Json;
using Noe.Host.Hosting;

namespace Noe.Host.Agents.Servers;

/// <summary>Fetches content by id from the coordinator.</summary>
internal delegate Task RequestBlobs(IReadOnlyList<string> ids, CancellationToken ct);

/// <summary>
/// Project copies on a server. Content is stored once by id and shared by all copies, so a second thread on the same
/// project, or the next step of the same one, only transfers what changed.
/// </summary>
internal sealed class WorkerFiles
{
    private static readonly TimeSpan TreeLife = TimeSpan.FromHours(2), BlobLife = TimeSpan.FromDays(3);
    private static readonly TimeSpan BlobWait = TimeSpan.FromMinutes(5);
    private readonly string _blobs, _trees;
    private readonly ConcurrentDictionary<string, Tree> _open = new(StringComparer.Ordinal);
    private readonly ConcurrentDictionary<string, TaskCompletionSource<bool>> _expected = new(StringComparer.Ordinal);
    private readonly NoeAgentTools _tools = new(UnconfiguredSecretRedactor.Instance);

    private sealed class Tree
    {
        public SemaphoreSlim Gate { get; } = new(1, 1);
        public Dictionary<string, string> Files { get; } = new(StringComparer.Ordinal);
        public string? Manifest;
        public DateTime LastUsed = DateTime.UtcNow;
    }

    public WorkerFiles(string state)
    {
        _blobs = Path.Combine(state, "blobs");
        _trees = Path.Combine(state, "trees");
        // Copies are rebuilt from stored content, so nothing about them has to survive a restart.
        try { if (Directory.Exists(_trees)) Directory.Delete(_trees, recursive: true); }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { }
        CreatePrivate(_blobs);
        CreatePrivate(_trees);
    }

    internal static void CreatePrivate(string path)
    {
        if (OperatingSystem.IsWindows()) Directory.CreateDirectory(path);
        else Directory.CreateDirectory(path, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
    }

    private string BlobPath(string id) => ServerProtocol.IsHash(id)
        ? Path.Combine(_blobs, id[..2], id) : throw new InvalidDataException("Bad content id.");

    /// <summary>Stores content the coordinator sent. <paramref name="missing"/> means it no longer exists there.</summary>
    public void Receive(BlobHeader header, ReadOnlyMemory<byte> content)
    {
        var valid = !header.Missing && ServerProtocol.Hash(content.Span) == header.Id;
        if (valid) Store(header.Id, content.Span);
        if (_expected.TryRemove(header.Id, out var waiter)) waiter.TrySetResult(valid);
    }

    private void Store(string id, ReadOnlySpan<byte> content)
    {
        var path = BlobPath(id);
        CreatePrivate(Path.GetDirectoryName(path)!);
        var temporary = path + "." + Guid.NewGuid().ToString("N");
        File.WriteAllBytes(temporary, content.ToArray());
        File.Move(temporary, path, overwrite: true);
    }

    /// <summary>Makes sure the content is here. Returns the ids the coordinator no longer has.</summary>
    public async Task<HashSet<string>> FetchAsync(IEnumerable<string> ids, RequestBlobs request, CancellationToken ct)
    {
        var waits = new List<(string Id, Task<bool> Arrived)>();
        var ask = new List<string>();
        foreach (var id in ids.Distinct(StringComparer.Ordinal))
        {
            var path = BlobPath(id);
            if (File.Exists(path))
            {
                Touch(path);
                continue;
            }
            var mine = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
            var waiter = _expected.GetOrAdd(id, mine);
            if (ReferenceEquals(waiter, mine)) ask.Add(id);
            waits.Add((id, waiter.Task));
        }
        try
        {
            if (ask.Count > 0) await request(ask, ct);
            var gone = new HashSet<string>(StringComparer.Ordinal);
            foreach (var (id, arrived) in waits)
                if (!await arrived.WaitAsync(BlobWait, ct)) gone.Add(id);
            return gone;
        }
        catch
        {
            // Another call may share the wait. Let it ask again instead of hanging.
            foreach (var id in ask)
                if (_expected.TryRemove(id, out var waiter)) waiter.TrySetException(new IOException("The transfer stopped."));
            throw;
        }
    }

    private static void Touch(string path)
    {
        try { File.SetLastWriteTimeUtc(path, DateTime.UtcNow); }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { }
    }

    /// <summary>Writes attachments where a model client can read them.</summary>
    public string Attachment(string id) => BlobPath(id);

    public async Task<(FileCallResult Result, byte[]? Written)> RunAsync(FileCall call, RequestBlobs request, CancellationToken ct)
    {
        if (!ServerProtocol.IsHash(call.Tree)) throw new InvalidDataException("Bad project id.");
        var tree = _open.GetOrAdd(call.Tree, _ => new());
        await tree.Gate.WaitAsync(ct);
        try
        {
            var root = Path.Combine(_trees, call.Tree);
            CreatePrivate(root);
            await SyncAsync(tree, root, call.Manifest, request, ct);
            var authority = new NoeToolAuthority(root, call.AllowWrites, static _ => Task.CompletedTask, [], call.WriteScope);
            var result = await _tools.ExecuteAsync(authority, call.Tool, call.Arguments, ct);
            if (result.IsError || !ServerProtocol.Writes(call.Tool)) return (new(result.Content, result.IsError), null);

            using var arguments = JsonDocument.Parse(call.Arguments);
            var full = NoeAgentTools.Resolve(authority, arguments.RootElement.GetProperty("path").GetString()!, mustExist: call.Tool != "delete_file");
            var relative = NoeAgentTools.Relative(authority, full);
            var replaced = tree.Files.GetValueOrDefault(relative);
            // The coordinator decides whether to keep the change. If it does not, the next snapshot puts the old content back.
            tree.Manifest = null;
            if (call.Tool == "delete_file")
            {
                tree.Files.Remove(relative);
                return (new(result.Content, false, true, replaced), null);
            }
            var content = await File.ReadAllBytesAsync(full, ct);
            var id = ServerProtocol.Hash(content);
            Store(id, content);
            tree.Files[relative] = id;
            return (new(result.Content, false, true, replaced), content);
        }
        finally
        {
            tree.LastUsed = DateTime.UtcNow;
            tree.Gate.Release();
        }
    }

    private async Task SyncAsync(Tree tree, string root, string manifestId, RequestBlobs request, CancellationToken ct)
    {
        if (tree.Manifest == manifestId) return;
        if ((await FetchAsync([manifestId], request, ct)).Count > 0) throw new IOException("The project listing is gone.");
        var manifest = JsonSerializer.Deserialize<FileManifest>(await File.ReadAllBytesAsync(BlobPath(manifestId), ct), ServerProtocol.Json)
            ?? throw new InvalidDataException("Empty project listing.");
        tree.Manifest = null;
        var wanted = new Dictionary<string, FileEntry>(StringComparer.Ordinal);
        foreach (var entry in manifest.Files)
        {
            if (!IsSafe(entry.P)) throw new InvalidDataException("Unsafe path in the project listing.");
            wanted[entry.P] = entry;
        }

        foreach (var path in tree.Files.Keys.Where(p => !wanted.ContainsKey(p)).ToArray())
        {
            File.Delete(Path.Combine(root, path));
            RemoveEmptyParents(root, path);
            tree.Files.Remove(path);
        }
        var changed = wanted.Values.Where(e => tree.Files.GetValueOrDefault(e.P) != Key(e)).ToArray();
        var gone = await FetchAsync(changed.Select(e => e.H).OfType<string>(), request, ct);
        foreach (var entry in changed)
        {
            ct.ThrowIfCancellationRequested();
            var full = Path.Combine(root, entry.P);
            // A file can become a folder and the other way round between two snapshots.
            if (Directory.Exists(full)) Directory.Delete(full, recursive: true);
            if (entry.H is { } deleted && gone.Contains(deleted))
            {
                File.Delete(full);
                tree.Files.Remove(entry.P);
                continue;
            }
            Directory.CreateDirectory(Path.GetDirectoryName(full)!);
            if (entry.H is { } id) File.Copy(BlobPath(id), full, overwrite: true);
            else
                // Shown in listings with its real size. The file tools refuse to open files this large.
                using (var placeholder = new FileStream(full, FileMode.Create, FileAccess.Write)) placeholder.SetLength(entry.S);
            tree.Files[entry.P] = Key(entry);
        }
        if (gone.Count == 0) tree.Manifest = manifestId;
    }

    private static string Key(FileEntry entry) => entry.H ?? ProjectSnapshot.SizeKey(entry.S);

    private static bool IsSafe(string path) => path.Length > 0 && !Path.IsPathRooted(path) && !path.Contains('\0') &&
        !path.Split('/', '\\').Any(s => s is "" or "." or "..");

    private static void RemoveEmptyParents(string root, string path)
    {
        for (var at = Path.GetDirectoryName(path); !string.IsNullOrEmpty(at); at = Path.GetDirectoryName(at))
        {
            var full = Path.Combine(root, at);
            if (!Directory.Exists(full) || Directory.EnumerateFileSystemEntries(full).Any()) return;
            Directory.Delete(full);
        }
    }

    /// <summary>Deletes copies and content nothing used for a while.</summary>
    public async Task CleanAsync(CancellationToken ct)
    {
        foreach (var (id, tree) in _open)
        {
            if (DateTime.UtcNow - tree.LastUsed < TreeLife || !await tree.Gate.WaitAsync(0, ct)) continue;
            try
            {
                if (DateTime.UtcNow - tree.LastUsed < TreeLife) continue;
                var root = Path.Combine(_trees, id);
                if (Directory.Exists(root)) Directory.Delete(root, recursive: true);
                // A call that already holds this object finds it empty and fills it again.
                tree.Files.Clear();
                tree.Manifest = null;
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { }
            finally { tree.Gate.Release(); }
        }
        foreach (var file in Directory.EnumerateFiles(_blobs, "*", SearchOption.AllDirectories))
        {
            ct.ThrowIfCancellationRequested();
            try { if (DateTime.UtcNow - File.GetLastWriteTimeUtc(file) > BlobLife) File.Delete(file); }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { }
        }
    }
}
