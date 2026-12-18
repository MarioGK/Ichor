using System.Text;

namespace Noe.Git.Worktrees;

/// <summary>
/// Keyed async locks for operations that must not overlap on one shared clone, such as
/// <c>git clone</c>, <c>git fetch --prune</c> and worktree metadata changes. An optional lock file
/// (opened with <see cref="FileShare.None"/>, an advisory <c>flock</c> on Unix) extends the lock across processes.
/// </summary>
public sealed class CloneLockRegistry
{
    private readonly Lock _gate = new();
    private readonly Dictionary<string, Entry> _entries = new(StringComparer.Ordinal);
    private readonly TimeSpan _filePollInterval;

    public CloneLockRegistry(TimeSpan? filePollInterval = null)
    {
        _filePollInterval = filePollInterval ?? TimeSpan.FromMilliseconds(50);
        ArgumentOutOfRangeException.ThrowIfLessThanOrEqual(_filePollInterval, TimeSpan.Zero, nameof(filePollInterval));
    }

    /// <summary>Number of keys that currently have holders or waiters.</summary>
    public int ActiveKeyCount
    {
        get { lock (_gate) return _entries.Count; }
    }

    public async Task<CloneLock> AcquireAsync(string key, string? lockFilePath = null,
        CancellationToken cancellationToken = default)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(key);
        Entry entry;
        lock (_gate)
        {
            if (!_entries.TryGetValue(key, out entry!))
                _entries[key] = entry = new Entry();
            entry.References++;
        }

        try
        {
            await entry.Gate.WaitAsync(cancellationToken);
        }
        catch
        {
            Unreference(key, entry);
            throw;
        }

        FileStream? file = null;
        try
        {
            if (lockFilePath != null)
                file = await AcquireFileAsync(lockFilePath, _filePollInterval, cancellationToken);
        }
        catch
        {
            entry.Gate.Release();
            Unreference(key, entry);
            throw;
        }
        return new CloneLock(this, key, entry, file);
    }

    internal static async Task<FileStream> AcquireFileAsync(string path, TimeSpan pollInterval,
        CancellationToken cancellationToken)
    {
        Directory.CreateDirectory(Path.GetDirectoryName(Path.GetFullPath(path))!);
        while (true)
        {
            if (TryOpenExclusive(path) is { } stream)
                return stream;
            await Task.Delay(pollInterval, cancellationToken);
        }
    }

    /// <summary>Opens a lock file exclusively, or returns null if another holder (in any process) has it.</summary>
    internal static FileStream? TryOpenExclusive(string path)
    {
        FileStream stream;
        try
        {
            stream = new FileStream(path, FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None, 1);
        }
        catch (IOException) when (!Directory.Exists(path))
        {
            return null;
        }

        try
        {
            // Diagnostic only. Never delete a lock file: a waiter may already have the old inode open.
            var owner = Encoding.UTF8.GetBytes($"{Environment.ProcessId}\n");
            stream.SetLength(0);
            stream.Write(owner);
            stream.Flush();
        }
        catch (IOException)
        {
        }
        return stream;
    }

    private void Release(string key, Entry entry, FileStream? file)
    {
        file?.Dispose();
        entry.Gate.Release();
        Unreference(key, entry);
    }

    private void Unreference(string key, Entry entry)
    {
        lock (_gate)
        {
            if (--entry.References == 0)
                _entries.Remove(key);
        }
    }

    internal sealed class Entry
    {
        public SemaphoreSlim Gate { get; } = new(1, 1);
        public int References { get; set; }
    }

    public sealed class CloneLock : IDisposable, IAsyncDisposable
    {
        private readonly CloneLockRegistry _owner;
        private readonly Entry _entry;
        private readonly FileStream? _file;
        private int _released;

        internal CloneLock(CloneLockRegistry owner, string key, Entry entry, FileStream? file)
        {
            _owner = owner;
            Key = key;
            _entry = entry;
            _file = file;
        }

        public string Key { get; }
        public bool HoldsLockFile => _file != null;

        public void Dispose()
        {
            if (Interlocked.Exchange(ref _released, 1) == 0)
                _owner.Release(Key, _entry, _file);
        }

        public ValueTask DisposeAsync()
        {
            Dispose();
            return ValueTask.CompletedTask;
        }
    }
}
