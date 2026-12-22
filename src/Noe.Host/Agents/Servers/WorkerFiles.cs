using System.Collections.Concurrent;

namespace Noe.Host.Agents.Servers;

/// <summary>Fetches content by id from the coordinator.</summary>
internal delegate Task RequestBlobs(IReadOnlyList<string> ids, CancellationToken ct);

/// <summary>Attachments of model calls on a server, stored once by content id. A second call that uses one transfers nothing.</summary>
internal sealed class WorkerFiles
{
    private static readonly TimeSpan BlobLife = TimeSpan.FromDays(3), BlobWait = TimeSpan.FromMinutes(5);
    private readonly string _blobs;
    private readonly ConcurrentDictionary<string, TaskCompletionSource<bool>> _expected = new(StringComparer.Ordinal);

    public WorkerFiles(string state)
    {
        _blobs = Path.Combine(state, "blobs");
        CreatePrivate(_blobs);
        // Older versions kept copies of the projects here.
        try { if (Directory.Exists(Path.Combine(state, "trees"))) Directory.Delete(Path.Combine(state, "trees"), recursive: true); }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { }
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

    /// <summary>Deletes content that nothing used for a while.</summary>
    public void Clean()
    {
        foreach (var file in Directory.EnumerateFiles(_blobs, "*", SearchOption.AllDirectories))
        {
            try { if (DateTime.UtcNow - File.GetLastWriteTimeUtc(file) > BlobLife) File.Delete(file); }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { }
        }
    }
}
