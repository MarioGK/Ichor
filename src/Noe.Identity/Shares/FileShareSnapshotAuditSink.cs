using System.Text.Json;
using Noe.Secrets;

namespace Noe.Identity.Shares;

/// <summary>One JSON line per event. No snapshot text or bearer tokens enter this log.</summary>
public sealed class FileShareSnapshotAuditSink(string path) : IShareSnapshotAuditSink
{
    private readonly string _path = Path.GetFullPath(path);
    private readonly Lock _gate = new();

    public ValueTask RecordAsync(ShareSnapshotAuditEvent auditEvent, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        lock (_gate)
        {
            var directory = Path.GetDirectoryName(_path)!;
            Directory.CreateDirectory(directory);
            using var file = PrivateFile.Create(_path, FileMode.Append);
            JsonSerializer.Serialize(file, auditEvent);
            file.WriteByte((byte)'\n');
            file.Flush(flushToDisk: true);
            PrivateFile.SyncDirectory(directory);
        }
        return ValueTask.CompletedTask;
    }
}
