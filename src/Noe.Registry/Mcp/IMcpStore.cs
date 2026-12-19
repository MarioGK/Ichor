using System.Text;
using System.Text.Json;
using Noe.Contracts.Mesh;
using Noe.Primitives;
using Noe.Primitives.Serialization;

namespace Noe.Registry.Mcp;

/// <summary>
/// Persistence abstraction for MCP server registrations and OAuth grant metadata.
/// Implementations enforce nullable scope uniqueness on <c>(Scope, ScopeId, Name)</c>.
/// </summary>
public interface IMcpStore
{
    ValueTask<McpServerRecord?> GetServerAsync(McpServerId serverId, CancellationToken ct = default);

    ValueTask<McpServerRecord?> GetServerByScopeAndNameAsync(
        McpScope scope,
        string? scopeId,
        string name,
        CancellationToken ct = default);

    ValueTask<IReadOnlyList<McpServerRecord>> ListServersAsync(CancellationToken ct = default);

    ValueTask UpsertServerAsync(McpServerRecord record, CancellationToken ct = default);

    ValueTask<bool> DeleteServerAsync(McpServerId serverId, CancellationToken ct = default);

    ValueTask<McpOAuthGrant?> GetGrantAsync(GrantId grantId, CancellationToken ct = default);

    ValueTask<IReadOnlyList<McpOAuthGrant>> ListGrantsAsync(CancellationToken ct = default);

    ValueTask UpsertGrantAsync(McpOAuthGrant grant, CancellationToken ct = default);
}

internal static class McpScopeKey
{
    public static (McpScope Scope, string ScopeId, string Name) Create(McpScope scope, string? scopeId, string name)
        => (scope, scope == McpScope.Global ? string.Empty : scopeId ?? string.Empty, name.Trim().ToLowerInvariant());
}

/// <summary>
/// Thread-safe in-memory implementation of <see cref="IMcpStore"/>.
/// </summary>
public sealed class InMemoryMcpStore : IMcpStore
{
    private readonly Lock _gate = new();
    private readonly Dictionary<McpServerId, McpServerRecord> _servers = new();
    private readonly Dictionary<(McpScope Scope, string ScopeId, string Name), McpServerId> _scopeIndex = new();
    private readonly Dictionary<GrantId, McpOAuthGrant> _grants = new();

    public ValueTask<McpServerRecord?> GetServerAsync(McpServerId serverId, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        lock (_gate)
        {
            return ValueTask.FromResult(_servers.GetValueOrDefault(serverId));
        }
    }

    public ValueTask<McpServerRecord?> GetServerByScopeAndNameAsync(
        McpScope scope,
        string? scopeId,
        string name,
        CancellationToken ct = default)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(name);
        ct.ThrowIfCancellationRequested();
        var key = McpScopeKey.Create(scope, scopeId, name);
        lock (_gate)
        {
            return _scopeIndex.TryGetValue(key, out var id) && _servers.TryGetValue(id, out var record)
                ? ValueTask.FromResult<McpServerRecord?>(record)
                : ValueTask.FromResult<McpServerRecord?>(null);
        }
    }

    public ValueTask<IReadOnlyList<McpServerRecord>> ListServersAsync(CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        lock (_gate)
        {
            var result = _servers.Values
                .OrderBy(static s => s.Scope)
                .ThenBy(static s => s.ScopeId ?? string.Empty, StringComparer.Ordinal)
                .ThenBy(static s => s.Name, StringComparer.OrdinalIgnoreCase)
                .ThenBy(static s => s.ServerId.Value, StringComparer.Ordinal)
                .ToArray();
            return ValueTask.FromResult<IReadOnlyList<McpServerRecord>>(result);
        }
    }

    public ValueTask UpsertServerAsync(McpServerRecord record, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(record);
        ct.ThrowIfCancellationRequested();
        var newKey = McpScopeKey.Create(record.Scope, record.ScopeId, record.Name);
        lock (_gate)
        {
            if (_scopeIndex.TryGetValue(newKey, out var existingId) && existingId != record.ServerId)
            {
                throw new InvalidOperationException(
                    $"Duplicate MCP server registration for scope ({record.Scope}, {record.ScopeId ?? "<global>"}, '{record.Name}').");
            }

            if (_servers.TryGetValue(record.ServerId, out var previous))
            {
                var oldKey = McpScopeKey.Create(previous.Scope, previous.ScopeId, previous.Name);
                if (oldKey != newKey)
                {
                    _scopeIndex.Remove(oldKey);
                }
            }

            _servers[record.ServerId] = record;
            _scopeIndex[newKey] = record.ServerId;
        }

        return ValueTask.CompletedTask;
    }

    public ValueTask<bool> DeleteServerAsync(McpServerId serverId, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        lock (_gate)
        {
            if (!_servers.Remove(serverId, out var removed))
            {
                return ValueTask.FromResult(false);
            }

            _scopeIndex.Remove(McpScopeKey.Create(removed.Scope, removed.ScopeId, removed.Name));
            return ValueTask.FromResult(true);
        }
    }

    public ValueTask<McpOAuthGrant?> GetGrantAsync(GrantId grantId, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        lock (_gate)
        {
            return ValueTask.FromResult(_grants.GetValueOrDefault(grantId));
        }
    }

    public ValueTask<IReadOnlyList<McpOAuthGrant>> ListGrantsAsync(CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        lock (_gate)
        {
            var result = _grants.Values
                .OrderBy(static g => g.GrantId.Value, StringComparer.Ordinal)
                .ToArray();
            return ValueTask.FromResult<IReadOnlyList<McpOAuthGrant>>(result);
        }
    }

    public ValueTask UpsertGrantAsync(McpOAuthGrant grant, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(grant);
        ct.ThrowIfCancellationRequested();
        lock (_gate)
        {
            _grants[grant.GrantId] = grant;
        }

        return ValueTask.CompletedTask;
    }
}

/// <summary>
/// Thread-safe, atomic JSON file-backed implementation of <see cref="IMcpStore"/>.
/// Persists via temp file + fsync + atomic rename so partial writes cannot corrupt registry state.
/// </summary>
public sealed class JsonFileMcpStore : IMcpStore
{
    private readonly string _filePath;
    private readonly SemaphoreSlim _gate = new(1, 1);
    private readonly Dictionary<McpServerId, McpServerRecord> _servers = new();
    private readonly Dictionary<(McpScope Scope, string ScopeId, string Name), McpServerId> _scopeIndex = new();
    private readonly Dictionary<GrantId, McpOAuthGrant> _grants = new();

    public JsonFileMcpStore(string filePath)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(filePath);
        _filePath = Path.GetFullPath(filePath);
    }

    public async ValueTask<McpServerRecord?> GetServerAsync(McpServerId serverId, CancellationToken ct = default)
    {
        await _gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            using var lease = await RegistryFileLock.AcquireAsync(_filePath, ct).ConfigureAwait(false);
            await ReloadLockedAsync(ct).ConfigureAwait(false);
            return _servers.GetValueOrDefault(serverId);
        }
        finally
        {
            _gate.Release();
        }
    }

    public async ValueTask<McpServerRecord?> GetServerByScopeAndNameAsync(
        McpScope scope,
        string? scopeId,
        string name,
        CancellationToken ct = default)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(name);
        var key = McpScopeKey.Create(scope, scopeId, name);
        await _gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            using var lease = await RegistryFileLock.AcquireAsync(_filePath, ct).ConfigureAwait(false);
            await ReloadLockedAsync(ct).ConfigureAwait(false);
            return _scopeIndex.TryGetValue(key, out var id) && _servers.TryGetValue(id, out var record)
                ? record
                : null;
        }
        finally
        {
            _gate.Release();
        }
    }

    public async ValueTask<IReadOnlyList<McpServerRecord>> ListServersAsync(CancellationToken ct = default)
    {
        await _gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            using var lease = await RegistryFileLock.AcquireAsync(_filePath, ct).ConfigureAwait(false);
            await ReloadLockedAsync(ct).ConfigureAwait(false);
            return _servers.Values
                .OrderBy(static s => s.Scope)
                .ThenBy(static s => s.ScopeId ?? string.Empty, StringComparer.Ordinal)
                .ThenBy(static s => s.Name, StringComparer.OrdinalIgnoreCase)
                .ThenBy(static s => s.ServerId.Value, StringComparer.Ordinal)
                .ToArray();
        }
        finally
        {
            _gate.Release();
        }
    }

    public async ValueTask UpsertServerAsync(McpServerRecord record, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(record);
        var newKey = McpScopeKey.Create(record.Scope, record.ScopeId, record.Name);
        await _gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            using var lease = await RegistryFileLock.AcquireAsync(_filePath, ct).ConfigureAwait(false);
            await ReloadLockedAsync(ct).ConfigureAwait(false);
            if (_scopeIndex.TryGetValue(newKey, out var existingId) && existingId != record.ServerId)
            {
                throw new InvalidOperationException(
                    $"Duplicate MCP server registration for scope ({record.Scope}, {record.ScopeId ?? "<global>"}, '{record.Name}').");
            }

            var nextServers = _servers.Values
                .Where(s => s.ServerId != record.ServerId)
                .Append(record)
                .ToArray();
            await PersistLockedAsync(nextServers, _grants.Values, ct).ConfigureAwait(false);

            if (_servers.TryGetValue(record.ServerId, out var previous))
            {
                var oldKey = McpScopeKey.Create(previous.Scope, previous.ScopeId, previous.Name);
                if (oldKey != newKey)
                {
                    _scopeIndex.Remove(oldKey);
                }
            }

            _servers[record.ServerId] = record;
            _scopeIndex[newKey] = record.ServerId;
        }
        finally
        {
            _gate.Release();
        }
    }

    public async ValueTask<bool> DeleteServerAsync(McpServerId serverId, CancellationToken ct = default)
    {
        await _gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            using var lease = await RegistryFileLock.AcquireAsync(_filePath, ct).ConfigureAwait(false);
            await ReloadLockedAsync(ct).ConfigureAwait(false);
            if (!_servers.TryGetValue(serverId, out var removed))
            {
                return false;
            }

            var nextServers = _servers.Values
                .Where(s => s.ServerId != serverId)
                .ToArray();
            await PersistLockedAsync(nextServers, _grants.Values, ct).ConfigureAwait(false);

            _servers.Remove(serverId);
            _scopeIndex.Remove(McpScopeKey.Create(removed.Scope, removed.ScopeId, removed.Name));
            return true;
        }
        finally
        {
            _gate.Release();
        }
    }

    public async ValueTask<McpOAuthGrant?> GetGrantAsync(GrantId grantId, CancellationToken ct = default)
    {
        await _gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            using var lease = await RegistryFileLock.AcquireAsync(_filePath, ct).ConfigureAwait(false);
            await ReloadLockedAsync(ct).ConfigureAwait(false);
            return _grants.GetValueOrDefault(grantId);
        }
        finally
        {
            _gate.Release();
        }
    }

    public async ValueTask<IReadOnlyList<McpOAuthGrant>> ListGrantsAsync(CancellationToken ct = default)
    {
        await _gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            using var lease = await RegistryFileLock.AcquireAsync(_filePath, ct).ConfigureAwait(false);
            await ReloadLockedAsync(ct).ConfigureAwait(false);
            return _grants.Values
                .OrderBy(static g => g.GrantId.Value, StringComparer.Ordinal)
                .ToArray();
        }
        finally
        {
            _gate.Release();
        }
    }

    public async ValueTask UpsertGrantAsync(McpOAuthGrant grant, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(grant);
        await _gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            using var lease = await RegistryFileLock.AcquireAsync(_filePath, ct).ConfigureAwait(false);
            await ReloadLockedAsync(ct).ConfigureAwait(false);
            var nextGrants = _grants.Values
                .Where(g => g.GrantId != grant.GrantId)
                .Append(grant)
                .ToArray();
            await PersistLockedAsync(_servers.Values, nextGrants, ct).ConfigureAwait(false);
            _grants[grant.GrantId] = grant;
        }
        finally
        {
            _gate.Release();
        }
    }

    private async ValueTask ReloadLockedAsync(CancellationToken ct)
    {
        // A directory in place of the JSON file is a failed write target, not an empty registry.
        if (Directory.Exists(_filePath)) return;
        _servers.Clear();
        _scopeIndex.Clear();
        _grants.Clear();
        if (File.Exists(_filePath))
        {
            var json = await File.ReadAllTextAsync(_filePath, Encoding.UTF8, ct).ConfigureAwait(false);
            var snapshot = JsonSerializer.Deserialize<PersistedMcpStoreSnapshot>(json, NoeJsonConventions.Options)
                ?? throw new InvalidDataException($"MCP store file '{_filePath}' contained null JSON.");

            foreach (var server in snapshot.Servers)
            {
                _servers[server.ServerId] = server;
                _scopeIndex[McpScopeKey.Create(server.Scope, server.ScopeId, server.Name)] = server.ServerId;
            }

            foreach (var grant in snapshot.Grants)
            {
                _grants[grant.GrantId] = grant;
            }
        }
    }

    private async ValueTask PersistLockedAsync(
        IEnumerable<McpServerRecord> servers,
        IEnumerable<McpOAuthGrant> grants,
        CancellationToken ct)
    {
        var snapshot = new PersistedMcpStoreSnapshot(
            FormatVersion: 1,
            Servers: servers
                .OrderBy(static s => s.Scope)
                .ThenBy(static s => s.ScopeId ?? string.Empty, StringComparer.Ordinal)
                .ThenBy(static s => s.Name, StringComparer.OrdinalIgnoreCase)
                .ThenBy(static s => s.ServerId.Value, StringComparer.Ordinal)
                .ToArray(),
            Grants: grants
                .OrderBy(static g => g.GrantId.Value, StringComparer.Ordinal)
                .ToArray());

        var json = JsonSerializer.Serialize(snapshot, NoeJsonConventions.Options);
        var tempPath = $"{_filePath}.{Guid.NewGuid():N}.tmp";
        try
        {
            var options = new FileStreamOptions
            {
                Mode = FileMode.CreateNew,
                Access = FileAccess.Write,
                Share = FileShare.None,
                BufferSize = 8192,
                Options = FileOptions.Asynchronous
            };
            if (!OperatingSystem.IsWindows())
            {
                options.UnixCreateMode = UnixFileMode.UserRead | UnixFileMode.UserWrite;
            }

            await using (var fs = new FileStream(tempPath, options))
            {
                var bytes = Encoding.UTF8.GetBytes(json);
                await fs.WriteAsync(bytes, ct).ConfigureAwait(false);
                await fs.FlushAsync(ct).ConfigureAwait(false);
                fs.Flush(flushToDisk: true);
            }

            File.Move(tempPath, _filePath, overwrite: true);
        }
        catch
        {
            if (File.Exists(tempPath))
            {
                try
                {
                    File.Delete(tempPath);
                }
                catch
                {
                    // Best-effort cleanup of abandoned temp file.
                }
            }

            throw;
        }
    }

    private sealed record PersistedMcpStoreSnapshot(
        int FormatVersion,
        IReadOnlyList<McpServerRecord> Servers,
        IReadOnlyList<McpOAuthGrant> Grants);
}

/// <summary>All registry clients lock a stable sibling file across reload, mutation and atomic rename.</summary>
internal static class RegistryFileLock
{
    internal static async ValueTask<FileStream> AcquireAsync(string path, CancellationToken ct)
    {
        var directory = Path.GetDirectoryName(path)!;
        if (!Directory.Exists(directory))
        {
            if (OperatingSystem.IsWindows()) Directory.CreateDirectory(directory);
            else Directory.CreateDirectory(directory, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
        }
        for (int attempt = 0; ; attempt++)
        {
            ct.ThrowIfCancellationRequested();
            try
            {
                return new FileStream(path + ".lock", FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None);
            }
            catch (IOException) when (attempt < 250)
            {
                await Task.Delay(20, ct).ConfigureAwait(false);
            }
        }
    }
}
