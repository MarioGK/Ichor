using Noe.Primitives;

namespace Noe.Agents.Bot;

/// <summary>
/// Persistence seam for <see cref="ProjectBotService"/> (in-memory default; SQLite-backed implementation plugs in here).
/// Implementations must enforce <c>DET-ID</c> uniqueness on <see cref="ProjectBotRecord.ProjectId"/> and
/// <see cref="ThreadId.ForProjectBot(ProjectId)"/>.
/// </summary>
public interface IProjectBotStore
{
    Task<ProjectBotRecord?> GetByProjectIdAsync(ProjectId projectId, CancellationToken ct);
    Task<ProjectBotRecord?> GetByThreadIdAsync(ThreadId botId, CancellationToken ct);
    Task<ProjectBotRecord?> GetBySlugAsync(WorkspaceId workspaceId, string slug, CancellationToken ct);
    Task<IReadOnlyList<ProjectBotRecord>> ListByWorkspaceAsync(WorkspaceId workspaceId, bool includeArchived, CancellationToken ct);

    /// <summary>
    /// Atomically inserts <paramref name="candidate"/> if no bot exists for its <c>ProjectId</c>,
    /// or returns the existing record unchanged.
    /// </summary>
    Task<(ProjectBotRecord Record, bool Created)> GetOrAddAsync(ProjectBotRecord candidate, CancellationToken ct);

    /// <summary>
    /// Atomically applies <paramref name="mutate"/> to the record for <paramref name="projectId"/> if it exists.
    /// </summary>
    Task<ProjectBotRecord?> UpdateAsync(ProjectId projectId, Func<ProjectBotRecord, ProjectBotRecord> mutate, CancellationToken ct);
}

/// <summary>
/// Thread-safe in-memory <see cref="IProjectBotStore"/> enforcing strict 1-per-project DET-ID convergence.
/// </summary>
public sealed class InMemoryProjectBotStore : IProjectBotStore
{
    private readonly Lock _gate = new();
    private readonly Dictionary<ProjectId, ProjectBotRecord> _byProject = [];
    private readonly Dictionary<ThreadId, ProjectId> _projectByThreadId = [];

    public Task<ProjectBotRecord?> GetByProjectIdAsync(ProjectId projectId, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        lock (_gate)
        {
            return Task.FromResult(_byProject.GetValueOrDefault(projectId));
        }
    }

    public Task<ProjectBotRecord?> GetByThreadIdAsync(ThreadId botId, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        lock (_gate)
        {
            if (_projectByThreadId.TryGetValue(botId, out var projectId) &&
                _byProject.TryGetValue(projectId, out var record))
            {
                return Task.FromResult<ProjectBotRecord?>(record);
            }

            return Task.FromResult<ProjectBotRecord?>(null);
        }
    }

    public Task<ProjectBotRecord?> GetBySlugAsync(WorkspaceId workspaceId, string slug, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        ArgumentException.ThrowIfNullOrWhiteSpace(slug);
        lock (_gate)
        {
            var match = _byProject.Values.FirstOrDefault(r =>
                r.WorkspaceId == workspaceId &&
                string.Equals(r.Slug, slug, StringComparison.OrdinalIgnoreCase));
            return Task.FromResult(match);
        }
    }

    public Task<IReadOnlyList<ProjectBotRecord>> ListByWorkspaceAsync(
        WorkspaceId workspaceId,
        bool includeArchived,
        CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        lock (_gate)
        {
            IReadOnlyList<ProjectBotRecord> items = _byProject.Values
                .Where(r => r.WorkspaceId == workspaceId && (includeArchived || !r.IsArchived))
                .OrderBy(r => r.Slug, StringComparer.OrdinalIgnoreCase)
                .ThenBy(r => r.ProjectId.Value, StringComparer.Ordinal)
                .ToArray();
            return Task.FromResult(items);
        }
    }

    public Task<(ProjectBotRecord Record, bool Created)> GetOrAddAsync(ProjectBotRecord candidate, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        ArgumentNullException.ThrowIfNull(candidate);

        var expectedBotId = ThreadId.ForProjectBot(candidate.ProjectId);
        if (candidate.BotId != expectedBotId)
        {
            throw new ArgumentException(
                $"BotId must equal deterministic ThreadId.ForProjectBot({candidate.ProjectId.Value}).",
                nameof(candidate));
        }

        lock (_gate)
        {
            if (_byProject.TryGetValue(candidate.ProjectId, out var existing))
                return Task.FromResult((existing, false));

            _byProject[candidate.ProjectId] = candidate;
            _projectByThreadId[candidate.BotId] = candidate.ProjectId;
            return Task.FromResult((candidate, true));
        }
    }

    public Task<ProjectBotRecord?> UpdateAsync(
        ProjectId projectId,
        Func<ProjectBotRecord, ProjectBotRecord> mutate,
        CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        ArgumentNullException.ThrowIfNull(mutate);

        lock (_gate)
        {
            if (!_byProject.TryGetValue(projectId, out var existing))
                return Task.FromResult<ProjectBotRecord?>(null);

            var updated = mutate(existing);
            if (updated.ProjectId != existing.ProjectId || updated.BotId != existing.BotId)
            {
                throw new InvalidOperationException(
                    "ProjectBot update cannot alter deterministic ProjectId or BotId.");
            }

            _byProject[projectId] = updated;
            return Task.FromResult<ProjectBotRecord?>(updated);
        }
    }
}
