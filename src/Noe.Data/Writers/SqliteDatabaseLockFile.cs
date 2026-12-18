using System.Text;

namespace Noe.Data.Writers;

public sealed class SqliteDatabaseLockFile : IDisposable
{
    private readonly FileStream _file;

    public SqliteDatabaseLockFile(string databasePath)
    {
        var path = Path.GetFullPath(databasePath) + ".lock";
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        try
        {
            _file = new FileStream(path, FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None);
        }
        catch (IOException error)
        {
            throw new IOException($"Cannot acquire SQLite writer lock '{path}'. Check whether another Noe process owns the database.", error);
        }

        try
        {
            _file.SetLength(0);
            _file.Write(Encoding.UTF8.GetBytes(
                $"pid={Environment.ProcessId} host={Environment.MachineName} started={DateTimeOffset.UtcNow:O}\n"));
            _file.Flush();
        }
        catch
        {
            _file.Dispose();
            throw;
        }
    }

    // Leave the inode in place. Unlinking after close could remove a new owner's lock.
    public void Dispose() => _file.Dispose();
}
