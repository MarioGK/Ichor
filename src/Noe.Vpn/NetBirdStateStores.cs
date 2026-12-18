using System.Collections.Concurrent;
using System.Collections.Immutable;
using System.Globalization;
using System.Text.Json;
using System.Text.Json.Serialization.Metadata;
using Noe.Primitives;

namespace Noe.Vpn;

public interface INetBirdIdentityBindingStore
{
    string? Get(PeerId noePeerId);

    /// <summary>Atomically bind the pair or reject a conflicting association.</summary>
    void Bind(PeerId noePeerId, string netBirdPeerId);
}

/// <summary>Contains only management metadata, never the setup key itself.</summary>
public sealed record NetBirdSetupKeyMetadata(
    string KeyId, ImmutableArray<string> OriginalGroups, DateTimeOffset RevokeAtUtc, bool Revoked)
{
    // Metadata written before generation-aware recovery starts at generation zero.
    public long RescheduleGeneration { get; init; }
}

public interface INetBirdSetupKeyStore
{
    NetBirdSetupKeyMetadata? Get(string keyId);
    void Save(NetBirdSetupKeyMetadata entry);
    IReadOnlyList<NetBirdSetupKeyMetadata> ListPending();
}

/// <summary>Atomic, restart-safe bindings. Explicit construction without a directory selects memory.</summary>
public sealed class NetBirdIdentityBindingStore : INetBirdIdentityBindingStore
{
    private readonly Lock _gate = new();
    private readonly Dictionary<string, string> _bindings = new(StringComparer.Ordinal);
    private readonly string? _path;

    public NetBirdIdentityBindingStore(string? dataDirectory = null)
        : this(dataDirectory is null ? null : NetBirdStateFiles.DirectoryPath(dataDirectory)) { }

    internal NetBirdIdentityBindingStore(DirectoryInfo? directory) =>
        _path = directory is null ? null : Path.Combine(directory.FullName, "identity-bindings.json");

    public string? Get(PeerId noePeerId)
    {
        lock (_gate)
            return Read().GetValueOrDefault(noePeerId.Value);
    }

    public void Bind(PeerId noePeerId, string netBirdPeerId)
    {
        NetBirdArgGuard.ValidateExternalId(netBirdPeerId, nameof(netBirdPeerId));
        lock (_gate)
        {
            // Serialize the read/compare/replace across providers sharing a directory too.
            if (_path is not null)
                NetBirdStateFiles.EnsureDirectory(Path.GetDirectoryName(_path)!);
            using var writer = _path is null ? null
                : File.Open(_path + ".lock", FileMode.OpenOrCreate, FileAccess.Write, FileShare.None);
            var bindings = Read();
            if (bindings.TryGetValue(noePeerId.Value, out var existing) && existing == netBirdPeerId)
                return;
            if (bindings.ContainsKey(noePeerId.Value) || bindings.ContainsValue(netBirdPeerId))
                throw new InvalidOperationException("NetBird peer identity conflicts with an existing Noe binding.");

            bindings.Add(noePeerId.Value, netBirdPeerId);
            if (_path is not null)
                NetBirdStateFiles.Write(_path, bindings, NetBirdJsonContext.Default.DictionaryStringString);
        }
    }

    private Dictionary<string, string> Read() => _path is null
        ? _bindings
        : NetBirdStateFiles.Read(_path, NetBirdJsonContext.Default.DictionaryStringString) ?? new(StringComparer.Ordinal);
}

/// <summary>One replaceable file per key when persistent, so unrelated updates cannot overwrite one another.</summary>
public sealed class NetBirdSetupKeyStore : INetBirdSetupKeyStore
{
    private readonly Lock _gate = new();
    private readonly ConcurrentDictionary<string, NetBirdSetupKeyMetadata> _keys = new(StringComparer.Ordinal);
    private readonly Dictionary<string, string> _handledDeadLetters = new(StringComparer.Ordinal);
    private readonly string? _directory;

    public NetBirdSetupKeyStore(string? dataDirectory = null)
        : this(dataDirectory is null ? null : NetBirdStateFiles.DirectoryPath(dataDirectory)) { }

    internal NetBirdSetupKeyStore(DirectoryInfo? directory) => _directory = directory?.FullName;

    public NetBirdSetupKeyMetadata? Get(string keyId)
    {
        if (_directory is null)
            return _keys.GetValueOrDefault(keyId);

        var entry = NetBirdStateFiles.Read(KeyPath(keyId), NetBirdJsonContext.Default.NetBirdSetupKeyMetadata);
        if (entry is not null && entry.KeyId != keyId)
            throw new InvalidDataException("NetBird setup key metadata does not match its ID.");
        return entry;
    }

    public void Save(NetBirdSetupKeyMetadata entry)
    {
        lock (_gate)
        {
            // A concurrent manual revocation can finish while the worker is rescheduling a pending key.
            // Guard against regressing RescheduleGeneration on pending entries.
            if (!entry.Revoked)
            {
                var existing = Get(entry.KeyId);
                if (entry.RescheduleGeneration > 0 && existing is { Revoked: true })
                    return;
                if (existing is { Revoked: false } && existing.RescheduleGeneration > entry.RescheduleGeneration)
                    return;
            }
            if (_directory is null)
                _keys[entry.KeyId] = entry;
            else
            {
                NetBirdStateFiles.EnsureDirectory(_directory);
                NetBirdStateFiles.Write(KeyPath(entry.KeyId), entry, NetBirdJsonContext.Default.NetBirdSetupKeyMetadata);
            }
        }
    }

    public IReadOnlyList<NetBirdSetupKeyMetadata> ListPending()
    {
        if (_directory is null)
            return _keys.Values.Where(k => !k.Revoked).ToArray();

        if (!Directory.Exists(_directory))
            return [];

        List<NetBirdSetupKeyMetadata> pending = [];
        foreach (var path in Directory.EnumerateFiles(_directory, "setup-key-*.json"))
        {
            var entry = NetBirdStateFiles.Read(path, NetBirdJsonContext.Default.NetBirdSetupKeyMetadata);
            if (entry is { Revoked: false })
                pending.Add(entry);
        }
        return pending;
    }

    internal IReadOnlySet<long> GetHandledDeadLetterIds()
    {
        lock (_gate)
        {
            var handled = ReadHandledDeadLetters();
            var ids = new HashSet<long>(handled.Count);
            foreach (var raw in handled.Keys)
            {
                if (long.TryParse(raw, NumberStyles.Integer, CultureInfo.InvariantCulture, out long id))
                    ids.Add(id);
            }
            return ids;
        }
    }

    internal void MarkDeadLettersHandled(IEnumerable<(long Id, string KeyId)> entries)
    {
        lock (_gate)
        {
            var handled = ReadHandledDeadLetters();
            bool changed = false;
            foreach (var (id, keyId) in entries)
            {
                if (handled.TryAdd(id.ToString(CultureInfo.InvariantCulture), keyId))
                    changed = true;
            }
            if (!changed || _directory is null)
                return;

            NetBirdStateFiles.EnsureDirectory(_directory);
            NetBirdStateFiles.Write(HandledDeadLettersPath, handled, NetBirdJsonContext.Default.DictionaryStringString);
        }
    }

    private Dictionary<string, string> ReadHandledDeadLetters() => _directory is null
        ? _handledDeadLetters
        : NetBirdStateFiles.Read(HandledDeadLettersPath, NetBirdJsonContext.Default.DictionaryStringString)
            ?? new(StringComparer.Ordinal);

    private string HandledDeadLettersPath => Path.Combine(_directory!, "handled-dead-letters.json");

    private string KeyPath(string id) => Path.Combine(_directory!, $"setup-key-{Sha256Digest.Compute(id).Value}.json");
}

internal static class NetBirdStateFiles
{
    public static DirectoryInfo DirectoryPath(string dataDirectory)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(dataDirectory);
        return new DirectoryInfo(Path.Combine(dataDirectory, "netbird"));
    }

    public static void EnsureDirectory(string path)
    {
        if (OperatingSystem.IsWindows())
            Directory.CreateDirectory(path);
        else
            Directory.CreateDirectory(path, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
    }

    public static T? Read<T>(string path, JsonTypeInfo<T> type) where T : class
    {
        try
        {
            using var file = File.Open(path, FileMode.Open, FileAccess.Read, FileShare.Read | FileShare.Delete);
            return JsonSerializer.Deserialize(file, type)
                ?? throw new InvalidDataException("NetBird state file contains no data.");
        }
        catch (FileNotFoundException)
        {
            return null;
        }
        catch (DirectoryNotFoundException)
        {
            return null;
        }
    }

    public static void Write<T>(string path, T value, JsonTypeInfo<T> type)
    {
        string temp = $"{path}.{Guid.NewGuid():N}.tmp";
        var options = new FileStreamOptions { Mode = FileMode.CreateNew, Access = FileAccess.Write, Share = FileShare.None };
        if (!OperatingSystem.IsWindows())
            options.UnixCreateMode = UnixFileMode.UserRead | UnixFileMode.UserWrite;
        try
        {
            using (var file = new FileStream(temp, options))
            {
                JsonSerializer.Serialize(file, value, type);
                file.Flush(flushToDisk: true);
            }
            File.Move(temp, path, overwrite: true);
        }
        finally
        {
            File.Delete(temp);
        }
    }
}
