namespace Noe.Identity.Sessions;

/// <summary>
/// Serializes the host and local administration commands across atomic file replacements.
/// The lock file records the last store instance to hold it. A handoff invalidates the
/// cached snapshot, so normal requests avoid deserializing the entire store each time.
/// </summary>
public sealed class SharedJsonIdentityStore(string path) : IIdentityStore
{
    private readonly string _lockPath = Path.GetFullPath(path) + ".lock";
    private readonly AtomicJsonIdentityStorePersistence _persistence = new(path);
    private readonly byte[] _instance = Guid.NewGuid().ToByteArray();
    // Callers in this process queue here. Only another process can make AcquireAsync poll the lock file.
    private readonly SemaphoreSlim _local = new(1, 1);
    private InMemoryIdentityStore? _cache;

    public async ValueTask<TResult> ExecuteAsync<TResult>(Func<IIdentityTransaction, TResult> work, CancellationToken ct)
    {
        await _local.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            return await ExecuteExclusiveAsync(work, ct).ConfigureAwait(false);
        }
        finally
        {
            _local.Release();
        }
    }

    private async ValueTask<TResult> ExecuteExclusiveAsync<TResult>(Func<IIdentityTransaction, TResult> work, CancellationToken ct)
    {
        using var lease = await AcquireAsync(ct).ConfigureAwait(false);
        Span<byte> previous = stackalloc byte[16];
        if (_cache is null || lease.Read(previous) != previous.Length || !previous.SequenceEqual(_instance))
        {
            var fresh = new InMemoryIdentityStore(_persistence);
            lease.Position = 0;
            lease.Write(_instance);
            lease.Flush();
            _cache = fresh;
        }
        return await _cache.ExecuteAsync(work, ct).ConfigureAwait(false);
    }

    private async ValueTask<FileStream> AcquireAsync(CancellationToken ct)
    {
        var directory = Path.GetDirectoryName(_lockPath)!;
        if (!Directory.Exists(directory))
        {
            if (OperatingSystem.IsWindows())
                Directory.CreateDirectory(directory);
            else
                Directory.CreateDirectory(directory, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
        }
        for (int attempt = 0; ; attempt++)
        {
            ct.ThrowIfCancellationRequested();
            try
            {
                return new FileStream(_lockPath, FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None);
            }
            catch (IOException) when (attempt < 100)
            {
                await Task.Delay(20, ct).ConfigureAwait(false);
            }
        }
    }
}
