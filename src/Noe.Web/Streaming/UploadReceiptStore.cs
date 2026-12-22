using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Noe.Primitives;

namespace Noe.Web.Streaming;

/// <summary>
/// Bounded, thread-safe upload receipt cache and FIFO-evicted demo content store with optional owner-only CAS receipt
/// persistence. Uses its own lock so uploads do not contend with commands, drafts, or replies.
/// </summary>
internal sealed class UploadReceiptStore
{
    private const string ReceiptDirectoryName = ".receipts";
    private const UnixFileMode OwnerOnlyFile = UnixFileMode.UserRead | UnixFileMode.UserWrite;
    private const UnixFileMode OwnerOnlyDirectory = UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute;

    private readonly Lock _gate = new();
    private readonly Dictionary<ReceiptKey, NoeDemoState.Attachment> _uploads = [];
    private readonly Queue<ReceiptKey> _receiptOrder = [];
    private readonly Dictionary<string, byte[]> _demoContent = new(StringComparer.Ordinal);
    private readonly Queue<string> _demoContentOrder = [];
    private int _storedBytes;

    private readonly record struct ReceiptKey(WorkspaceId Workspace, UserId User, ThreadId? Thread, string Id, string Name);

    /// <summary>
    /// Records an upload receipt scoped to (workspace, user, thread). With <paramref name="casRoot"/> the receipt is also
    /// written to <c>&lt;casRoot&gt;/.receipts/</c> (owner-only files, atomic replace); without it, <paramref name="bytes"/>
    /// are kept as bounded, FIFO-evicted demo content.
    /// </summary>
    public bool StoreUpload(
        WorkspaceId workspace,
        UserId user,
        ThreadId? thread,
        NoeDemoState.Attachment upload,
        byte[]? bytes,
        string? casRoot = null)
    {
        var key = new ReceiptKey(workspace, user, thread, upload.Id, upload.Name);
        lock (_gate)
        {
            if (_uploads.TryGetValue(key, out NoeDemoState.Attachment? existing))
                return existing.Digest == upload.Digest;
            if (bytes is not null && !_demoContent.ContainsKey(upload.Digest))
            {
                if (bytes.Length > NoeDemoState.MaxStoredBytes)
                    return false;

                while ((bytes.Length > NoeDemoState.MaxStoredBytes - _storedBytes
                        || _demoContent.Count >= NoeDemoState.MaxRememberedCommands)
                       && _demoContentOrder.TryDequeue(out string? oldestDigest))
                {
                    if (_demoContent.Remove(oldestDigest, out byte[]? removed))
                        _storedBytes -= removed.Length;
                }

                if (bytes.Length > NoeDemoState.MaxStoredBytes - _storedBytes
                    || _demoContent.Count >= NoeDemoState.MaxRememberedCommands)
                    return false;

                _demoContent.Add(upload.Digest, bytes);
                _demoContentOrder.Enqueue(upload.Digest);
                _storedBytes += bytes.Length;
            }
        }

        if (casRoot is not null)
        {
            if (ReadReceipt(casRoot, key) is { } persisted)
            {
                if (persisted.Digest != upload.Digest)
                    return false;
            }
            else
            {
                WriteReceipt(casRoot, key, upload);
            }
        }

        lock (_gate)
            RememberReceiptUnsafe(key, upload);
        return true;
    }

    public bool HasDemoContent(string digest)
    {
        lock (_gate)
            return _demoContent.ContainsKey(digest);
    }

    /// <summary>A receipt for this exact (workspace, user, thread or unthreaded, id, name), from memory or the persisted receipts.</summary>
    public NoeDemoState.Attachment? FindUpload(
        WorkspaceId workspace,
        UserId user,
        ThreadId thread,
        string id,
        string name,
        string? casRoot = null)
    {
        ReceiptKey threaded = new(workspace, user, thread, id, name);
        ReceiptKey unthreaded = new(workspace, user, null, id, name);
        lock (_gate)
        {
            if ((_uploads.GetValueOrDefault(threaded) ?? _uploads.GetValueOrDefault(unthreaded)) is { } cached)
                return cached;
        }

        if (casRoot is null)
            return null;

        foreach (ReceiptKey key in (ReadOnlySpan<ReceiptKey>)[threaded, unthreaded])
        {
            if (ReadReceipt(casRoot, key) is { } persisted)
            {
                lock (_gate)
                    RememberReceiptUnsafe(key, persisted);
                return persisted;
            }
        }

        return null;
    }

    // Keep only recent receipts in memory. Evicting a cached receipt never deletes the persisted receipt or CAS data.
    private void RememberReceiptUnsafe(ReceiptKey key, NoeDemoState.Attachment upload)
    {
        if (_uploads.ContainsKey(key))
            return;
        if (_uploads.Count >= NoeDemoState.MaxRememberedCommands && _receiptOrder.TryDequeue(out ReceiptKey oldest))
            _uploads.Remove(oldest);
        _uploads.Add(key, upload);
        _receiptOrder.Enqueue(key);
    }

    private static string ReceiptPath(string casRoot, ReceiptKey key)
    {
        // The file name is a digest of the full scope: untrusted ids and names never become path segments.
        string scope = string.Join('\n', key.Workspace.Value, key.User.Value, key.Thread?.Value ?? string.Empty, key.Id, key.Name);
        string name = Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(scope))) + ".json";
        return Path.Combine(Path.GetFullPath(casRoot), ReceiptDirectoryName, name);
    }

    private static NoeDemoState.Attachment? ReadReceipt(string casRoot, ReceiptKey key)
    {
        string path = ReceiptPath(casRoot, key);
        if (!File.Exists(path) || (File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0)
            return null;

        try
        {
            byte[] bytes = File.ReadAllBytes(path);
            if (bytes.Length > 4096)
                return null;
            using JsonDocument document = JsonDocument.Parse(bytes);
            JsonElement root = document.RootElement;
            string? Field(string name) => root.ValueKind == JsonValueKind.Object
                && root.TryGetProperty(name, out JsonElement value) && value.ValueKind == JsonValueKind.String ? value.GetString() : null;

            // The file name is only a lookup key: the stored scope must match exactly.
            string? digest = Field("digest");
            if (Field("workspace") != key.Workspace.Value || Field("user") != key.User.Value
                || Field("thread") != key.Thread?.Value || Field("id") != key.Id || Field("name") != key.Name
                || !Sha256Digest.TryParse(digest, out _)
                || !root.TryGetProperty("size", out JsonElement size) || !size.TryGetInt64(out long length) || length < 0
                || Field("contentType") is not { Length: > 0 } contentType)
                return null;
            var receipt = new NoeDemoState.Attachment(digest!, key.Name, length, contentType);
            return receipt.Id == key.Id ? receipt : null;
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or JsonException)
        {
            return null;
        }
    }

    private static void WriteReceipt(string casRoot, ReceiptKey key, NoeDemoState.Attachment upload)
    {
        string path = ReceiptPath(casRoot, key);
        string directory = Path.GetDirectoryName(path)!;
        if (OperatingSystem.IsWindows())
        {
            Directory.CreateDirectory(directory);
        }
        else
        {
            Directory.CreateDirectory(directory, OwnerOnlyDirectory);
            File.SetUnixFileMode(directory, OwnerOnlyDirectory);
        }

        string temp = Path.Combine(directory, $".{Guid.NewGuid():N}.tmp");
        try
        {
            var options = new FileStreamOptions { Mode = FileMode.CreateNew, Access = FileAccess.Write, Share = FileShare.None };
            if (!OperatingSystem.IsWindows())
                options.UnixCreateMode = OwnerOnlyFile;
            using (var stream = new FileStream(temp, options))
            {
                using (var writer = new Utf8JsonWriter(stream))
                {
                    writer.WriteStartObject();
                    writer.WriteString("workspace", key.Workspace.Value);
                    writer.WriteString("user", key.User.Value);
                    if (key.Thread is { } thread)
                        writer.WriteString("thread", thread.Value);
                    writer.WriteString("id", key.Id);
                    writer.WriteString("name", key.Name);
                    writer.WriteString("digest", upload.Digest);
                    writer.WriteNumber("size", upload.Size);
                    writer.WriteString("contentType", upload.ContentType);
                    writer.WriteEndObject();
                }

                stream.Flush(flushToDisk: true);
            }

            File.Move(temp, path, overwrite: true);
        }
        finally
        {
            if (File.Exists(temp))
                File.Delete(temp);
        }
    }
}
