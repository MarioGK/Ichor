using System.Text.Json;
using Microsoft.Data.Sqlite;
using Noe.Contracts.Agents;
using Noe.Primitives;

namespace Noe.Agents.Stacks;

/// <summary>
/// Persistence seam for <see cref="StackedPrService"/> (in-memory default; SQLite-backed implementation plugs in here).
/// </summary>
public interface IPrStackStore
{
    Task<PrStackDescriptor?> GetAsync(WorkItemId workItemId, CancellationToken ct);
    Task<IReadOnlyList<PrStackDescriptor>> ListByProjectAsync(ProjectId projectId, CancellationToken ct);
    Task SaveAsync(PrStackDescriptor stack, CancellationToken ct);
    Task<PrStackDescriptor?> UpdateAsync(WorkItemId workItemId, Func<PrStackDescriptor, PrStackDescriptor> mutate, CancellationToken ct);
    Task<bool> DeleteAsync(WorkItemId workItemId, CancellationToken ct);
}

/// <summary>
/// Thread-safe in-memory <see cref="IPrStackStore"/> implementation.
/// </summary>
public sealed class InMemoryPrStackStore : IPrStackStore
{
    private readonly Lock _gate = new();
    private readonly Dictionary<WorkItemId, PrStackDescriptor> _stacks = [];

    public Task<PrStackDescriptor?> GetAsync(WorkItemId workItemId, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        lock (_gate)
        {
            return Task.FromResult(_stacks.GetValueOrDefault(workItemId));
        }
    }

    public Task<IReadOnlyList<PrStackDescriptor>> ListByProjectAsync(ProjectId projectId, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        lock (_gate)
        {
            IReadOnlyList<PrStackDescriptor> items = _stacks.Values
                .Where(s => s.ProjectId == projectId)
                .OrderBy(s => s.WorkItemId.Value, StringComparer.Ordinal)
                .ToArray();
            return Task.FromResult(items);
        }
    }

    public Task SaveAsync(PrStackDescriptor stack, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        ArgumentNullException.ThrowIfNull(stack);
        lock (_gate)
        {
            _stacks[stack.WorkItemId] = stack;
        }
        return Task.CompletedTask;
    }

    public Task<PrStackDescriptor?> UpdateAsync(
        WorkItemId workItemId,
        Func<PrStackDescriptor, PrStackDescriptor> mutate,
        CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        ArgumentNullException.ThrowIfNull(mutate);
        lock (_gate)
        {
            if (!_stacks.TryGetValue(workItemId, out var existing))
                return Task.FromResult<PrStackDescriptor?>(null);

            var updated = mutate(existing);
            if (updated.WorkItemId != existing.WorkItemId)
                throw new InvalidOperationException("PrStack update cannot alter WorkItemId.");

            _stacks[workItemId] = updated;
            return Task.FromResult<PrStackDescriptor?>(updated);
        }
    }

    public Task<bool> DeleteAsync(WorkItemId workItemId, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        lock (_gate)
        {
            return Task.FromResult(_stacks.Remove(workItemId));
        }
    }
}

/// <summary>
/// SQLite-backed <see cref="IPrStackStore"/> persistence hook storing serialized <see cref="PrStackDescriptor"/> rows
/// in the <c>pr_stacks</c> table.
/// </summary>
public sealed class SqlitePrStackStore : IPrStackStore, IDisposable
{
    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web);

    private readonly string _connectionString;
    private readonly SemaphoreSlim _gate = new(1, 1);
    private volatile bool _initialized;

    public SqlitePrStackStore(string connectionString)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(connectionString);
        _connectionString = connectionString;
    }

    public async Task<PrStackDescriptor?> GetAsync(WorkItemId workItemId, CancellationToken ct)
    {
        await EnsureSchemaAsync(ct).ConfigureAwait(false);
        await using var conn = await OpenAsync(ct).ConfigureAwait(false);
        await using var cmd = conn.CreateCommand();
        cmd.CommandText = "SELECT descriptor_json FROM pr_stacks WHERE work_item_id = $id;";
        cmd.Parameters.AddWithValue("$id", workItemId.Value);
        var json = await cmd.ExecuteScalarAsync(ct).ConfigureAwait(false) as string;
        return json is null ? null : Deserialize(json);
    }

    public async Task<IReadOnlyList<PrStackDescriptor>> ListByProjectAsync(ProjectId projectId, CancellationToken ct)
    {
        await EnsureSchemaAsync(ct).ConfigureAwait(false);
        await using var conn = await OpenAsync(ct).ConfigureAwait(false);
        await using var cmd = conn.CreateCommand();
        cmd.CommandText = """
            SELECT descriptor_json
            FROM pr_stacks
            WHERE project_id = $projectId
            ORDER BY work_item_id ASC;
            """;
        cmd.Parameters.AddWithValue("$projectId", projectId.Value);

        var list = new List<PrStackDescriptor>();
        await using var reader = await cmd.ExecuteReaderAsync(ct).ConfigureAwait(false);
        while (await reader.ReadAsync(ct).ConfigureAwait(false))
        {
            list.Add(Deserialize(reader.GetString(0)));
        }

        return list;
    }

    public async Task SaveAsync(PrStackDescriptor stack, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(stack);
        await EnsureSchemaAsync(ct).ConfigureAwait(false);
        await _gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            await using var conn = await OpenAsync(ct).ConfigureAwait(false);
            await UpsertCoreAsync(conn, null, stack, ct).ConfigureAwait(false);
        }
        finally
        {
            _gate.Release();
        }
    }

    public async Task<PrStackDescriptor?> UpdateAsync(
        WorkItemId workItemId,
        Func<PrStackDescriptor, PrStackDescriptor> mutate,
        CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(mutate);
        await EnsureSchemaAsync(ct).ConfigureAwait(false);
        await _gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            await using var conn = await OpenAsync(ct).ConfigureAwait(false);
            await using var tx = (SqliteTransaction)await conn.BeginTransactionAsync(ct).ConfigureAwait(false);

            string? existingJson;
            await using (var select = conn.CreateCommand())
            {
                select.Transaction = tx;
                select.CommandText = "SELECT descriptor_json FROM pr_stacks WHERE work_item_id = $id;";
                select.Parameters.AddWithValue("$id", workItemId.Value);
                existingJson = await select.ExecuteScalarAsync(ct).ConfigureAwait(false) as string;
            }

            if (existingJson is null)
            {
                await tx.RollbackAsync(ct).ConfigureAwait(false);
                return null;
            }

            var existing = Deserialize(existingJson);
            var updated = mutate(existing);
            if (updated.WorkItemId != existing.WorkItemId)
                throw new InvalidOperationException("PrStack update cannot alter WorkItemId.");

            await UpsertCoreAsync(conn, tx, updated, ct).ConfigureAwait(false);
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
            cmd.CommandText = "DELETE FROM pr_stacks WHERE work_item_id = $id;";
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
                CREATE TABLE IF NOT EXISTS pr_stacks (
                    work_item_id TEXT PRIMARY KEY,
                    project_id TEXT NOT NULL,
                    repository_id TEXT NOT NULL,
                    descriptor_json TEXT NOT NULL,
                    updated_at_ms INTEGER NOT NULL
                );
                CREATE INDEX IF NOT EXISTS ix_pr_stacks_project ON pr_stacks(project_id);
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

    private static async Task UpsertCoreAsync(
        SqliteConnection conn,
        SqliteTransaction? tx,
        PrStackDescriptor stack,
        CancellationToken ct)
    {
        await using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = """
            INSERT INTO pr_stacks (work_item_id, project_id, repository_id, descriptor_json, updated_at_ms)
            VALUES ($id, $projectId, $repoId, $json, $updatedAtMs)
            ON CONFLICT(work_item_id) DO UPDATE SET
                project_id = excluded.project_id,
                repository_id = excluded.repository_id,
                descriptor_json = excluded.descriptor_json,
                updated_at_ms = excluded.updated_at_ms;
            """;
        cmd.Parameters.AddWithValue("$id", stack.WorkItemId.Value);
        cmd.Parameters.AddWithValue("$projectId", stack.ProjectId.Value);
        cmd.Parameters.AddWithValue("$repoId", stack.RepositoryId);
        cmd.Parameters.AddWithValue("$json", JsonSerializer.Serialize(stack, JsonOptions));
        cmd.Parameters.AddWithValue("$updatedAtMs", stack.UpdatedAtUtc.ToUnixTimeMilliseconds());
        await cmd.ExecuteNonQueryAsync(ct).ConfigureAwait(false);
    }

    private static PrStackDescriptor Deserialize(string json) =>
        JsonSerializer.Deserialize<PrStackDescriptor>(json, JsonOptions)
        ?? throw new InvalidDataException("Stored PR stack JSON could not be deserialized.");
}
