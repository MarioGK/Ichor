using System.Text.Json;
using Microsoft.Data.Sqlite;
using Noe.Contracts.Agents;
using Noe.Primitives;

namespace Noe.Agents.Stacks;

/// <summary>
/// Persistence seam for <see cref="TaskFolderService"/> (in-memory default; SQLite <c>task_folders</c> implementation plugs in here).
/// </summary>
public interface ITaskFolderStore
{
    Task<TaskFolderDescriptor?> GetAsync(WorkItemId workItemId, CancellationToken ct);
    Task<IReadOnlyList<TaskFolderDescriptor>> ListByWorkspaceAsync(WorkspaceId workspaceId, CancellationToken ct);
    Task<NoeResult<TaskFolderDescriptor>> TryCreateAsync(TaskFolderDescriptor descriptor, CancellationToken ct);
    Task<TaskFolderDescriptor?> UpdateAsync(WorkItemId workItemId, Func<TaskFolderDescriptor, TaskFolderDescriptor> mutate, CancellationToken ct);
    Task<bool> DeleteAsync(WorkItemId workItemId, CancellationToken ct);
}

/// <summary>
/// Thread-safe in-memory <see cref="ITaskFolderStore"/> enforcing unique <c>WorkItemId</c> and
/// unique <c>(SandboxId, FolderPath)</c> constraints.
/// </summary>
public sealed class InMemoryTaskFolderStore : ITaskFolderStore
{
    private readonly Lock _gate = new();
    private readonly Dictionary<WorkItemId, TaskFolderDescriptor> _byWorkItem = [];

    public Task<TaskFolderDescriptor?> GetAsync(WorkItemId workItemId, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        lock (_gate)
        {
            return Task.FromResult(_byWorkItem.GetValueOrDefault(workItemId));
        }
    }

    public Task<IReadOnlyList<TaskFolderDescriptor>> ListByWorkspaceAsync(WorkspaceId workspaceId, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        lock (_gate)
        {
            IReadOnlyList<TaskFolderDescriptor> items = _byWorkItem.Values
                .Where(f => f.WorkspaceId == workspaceId)
                .OrderBy(f => f.WorkItemId.Value, StringComparer.Ordinal)
                .ToArray();
            return Task.FromResult(items);
        }
    }

    public Task<NoeResult<TaskFolderDescriptor>> TryCreateAsync(TaskFolderDescriptor descriptor, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        ArgumentNullException.ThrowIfNull(descriptor);
        lock (_gate)
        {
            if (_byWorkItem.ContainsKey(descriptor.WorkItemId))
            {
                return Task.FromResult(NoeResult<TaskFolderDescriptor>.Failure(
                    NoeErrorCode.Conflict,
                    $"Task folder for work item '{descriptor.WorkItemId.Value}' already exists."));
            }

            if (_byWorkItem.Values.Any(f =>
                f.SandboxId == descriptor.SandboxId &&
                string.Equals(f.FolderPath, descriptor.FolderPath, StringComparison.Ordinal)))
            {
                return Task.FromResult(NoeResult<TaskFolderDescriptor>.Failure(
                    NoeErrorCode.Conflict,
                    $"Task folder path '{descriptor.FolderPath}' is already bound on sandbox '{descriptor.SandboxId.Value}'."));
            }

            _byWorkItem[descriptor.WorkItemId] = descriptor;
            return Task.FromResult(NoeResult<TaskFolderDescriptor>.Success(descriptor));
        }
    }

    public Task<TaskFolderDescriptor?> UpdateAsync(
        WorkItemId workItemId,
        Func<TaskFolderDescriptor, TaskFolderDescriptor> mutate,
        CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        ArgumentNullException.ThrowIfNull(mutate);
        lock (_gate)
        {
            if (!_byWorkItem.TryGetValue(workItemId, out var existing))
                return Task.FromResult<TaskFolderDescriptor?>(null);

            var updated = mutate(existing);
            if (updated.WorkItemId != existing.WorkItemId)
                throw new InvalidOperationException("TaskFolder update cannot alter WorkItemId.");

            _byWorkItem[workItemId] = updated;
            return Task.FromResult<TaskFolderDescriptor?>(updated);
        }
    }

    public Task<bool> DeleteAsync(WorkItemId workItemId, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        lock (_gate)
        {
            return Task.FromResult(_byWorkItem.Remove(workItemId));
        }
    }
}

/// <summary>
/// SQLite-backed <see cref="ITaskFolderStore"/> aligned with the <c>task_folders</c> table schema.
/// </summary>
public sealed class SqliteTaskFolderStore : ITaskFolderStore, IDisposable
{
    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web);

    private readonly string _connectionString;
    private readonly SemaphoreSlim _gate = new(1, 1);
    private volatile bool _initialized;

    public SqliteTaskFolderStore(string connectionString)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(connectionString);
        _connectionString = connectionString;
    }

    public async Task<TaskFolderDescriptor?> GetAsync(WorkItemId workItemId, CancellationToken ct)
    {
        await EnsureSchemaAsync(ct).ConfigureAwait(false);
        await using var conn = await OpenAsync(ct).ConfigureAwait(false);
        await using var cmd = conn.CreateCommand();
        cmd.CommandText = """
            SELECT work_item_id, workspace_id, sandbox_id, folder_path, merge_policy,
                   combined_lease_id, repositories_json, created_at_ms, updated_at_ms
            FROM task_folders
            WHERE work_item_id = $id;
            """;
        cmd.Parameters.AddWithValue("$id", workItemId.Value);
        await using var reader = await cmd.ExecuteReaderAsync(ct).ConfigureAwait(false);
        return await reader.ReadAsync(ct).ConfigureAwait(false) ? ReadDescriptor(reader) : null;
    }

    public async Task<IReadOnlyList<TaskFolderDescriptor>> ListByWorkspaceAsync(WorkspaceId workspaceId, CancellationToken ct)
    {
        await EnsureSchemaAsync(ct).ConfigureAwait(false);
        await using var conn = await OpenAsync(ct).ConfigureAwait(false);
        await using var cmd = conn.CreateCommand();
        cmd.CommandText = """
            SELECT work_item_id, workspace_id, sandbox_id, folder_path, merge_policy,
                   combined_lease_id, repositories_json, created_at_ms, updated_at_ms
            FROM task_folders
            WHERE workspace_id = $workspaceId
            ORDER BY work_item_id ASC;
            """;
        cmd.Parameters.AddWithValue("$workspaceId", workspaceId.Value);

        var items = new List<TaskFolderDescriptor>();
        await using var reader = await cmd.ExecuteReaderAsync(ct).ConfigureAwait(false);
        while (await reader.ReadAsync(ct).ConfigureAwait(false))
        {
            items.Add(ReadDescriptor(reader));
        }

        return items;
    }

    public async Task<NoeResult<TaskFolderDescriptor>> TryCreateAsync(TaskFolderDescriptor descriptor, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(descriptor);
        await EnsureSchemaAsync(ct).ConfigureAwait(false);
        await _gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            await using var conn = await OpenAsync(ct).ConfigureAwait(false);
            await using var cmd = conn.CreateCommand();
            cmd.CommandText = """
                INSERT INTO task_folders (
                    work_item_id, workspace_id, sandbox_id, folder_path, merge_policy,
                    combined_lease_id, repositories_json, created_at_ms, updated_at_ms)
                VALUES (
                    $workItemId, $workspaceId, $sandboxId, $folderPath, $mergePolicy,
                    $combinedLeaseId, $reposJson, $createdAtMs, $updatedAtMs);
                """;
            BindParameters(cmd, descriptor);
            try
            {
                await cmd.ExecuteNonQueryAsync(ct).ConfigureAwait(false);
                return NoeResult<TaskFolderDescriptor>.Success(descriptor);
            }
            catch (SqliteException ex) when (ex.SqliteErrorCode == 19) // SQLITE_CONSTRAINT
            {
                return NoeResult<TaskFolderDescriptor>.Failure(
                    NoeErrorCode.Conflict,
                    $"Task folder conflict for work item '{descriptor.WorkItemId.Value}' or path '{descriptor.FolderPath}': {ex.Message}");
            }
        }
        finally
        {
            _gate.Release();
        }
    }

    public async Task<TaskFolderDescriptor?> UpdateAsync(
        WorkItemId workItemId,
        Func<TaskFolderDescriptor, TaskFolderDescriptor> mutate,
        CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(mutate);
        await EnsureSchemaAsync(ct).ConfigureAwait(false);
        await _gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            await using var conn = await OpenAsync(ct).ConfigureAwait(false);
            await using var tx = (SqliteTransaction)await conn.BeginTransactionAsync(ct).ConfigureAwait(false);

            TaskFolderDescriptor? existing = null;
            await using (var select = conn.CreateCommand())
            {
                select.Transaction = tx;
                select.CommandText = """
                    SELECT work_item_id, workspace_id, sandbox_id, folder_path, merge_policy,
                           combined_lease_id, repositories_json, created_at_ms, updated_at_ms
                    FROM task_folders
                    WHERE work_item_id = $id;
                    """;
                select.Parameters.AddWithValue("$id", workItemId.Value);
                await using var reader = await select.ExecuteReaderAsync(ct).ConfigureAwait(false);
                if (await reader.ReadAsync(ct).ConfigureAwait(false))
                    existing = ReadDescriptor(reader);
            }

            if (existing is null)
            {
                await tx.RollbackAsync(ct).ConfigureAwait(false);
                return null;
            }

            var updated = mutate(existing);
            if (updated.WorkItemId != existing.WorkItemId)
                throw new InvalidOperationException("TaskFolder update cannot alter WorkItemId.");

            await using (var update = conn.CreateCommand())
            {
                update.Transaction = tx;
                update.CommandText = """
                    UPDATE task_folders
                    SET workspace_id = $workspaceId,
                        sandbox_id = $sandboxId,
                        folder_path = $folderPath,
                        merge_policy = $mergePolicy,
                        combined_lease_id = $combinedLeaseId,
                        repositories_json = $reposJson,
                        created_at_ms = $createdAtMs,
                        updated_at_ms = $updatedAtMs
                    WHERE work_item_id = $workItemId;
                    """;
                BindParameters(update, updated);
                await update.ExecuteNonQueryAsync(ct).ConfigureAwait(false);
            }

            await tx.CommitAsync(ct).ConfigureAwait(false);
            return updated;
        }
        finally
        {
            _gate.Release();
        }
    }

    public async Task<bool> DeleteAsync(WorkItemId workItemId, CancellationToken ct)
    {
        await EnsureSchemaAsync(ct).ConfigureAwait(false);
        await _gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            await using var conn = await OpenAsync(ct).ConfigureAwait(false);
            await using var cmd = conn.CreateCommand();
            cmd.CommandText = "DELETE FROM task_folders WHERE work_item_id = $id;";
            cmd.Parameters.AddWithValue("$id", workItemId.Value);
            return await cmd.ExecuteNonQueryAsync(ct).ConfigureAwait(false) > 0;
        }
        finally
        {
            _gate.Release();
        }
    }

    public void Dispose() => _gate.Dispose();

    private async Task EnsureSchemaAsync(CancellationToken ct)
    {
        if (_initialized)
            return;

        await _gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            if (_initialized)
                return;

            await using var conn = await OpenAsync(ct).ConfigureAwait(false);
            await using var cmd = conn.CreateCommand();
            cmd.CommandText = """
                CREATE TABLE IF NOT EXISTS task_folders (
                    work_item_id TEXT PRIMARY KEY,
                    workspace_id TEXT NOT NULL,
                    sandbox_id TEXT NOT NULL,
                    folder_path TEXT NOT NULL,
                    merge_policy TEXT NOT NULL,
                    combined_lease_id TEXT NOT NULL,
                    repositories_json TEXT NOT NULL,
                    created_at_ms INTEGER NOT NULL,
                    updated_at_ms INTEGER NOT NULL
                );
                CREATE UNIQUE INDEX IF NOT EXISTS ux_task_folders_sandbox_path
                    ON task_folders(sandbox_id, folder_path);
                """;
            await cmd.ExecuteNonQueryAsync(ct).ConfigureAwait(false);
            _initialized = true;
        }
        finally
        {
            _gate.Release();
        }
    }

    private async Task<SqliteConnection> OpenAsync(CancellationToken ct)
    {
        var conn = new SqliteConnection(_connectionString);
        await conn.OpenAsync(ct).ConfigureAwait(false);
        return conn;
    }

    private static void BindParameters(SqliteCommand cmd, TaskFolderDescriptor descriptor)
    {
        cmd.Parameters.AddWithValue("$workItemId", descriptor.WorkItemId.Value);
        cmd.Parameters.AddWithValue("$workspaceId", descriptor.WorkspaceId.Value);
        cmd.Parameters.AddWithValue("$sandboxId", descriptor.SandboxId.Value);
        cmd.Parameters.AddWithValue("$folderPath", descriptor.FolderPath);
        cmd.Parameters.AddWithValue("$mergePolicy", descriptor.MergePolicy.ToString());
        cmd.Parameters.AddWithValue("$combinedLeaseId", descriptor.CombinedLeaseId.Value);
        cmd.Parameters.AddWithValue("$reposJson", JsonSerializer.Serialize(descriptor.Repositories, JsonOptions));
        cmd.Parameters.AddWithValue("$createdAtMs", descriptor.CreatedAtUtc.ToUnixTimeMilliseconds());
        cmd.Parameters.AddWithValue("$updatedAtMs", descriptor.UpdatedAtUtc.ToUnixTimeMilliseconds());
    }

    private static TaskFolderDescriptor ReadDescriptor(SqliteDataReader reader)
    {
        var reposJson = reader.GetString(6);
        var repos = JsonSerializer.Deserialize<TaskFolderRepoEntry[]>(reposJson, JsonOptions)
            ?? throw new InvalidDataException("Stored task_folders repositories_json could not be deserialized.");

        return new TaskFolderDescriptor(
            new WorkItemId(reader.GetString(0)),
            new WorkspaceId(reader.GetString(1)),
            new SandboxId(reader.GetString(2)),
            reader.GetString(3),
            Enum.Parse<StackMergePolicy>(reader.GetString(4), ignoreCase: true),
            new LeaseId(reader.GetString(5)),
            Array.AsReadOnly(repos),
            DateTimeOffset.FromUnixTimeMilliseconds(reader.GetInt64(7)),
            DateTimeOffset.FromUnixTimeMilliseconds(reader.GetInt64(8)));
    }
}
