using Noe.Data.Internal;

namespace Noe.Data.Backup;

/// <summary>
/// Atomically publishes a fully staged and verified restore directory onto the target path, with rollback-safe
/// handling for mount points and cross-device moves.
/// </summary>
internal static class StagedDirectoryPublisher
{
    /// <summary>
    /// Publishes the fully verified staging directory as <paramref name="targetDataDir"/> by rename. A missing target is
    /// created by the rename itself; an empty one is replaced; a non-empty one (only with <paramref name="forceEmpty"/>) is
    /// first moved aside to a hidden sibling, put back if the publish fails, and deleted once the publish succeeded.
    /// A target that cannot be removed or renamed (a mount point) receives the staged entries instead.
    /// </summary>
    public static void PublishStagedRestore(string stagingDir, string targetDataDir, bool forceEmpty)
    {
        // Re-checked right before the target is created or replaced: a link planted since the entry check (even a
        // dangling one, which Directory.Exists does not see) must never be followed or renamed onto (R-REDATA M1).
        BackupPathGuard.RejectLink(targetDataDir);

        if (!Directory.Exists(targetDataDir))
        {
            Directory.Move(stagingDir, targetDataDir);
            return;
        }

        bool hasEntries = Directory.EnumerateFileSystemEntries(targetDataDir).Any();
        if (hasEntries && !forceEmpty)
            throw new RestoreTargetNotEmptyException(targetDataDir);

        if (!hasEntries)
        {
            try
            {
                // Non-recursive: fails rather than deleting anything that appeared meanwhile.
                Directory.Delete(targetDataDir, recursive: false);
            }
            catch (IOException ex) when (Directory.Exists(targetDataDir))
            {
                if (Directory.EnumerateFileSystemEntries(targetDataDir).Any())
                    throw new RestoreTargetNotEmptyException(targetDataDir);
                if (!IsUnreplaceableDirectoryError(ex))
                    throw;

                // An empty target that cannot be removed (a mount point): move the staged entries into it.
                MoveStagedEntriesInto(stagingDir, targetDataDir);
                return;
            }

            Directory.Move(stagingDir, targetDataDir);
            return;
        }

        var displaced = Path.Combine(
            Path.GetDirectoryName(targetDataDir)!,
            RestoreService.ReplacedDirectoryPrefix + Guid.CreateVersion7().ToString("N"));
        try
        {
            Directory.Move(targetDataDir, displaced);
        }
        catch (IOException ex) when (IsUnreplaceableDirectoryError(ex) && Directory.Exists(targetDataDir) && !Directory.Exists(displaced))
        {
            // Only a target that cannot be renamed because it is a mount point (EBUSY) or sits on another device (EXDEV)
            // is cleared in place (R-REDATA M2): any other rename failure (permissions, open files, I/O errors) leaves
            // the target untouched and fails the restore. ForceEmpty then clears it and receives the entries.
            ClearDirectoryContents(targetDataDir);
            MoveStagedEntriesInto(stagingDir, targetDataDir);
            return;
        }

        try
        {
            Directory.Move(stagingDir, targetDataDir);
        }
        catch
        {
            if (!Directory.Exists(targetDataDir))
                Directory.Move(displaced, targetDataDir);
            throw;
        }

        // The restore is published; failing to remove the replaced contents must not report it as failed.
        StorageFileSystem.TryDeleteDirectory(displaced);
    }

    /// <summary>
    /// Fallback publish into an existing, empty target that cannot be replaced. The quarantine record goes first, and
    /// <c>noe.db</c> was quarantined in staging; if any move fails, everything moved so far is removed again, leaving the
    /// target empty as it was.
    /// </summary>
    public static void MoveStagedEntriesInto(string stagingDir, string targetDataDir)
    {
        var entries = Directory.EnumerateFileSystemEntries(stagingDir)
            .OrderBy(static e => string.Equals(Path.GetFileName(e), RestoreQuarantineState.QuarantineFileName, StringComparison.Ordinal) ? 0 : 1)
            .ThenBy(static e => e, StringComparer.Ordinal)
            .ToArray();

        var moved = new List<string>(entries.Length);
        try
        {
            foreach (var entry in entries)
            {
                var destination = Path.Combine(targetDataDir, Path.GetFileName(entry));
                try
                {
                    if (Directory.Exists(entry))
                    {
                        MoveDirectoryAcrossVolumes(entry, destination, moved);
                    }
                    else
                    {
                        File.Move(entry, destination); // copies, then deletes, across filesystems
                        moved.Add(destination);
                        // A cross-device File.Move copies without syncing: make the published bytes durable.
                        StorageFileSystem.FlushFile(destination);
                    }
                }
                catch when (!moved.Contains(destination) && Path.Exists(destination))
                {
                    // The target was empty, so anything at `destination` is a partial copy of `entry` (e.g. File.Move
                    // copied, then failed to delete the source): roll it back with the rest.
                    moved.Add(destination);
                    throw;
                }
            }

            // Directory entries created in the target (and, for copied directories, below it) must be durable too.
            StorageFileSystem.FlushDirectoryTree(targetDataDir);
        }
        catch
        {
            foreach (var destination in moved)
                StorageFileSystem.TryDeleteEntry(destination);
            throw;
        }
    }

    /// <summary>
    /// True when a rename/remove of a directory failed because the directory cannot be replaced at all: it is a mount
    /// point or otherwise busy (POSIX <c>EBUSY</c>, Windows <c>ERROR_BUSY</c>) or the move would cross devices (POSIX
    /// <c>EXDEV</c>, Windows <c>ERROR_NOT_SAME_DEVICE</c>). Anything else (permissions, files held open, I/O errors) is
    /// not, and must fail the restore with the target untouched (R-REDATA M2).
    /// </summary>
    public static bool IsUnreplaceableDirectoryError(IOException exception)
    {
        if (OperatingSystem.IsWindows())
        {
            const int ErrorNotSameDevice = 17;
            const int ErrorBusy = 170;
            int hresult = exception.HResult;
            bool isWin32 = (hresult & unchecked((int)0xFFFF0000)) == unchecked((int)0x80070000);
            int code = hresult & 0xFFFF;
            return isWin32 && code is ErrorNotSameDevice or ErrorBusy;
        }

        const int Ebusy = 16;
        const int Exdev = 18;
        return exception.HResult is Ebusy or Exdev;
    }

    /// <summary>
    /// Moves the directory <paramref name="source"/> to <paramref name="destination"/>, copying (durably) then deleting
    /// the source when they are on different filesystems. <paramref name="destination"/> is recorded in
    /// <paramref name="moved"/> as soon as it holds a complete copy and before the source is deleted, so a failed delete
    /// still rolls the copy back (R-REDATA M2); a failed copy removes its partial destination before rethrowing.
    /// </summary>
    private static void MoveDirectoryAcrossVolumes(string source, string destination, List<string> moved)
    {
        try
        {
            Directory.Move(source, destination);
            moved.Add(destination);
            return;
        }
        catch (IOException ex) when (IsUnreplaceableDirectoryError(ex) && Directory.Exists(source) && !Path.Exists(destination))
        {
            // Directory.Move cannot cross filesystems: copy, then remove the source.
        }

        try
        {
            CopyDirectory(source, destination);
        }
        catch
        {
            StorageFileSystem.TryDeleteEntry(destination);
            throw;
        }

        moved.Add(destination);
        Directory.Delete(source, recursive: true);
    }

    /// <summary>Recursively copies <paramref name="source"/>, flushing every copied file to disk. Symlinks are never followed.</summary>
    private static void CopyDirectory(string source, string destination)
    {
        StorageFileSystem.CreatePrivateDirectory(destination);
        foreach (var file in Directory.EnumerateFiles(source))
        {
            BackupPathGuard.RejectLink(file);
            StorageFileSystem.CopyFileDurable(file, Path.Combine(destination, Path.GetFileName(file)));
        }

        foreach (var directory in Directory.EnumerateDirectories(source))
        {
            BackupPathGuard.RejectLink(directory);
            CopyDirectory(directory, Path.Combine(destination, Path.GetFileName(directory)));
        }
    }

    private static void ClearDirectoryContents(string directory)
    {
        foreach (var entry in Directory.EnumerateFileSystemEntries(directory))
        {
            if (StorageFileSystem.IsLink(entry))
            {
                // Remove the link itself; never follow it.
                StorageFileSystem.UnlinkFileOrLink(entry);
            }
            else if (Directory.Exists(entry))
            {
                Directory.Delete(entry, recursive: true);
            }
            else
            {
                File.Delete(entry);
            }
        }
    }
}
