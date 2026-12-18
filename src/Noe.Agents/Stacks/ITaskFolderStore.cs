using System.Collections.Immutable;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.Data.Sqlite;
using Noe.Contracts.Agents;
using Noe.Primitives;

namespace Noe.Agents.Stacks;

/// <summary>Per-PR progress. An unfinished member identifies the active ordered batch.</summary>
public sealed record TaskRepoMergeProgress(Guid BatchId, string BaseBranch, MergeOutcome? Outcome = null);

/// <summary>Persisted alongside the public descriptor, in the same atomic store update.</summary>
public sealed record StoredTaskFolder(TaskFolderDescriptor Folder, bool Provisioned)
{
    public ImmutableDictionary<ProjectId, TaskRepoMergeProgress> Progress { get; init; } =
        ImmutableDictionary<ProjectId, TaskRepoMergeProgress>.Empty;

    public Guid? ActiveBatchId => Folder.Repositories
        .Where(r => !r.IsMerged)
        .Select(r => Progress.GetValueOrDefault(r.ProjectId)?.BatchId)
        .FirstOrDefault(id => id.HasValue);

    internal static bool SamePr(TaskFolderRepoEntry expected, TaskFolderRepoEntry actual) =>
        expected.ProjectId == actual.ProjectId && expected.RepositoryId == actual.RepositoryId &&
        expected.PrNumber == actual.PrNumber && expected.HeadSha == actual.HeadSha &&
        expected.BaseSha == actual.BaseSha && expected.ActiveRoundKey == actual.ActiveRoundKey;

    internal StoredTaskFolder WithFolder(TaskFolderDescriptor updated)
    {
        var progress = Progress;
        foreach (var previous in Folder.Repositories)
        {
            if (!progress.TryGetValue(previous.ProjectId, out var saved))
                continue;
            var next = updated.Repositories.FirstOrDefault(r => r.ProjectId == previous.ProjectId);
            if (next is null || !SamePr(previous, next))
            {
                // A replacement may still occupy an unfinished batch slot, but never inherits a result.
                progress = previous.IsMerged || next is null
                    ? progress.Remove(previous.ProjectId)
                    : progress.SetItem(previous.ProjectId, new TaskRepoMergeProgress(saved.BatchId, string.Empty));
            }
        }
        return this with { Folder = updated, Progress = progress };
    }
}

/// <summary>
/// Persistence seam for <see cref="TaskFolderService"/> (in-memory default; SQLite <c>task_folders</c> implementation plugs in here).
/// </summary>
public interface ITaskFolderStore
{
    Task<StoredTaskFolder?> GetRecordAsync(WorkItemId workItemId, CancellationToken ct);
    Task<StoredTaskFolder?> UpdateRecordAsync(WorkItemId workItemId, Func<StoredTaskFolder, StoredTaskFolder> mutate, CancellationToken ct);
    Task<TaskFolderDescriptor?> GetAsync(WorkItemId workItemId, CancellationToken ct);
    Task<IReadOnlyList<TaskFolderDescriptor>> ListByWorkspaceAsync(WorkspaceId workspaceId, CancellationToken ct);
    Task<NoeResult<TaskFolderDescriptor>> TryCreateAsync(TaskFolderDescriptor descriptor, CancellationToken ct, bool provisioned = false);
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
    private readonly Dictionary<WorkItemId, StoredTaskFolder> _byWorkItem = [];

    public async Task<TaskFolderDescriptor?> GetAsync(WorkItemId workItemId, CancellationToken ct) =>
        (await GetRecordAsync(workItemId, ct).ConfigureAwait(false))?.Folder;

    public Task<StoredTaskFolder?> GetRecordAsync(WorkItemId workItemId, CancellationToken ct)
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
            IReadOnlyList<TaskFolderDescriptor> items = _byWorkItem.Values.Select(r => r.Folder)
                .Where(f => f.WorkspaceId == workspaceId)
                .OrderBy(f => f.WorkItemId.Value, StringComparer.Ordinal)
                .ToArray();
            return Task.FromResult(items);
        }
    }

    public Task<NoeResult<TaskFolderDescriptor>> TryCreateAsync(TaskFolderDescriptor descriptor, CancellationToken ct, bool provisioned = false)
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
                f.Folder.SandboxId == descriptor.SandboxId &&
                string.Equals(f.Folder.FolderPath, descriptor.FolderPath, StringComparison.Ordinal)))
            {
                return Task.FromResult(NoeResult<TaskFolderDescriptor>.Failure(
                    NoeErrorCode.Conflict,
                    $"Task folder path '{descriptor.FolderPath}' is already bound on sandbox '{descriptor.SandboxId.Value}'."));
            }

            _byWorkItem[descriptor.WorkItemId] = new StoredTaskFolder(descriptor, provisioned);
            return Task.FromResult(NoeResult<TaskFolderDescriptor>.Success(descriptor));
        }
    }

    public async Task<TaskFolderDescriptor?> UpdateAsync(
        WorkItemId workItemId, Func<TaskFolderDescriptor, TaskFolderDescriptor> mutate, CancellationToken ct) =>
        (await UpdateRecordAsync(workItemId, current => current.WithFolder(mutate(current.Folder)), ct)
            .ConfigureAwait(false))?.Folder;

    public Task<StoredTaskFolder?> UpdateRecordAsync(
        WorkItemId workItemId,
        Func<StoredTaskFolder, StoredTaskFolder> mutate,
        CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        ArgumentNullException.ThrowIfNull(mutate);
        lock (_gate)
        {
            if (!_byWorkItem.TryGetValue(workItemId, out var existing))
                return Task.FromResult<StoredTaskFolder?>(null);

            var updated = mutate(existing);
            if (updated.Folder.WorkItemId != existing.Folder.WorkItemId)
                throw new InvalidOperationException("TaskFolder update cannot alter WorkItemId.");

            _byWorkItem[workItemId] = updated;
            return Task.FromResult<StoredTaskFolder?>(updated);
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

    public async Task<TaskFolderDescriptor?> GetAsync(WorkItemId workItemId, CancellationToken ct) =>
        (await GetRecordAsync(workItemId, ct).ConfigureAwait(false))?.Folder;

    public async Task<StoredTaskFolder?> GetRecordAsync(WorkItemId workItemId, CancellationToken ct)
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
        return await reader.ReadAsync(ct).ConfigureAwait(false) ? ReadRecord(reader) : null;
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
            items.Add(ReadRecord(reader).Folder);
        }

        return items;
    }

    public async Task<NoeResult<TaskFolderDescriptor>> TryCreateAsync(TaskFolderDescriptor descriptor, CancellationToken ct, bool provisioned = false)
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
            BindParameters(cmd, new StoredTaskFolder(descriptor, provisioned));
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
        WorkItemId workItemId, Func<TaskFolderDescriptor, TaskFolderDescriptor> mutate, CancellationToken ct) =>
        (await UpdateRecordAsync(workItemId, current => current.WithFolder(mutate(current.Folder)), ct)
            .ConfigureAwait(false))?.Folder;

    public async Task<StoredTaskFolder?> UpdateRecordAsync(
        WorkItemId workItemId,
        Func<StoredTaskFolder, StoredTaskFolder> mutate,
        CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(mutate);
        await EnsureSchemaAsync(ct).ConfigureAwait(false);
        await _gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            await using var conn = await OpenAsync(ct).ConfigureAwait(false);
            await using var tx = (SqliteTransaction)await conn.BeginTransactionAsync(ct).ConfigureAwait(false);

            StoredTaskFolder? existing = null;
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
                    existing = ReadRecord(reader);
            }

            if (existing is null)
            {
                await tx.RollbackAsync(ct).ConfigureAwait(false);
                return null;
            }

            var updated = mutate(existing);
            if (updated.Folder.WorkItemId != existing.Folder.WorkItemId)
                throw new InvalidOperationException("TaskFolder update cannot alter WorkItemId.");

            if (ReferenceEquals(updated, existing))
            {
                await tx.RollbackAsync(ct).ConfigureAwait(false);
                return existing;
            }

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

    private static void BindParameters(SqliteCommand cmd, StoredTaskFolder record)
    {
        var descriptor = record.Folder;
        // Preserve the original repositories_json array shape for older descriptor readers.
        var repositories = new JsonArray();
        foreach (var repo in descriptor.Repositories)
        {
            var node = JsonSerializer.SerializeToNode(repo, JsonOptions)!;
            if (record.Provisioned)
                node["provisioned"] = true;
            if (record.Progress.TryGetValue(repo.ProjectId, out var progress))
                node["mergeProgress"] = JsonSerializer.SerializeToNode(progress, JsonOptions);
            repositories.Add(node);
        }

        cmd.Parameters.AddWithValue("$workItemId", descriptor.WorkItemId.Value);
        cmd.Parameters.AddWithValue("$workspaceId", descriptor.WorkspaceId.Value);
        cmd.Parameters.AddWithValue("$sandboxId", descriptor.SandboxId.Value);
        cmd.Parameters.AddWithValue("$folderPath", descriptor.FolderPath);
        cmd.Parameters.AddWithValue("$mergePolicy", descriptor.MergePolicy.ToString());
        cmd.Parameters.AddWithValue("$combinedLeaseId", descriptor.CombinedLeaseId.Value);
        cmd.Parameters.AddWithValue("$reposJson", repositories.ToJsonString(JsonOptions));
        cmd.Parameters.AddWithValue("$createdAtMs", descriptor.CreatedAtUtc.ToUnixTimeMilliseconds());
        cmd.Parameters.AddWithValue("$updatedAtMs", descriptor.UpdatedAtUtc.ToUnixTimeMilliseconds());
    }

    private static StoredTaskFolder ReadRecord(SqliteDataReader reader)
    {
        using var json = JsonDocument.Parse(reader.GetString(6));
        var repos = new List<TaskFolderRepoEntry>();
        var progress = ImmutableDictionary.CreateBuilder<ProjectId, TaskRepoMergeProgress>();
        var provisioned = false;
        foreach (var node in json.RootElement.EnumerateArray())
        {
            var repo = node.Deserialize<TaskFolderRepoEntry>(JsonOptions)
                ?? throw new InvalidDataException("Invalid stored task folder repository.");
            repos.Add(repo);
            provisioned |= node.TryGetProperty("provisioned", out var managed) && managed.GetBoolean();
            if (node.TryGetProperty("mergeProgress", out var merge))
                progress.Add(repo.ProjectId, merge.Deserialize<TaskRepoMergeProgress>(JsonOptions)
                    ?? throw new InvalidDataException("Invalid stored task folder merge progress."));
        }

        var folder = new TaskFolderDescriptor(
            new WorkItemId(reader.GetString(0)),
            new WorkspaceId(reader.GetString(1)),
            new SandboxId(reader.GetString(2)),
            reader.GetString(3),
            Enum.Parse<StackMergePolicy>(reader.GetString(4), ignoreCase: true),
            new LeaseId(reader.GetString(5)),
            repos.AsReadOnly(),
            DateTimeOffset.FromUnixTimeMilliseconds(reader.GetInt64(7)),
            DateTimeOffset.FromUnixTimeMilliseconds(reader.GetInt64(8)));
        return new StoredTaskFolder(folder, provisioned) { Progress = progress.ToImmutable() };
    }
}
