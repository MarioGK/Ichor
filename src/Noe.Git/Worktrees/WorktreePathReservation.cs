using System.Diagnostics.CodeAnalysis;
using Noe.Git.Guards;

namespace Noe.Git.Worktrees;

public sealed class WorktreePathConflictException(string path)
    : IOException($"The worktree path '{path}' is already reserved.")
{
    public string ReservedPath { get; } = path;
}

/// <summary>
/// Hands out exclusive claims on worktree paths below a root. A claim is held in this process and
/// through a <c>.noe-lock</c> file under <c>&lt;root&gt;/.noe-locks</c>, so other processes using the same root
/// see it too. Paths are contained: parent traversal and links that could leave the root are refused.
/// </summary>
public sealed class WorktreePathReserver
{
    public const string LockDirectoryName = ".noe-locks";

    private readonly Lock _gate = new();
    private readonly Dictionary<string, WorktreePathReservation> _active = new(StringComparer.Ordinal);

    public WorktreePathReserver(string root)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(root);
        Directory.CreateDirectory(root);
        Root = WorktreePath.Canonicalize(root);
        LockDirectory = Path.Combine(Root, LockDirectoryName);
    }

    public string Root { get; }
    public string LockDirectory { get; }

    /// <summary>Validates containment and returns the absolute path a reservation would hold.</summary>
    public string Resolve(string path)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(path);
        if (path.Contains('\0'))
            throw new ArgumentException("Paths cannot contain NUL.", nameof(path));
        // Rejects "..", paths outside the root and links at any existing level.
        SymlinkGuard.EnsureNoEscapingSymlinks(Root, path);
        var full = Path.TrimEndingDirectorySeparator(Path.GetFullPath(path, Root));
        if (full == Root)
            throw new ArgumentException("The reservation root itself cannot be reserved.", nameof(path));
        if (!WorktreePath.IsWithin(Root, full) || WorktreePath.IsWithin(LockDirectory, full))
            throw new UnauthorizedAccessException("Path is outside the reservation root.");
        return full;
    }

    public bool TryReserve(string path, [NotNullWhen(true)] out WorktreePathReservation? reservation)
    {
        var full = Resolve(path);
        reservation = null;
        lock (_gate)
        {
            // Nested worktrees would let one holder change another's files.
            foreach (var existing in _active.Keys)
                if (WorktreePath.IsWithin(existing, full) || WorktreePath.IsWithin(full, existing))
                    return false;

            Directory.CreateDirectory(LockDirectory);
            var stream = CloneLockRegistry.TryOpenExclusive(Path.Combine(LockDirectory, WorktreePath.LockFileName(full)));
            if (stream == null)
                return false;
            reservation = new WorktreePathReservation(this, full, stream);
            _active.Add(full, reservation);
        }
        return true;
    }

    public WorktreePathReservation Reserve(string path) =>
        TryReserve(path, out var reservation) ? reservation : throw new WorktreePathConflictException(Resolve(path));

    public bool IsReserved(string path)
    {
        var full = Resolve(path);
        lock (_gate)
            return _active.ContainsKey(full);
    }

    internal void Release(WorktreePathReservation reservation, FileStream lockFile)
    {
        lock (_gate)
        {
            // Unlock before forgetting the claim so an immediate re-reservation here cannot fail on the file.
            lockFile.Dispose();
            if (_active.TryGetValue(reservation.Path, out var current) && ReferenceEquals(current, reservation))
                _active.Remove(reservation.Path);
        }
    }
}

public sealed class WorktreePathReservation : IDisposable
{
    private readonly WorktreePathReserver _owner;
    private readonly FileStream _lock;
    private int _released;

    internal WorktreePathReservation(WorktreePathReserver owner, string path, FileStream lockFile)
    {
        _owner = owner;
        Path = path;
        _lock = lockFile;
    }

    public string Root => _owner.Root;
    public string Path { get; }
    public string RelativePath => System.IO.Path.GetRelativePath(Root, Path);
    public bool IsReleased => Volatile.Read(ref _released) != 0;

    /// <summary>Repeats the containment check just before the path is used.</summary>
    public void EnsureContained()
    {
        ObjectDisposedException.ThrowIf(IsReleased, this);
        SymlinkGuard.EnsureNoEscapingSymlinks(Root, Path);
    }

    public void Dispose()
    {
        if (Interlocked.Exchange(ref _released, 1) != 0)
            return;
        _owner.Release(this, _lock);
    }
}
