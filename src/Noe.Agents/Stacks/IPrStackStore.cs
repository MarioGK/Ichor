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
/// in the <c>stacked_pr_chains</c> table.
/// </summary>
public sealed class SqlitePrStackStore : IPrStackStore, IDisposable
{
    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web);

    private const string SelectStack = """
        SELECT work_item_id, project_id, repository_id, root_base_branch, merge_policy, nodes_json, updated_at_ms
        FROM stacked_pr_chains
        """;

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
        return await ReadAsync(cmd, workItemId, ct).ConfigureAwait(false);
    }

    public async Task<IReadOnlyList<PrStackDescriptor>> ListByProjectAsync(ProjectId projectId, CancellationToken ct)
    {
        await EnsureSchemaAsync(ct).ConfigureAwait(false);
        await using var conn = await OpenAsync(ct).ConfigureAwait(false);
        await using var cmd = conn.CreateCommand();
        cmd.CommandText = SelectStack + " WHERE project_id = $projectId ORDER BY work_item_id ASC;";
        cmd.Parameters.AddWithValue("$projectId", projectId.Value);

        var list = new List<PrStackDescriptor>();
        await using var reader = await cmd.ExecuteReaderAsync(ct).ConfigureAwait(false);
        while (await reader.ReadAsync(ct).ConfigureAwait(false))
        {
            list.Add(ReadStack(reader));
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

            PrStackDescriptor? existing;
            await using (var select = conn.CreateCommand())
            {
                select.Transaction = tx;
                existing = await ReadAsync(select, workItemId, ct).ConfigureAwait(false);
            }

            if (existing is null)
            {
                await tx.RollbackAsync(ct).ConfigureAwait(false);
                return null;
            }

            var updated = mutate(existing);
            if (updated.WorkItemId != existing.WorkItemId)
                throw new InvalidOperationException("PrStack update cannot alter WorkItemId.");

            if (ReferenceEquals(updated, existing))
            {
                await tx.RollbackAsync(ct).ConfigureAwait(false);
                return existing;
            }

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
            cmd.CommandText = "DELETE FROM stacked_pr_chains WHERE work_item_id = $id;";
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
            await using var tx = (SqliteTransaction)await conn.BeginTransactionAsync(ct).ConfigureAwait(false);
            await using var cmd = conn.CreateCommand();
            cmd.Transaction = tx;
            cmd.CommandText = """
                CREATE TABLE IF NOT EXISTS stacked_pr_chains (
                    chain_id TEXT NOT NULL PRIMARY KEY,
                    work_item_id TEXT NOT NULL,
                    project_id TEXT NOT NULL,
                    repository_id TEXT NOT NULL,
                    root_base_branch TEXT NOT NULL,
                    merge_policy TEXT NOT NULL,
                    nodes_json TEXT NOT NULL,
                    state TEXT NOT NULL,
                    authority_term INTEGER NOT NULL,
                    created_at_ms INTEGER NOT NULL,
                    updated_at_ms INTEGER NOT NULL
                );
                CREATE UNIQUE INDEX IF NOT EXISTS ux_stacked_pr_chains_work_item_id ON stacked_pr_chains(work_item_id);
                CREATE INDEX IF NOT EXISTS ix_stacked_pr_chains_project_repo ON stacked_pr_chains(project_id, repository_id);
                """;
            await cmd.ExecuteNonQueryAsync(ct).ConfigureAwait(false);
            cmd.CommandText = "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'pr_stacks';";
            if (await cmd.ExecuteScalarAsync(ct).ConfigureAwait(false) is not null)
            {
                // Import once. Preserve canonical rows and archive the source so deleted stacks stay deleted.
                cmd.CommandText = """
                    SELECT descriptor_json FROM pr_stacks
                    WHERE work_item_id NOT IN (SELECT work_item_id FROM stacked_pr_chains);
                    """;
                var legacy = new List<PrStackDescriptor>();
                await using (var reader = await cmd.ExecuteReaderAsync(ct).ConfigureAwait(false))
                {
                    while (await reader.ReadAsync(ct).ConfigureAwait(false))
                        legacy.Add(JsonSerializer.Deserialize<PrStackDescriptor>(reader.GetString(0), JsonOptions)
                            ?? throw new InvalidDataException("Invalid legacy PR stack."));
                }
                foreach (var stack in legacy)
                    await UpsertCoreAsync(conn, tx, stack, ct).ConfigureAwait(false);

                cmd.CommandText = "ALTER TABLE pr_stacks RENAME TO pr_stacks_legacy;";
                await cmd.ExecuteNonQueryAsync(ct).ConfigureAwait(false);
            }
            await tx.CommitAsync(ct).ConfigureAwait(false);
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
            INSERT INTO stacked_pr_chains (
                chain_id, work_item_id, project_id, repository_id, root_base_branch, merge_policy,
                nodes_json, state, authority_term, created_at_ms, updated_at_ms)
            VALUES ($id, $id, $projectId, $repoId, $root, $policy, $nodes, $state, 0, $updatedAtMs, $updatedAtMs)
            ON CONFLICT(work_item_id) DO UPDATE SET
                project_id = excluded.project_id,
                repository_id = excluded.repository_id,
                root_base_branch = excluded.root_base_branch,
                merge_policy = excluded.merge_policy,
                nodes_json = excluded.nodes_json,
                state = excluded.state,
                updated_at_ms = excluded.updated_at_ms;
            """;
        // Descriptors have no chain id, creation timestamp or authority term. Seed them on insert
        // only, leaving any authoritative values in an existing chain intact.
        cmd.Parameters.AddWithValue("$id", stack.WorkItemId.Value);
        cmd.Parameters.AddWithValue("$projectId", stack.ProjectId.Value);
        cmd.Parameters.AddWithValue("$repoId", stack.RepositoryId);
        cmd.Parameters.AddWithValue("$root", stack.RootBaseBranch);
        cmd.Parameters.AddWithValue("$policy", stack.MergePolicy == StackMergePolicy.AllOrNone ? "all_or_none" : "independent");
        cmd.Parameters.AddWithValue("$nodes", JsonSerializer.Serialize(stack.Nodes, JsonOptions));
        cmd.Parameters.AddWithValue("$state", stack.Nodes.Count > 0 && stack.Nodes.All(n => n.IsMerged) ? "merged" : "open");
        cmd.Parameters.AddWithValue("$updatedAtMs", stack.UpdatedAtUtc.ToUnixTimeMilliseconds());
        await cmd.ExecuteNonQueryAsync(ct).ConfigureAwait(false);
    }

    private static async Task<PrStackDescriptor?> ReadAsync(SqliteCommand cmd, WorkItemId id, CancellationToken ct)
    {
        cmd.CommandText = SelectStack + " WHERE work_item_id = $id;";
        cmd.Parameters.AddWithValue("$id", id.Value);
        await using var reader = await cmd.ExecuteReaderAsync(ct).ConfigureAwait(false);
        return await reader.ReadAsync(ct).ConfigureAwait(false) ? ReadStack(reader) : null;
    }

    private static PrStackDescriptor ReadStack(SqliteDataReader reader) => new(
        new WorkItemId(reader.GetString(0)),
        new ProjectId(reader.GetString(1)),
        reader.GetString(2),
        reader.GetString(3),
        reader.GetString(4) == "all_or_none" ? StackMergePolicy.AllOrNone
            : Enum.Parse<StackMergePolicy>(reader.GetString(4), ignoreCase: true),
        JsonSerializer.Deserialize<PrStackNode[]>(reader.GetString(5), JsonOptions)
            ?? throw new InvalidDataException("Stored PR stack nodes could not be deserialized."),
        DateTimeOffset.FromUnixTimeMilliseconds(reader.GetInt64(6)));
}
