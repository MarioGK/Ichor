using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Primitives.Serialization;
using Noe.Web.Blazor.State;
using Noe.Web.Pages.Onboarding;
using Noe.Web.Projections.Live;

namespace Noe.Web.Blazor.Adapters;

/// <summary>
/// Live SQLite implementation of <see cref="INoeProjectCreationService"/> for the Blazor Interactive Server UI.
/// Enforces the 1 Project = 1 Project Bot invariant, attaches 0..N repositories through
/// <see cref="INoeWorkboardService.AttachRepositoryAsync"/>, validates inputs (including the design-system violet ban),
/// and publishes a workspace-scoped <c>project.created</c> realtime event.
/// </summary>
public sealed partial class LiveProjectCreationAdapter(
    SqliteLiveWorkspaceStore store,
    INoeWorkboardService? workboard = null,
    INoeRealtimeBroker? realtimeBroker = null,
    ILogger<LiveProjectCreationAdapter>? logger = null) : INoeProjectCreationService
{
    public const string DefaultAccentHex = "#3d9cff";
    public const string ProjectCreatedEventName = "project.created";

    private const int MaxNameLength = 120;
    private const int MaxSlugLength = 80;
    private const int MaxPathLength = 4096;
    private const int MaxBranchLength = 256;

    private readonly SqliteLiveWorkspaceStore _store = store ?? throw new ArgumentNullException(nameof(store));
    private readonly INoeWorkboardService? _workboard = workboard;
    private readonly INoeRealtimeBroker? _realtimeBroker = realtimeBroker;
    private readonly ILogger<LiveProjectCreationAdapter> _logger = logger ?? NullLogger<LiveProjectCreationAdapter>.Instance;

    [GeneratedRegex(@"\A[a-z0-9](?:[a-z0-9-]{0,78}[a-z0-9])?\z", RegexOptions.CultureInvariant)]
    private static partial Regex ValidSlugPattern();

    [GeneratedRegex(@"\A[a-z0-9][a-z0-9._-]{0,63}\z", RegexOptions.CultureInvariant)]
    private static partial Regex ValidRepoAliasPattern();

    public async Task<ProjectBotSummary?> CreateProjectAsync(
        ViewerContext viewer,
        NoeCreateProjectRequest request,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(viewer);
        ArgumentNullException.ThrowIfNull(request);
        ct.ThrowIfCancellationRequested();

        if (string.IsNullOrWhiteSpace(viewer.WorkspaceId.Value))
            throw new ArgumentException("Viewer workspace is required.", nameof(viewer));

        if (viewer.Role == WorkspaceRole.Viewer)
            throw new InvalidOperationException("Viewer role cannot create projects.");

        var name = ValidateName(request.Name);
        var slug = NormalizeAndValidateSlug(request.Slug, name);
        var accent = NormalizeAndValidateAccent(request.AccentColor);
        var repositories = NormalizeAndValidateRepositories(request.Repositories);

        if (repositories.Count > 0 && _workboard is null)
            throw new InvalidOperationException("Workboard service is required to attach repositories.");

        ProjectBotSummary summary;
        try
        {
            summary = _store.Write(db =>
            {
                var workspaceId = viewer.WorkspaceId.Value;
                if (db.Text("SELECT project_id FROM app_projects WHERE workspace_id=$0 AND slug=$1", workspaceId, slug) is not null)
                    throw new InvalidOperationException($"A project with slug '{slug}' already exists in this workspace.");

                var projectId = LiveWorkspaceMutator.Id("prj");
                var botThreadId = LiveWorkspaceMutator.Id("thr");
                var now = _store.Now;

                db.Execute("""
                    INSERT INTO app_projects(workspace_id,project_id,slug,name,repo_path,accent,status,created_at_ms,updated_at_ms)
                    VALUES($0,$1,$2,$3,NULL,$4,'active',$5,$5)
                    """, workspaceId, projectId, slug, name, accent, now);

                db.Execute("""
                    INSERT INTO app_threads(thread_id,workspace_id,project_id,slug,title,kind,status,created_at_ms,updated_at_ms)
                    VALUES($0,$1,$2,$0,$3,'Bot','Idle',$4,$4)
                    """, botThreadId, workspaceId, projectId, name + " · Bot", now);

                db.Audit(viewer, "project.created", projectId, now);
                db.Audit(viewer, "thread.created", botThreadId, now);

                var revision = db.Revision(viewer.WorkspaceId);
                var autoMergeFrozen = db.Setting(viewer.WorkspaceId, "policy.frozen") == "true";

                return new ProjectBotSummary(
                    ProjectId: new ProjectId(projectId),
                    Slug: slug,
                    Name: name,
                    AccentColor: accent,
                    BotThreadId: new ThreadId(botThreadId),
                    Status: ThreadStatus.Idle,
                    ActiveSwarmCount: 0,
                    OpenNeedsYouCount: 0,
                    OpenPrCount: 0,
                    AutoMergeFrozen: autoMergeFrozen,
                    Revision: revision,
                    UpdatedAt: DateTimeOffset.FromUnixTimeMilliseconds(now));
            });
        }
        catch (SqliteException ex) when (ex.SqliteErrorCode == 19)
        {
            throw new InvalidOperationException($"A project with slug '{slug}' already exists in this workspace.", ex);
        }

        var attachedRepos = new List<ProjectRepoSummary>(repositories.Count);
        if (repositories.Count > 0)
        {
            try
            {
                for (var i = 0; i < repositories.Count; i++)
                {
                    ct.ThrowIfCancellationRequested();
                    var repo = repositories[i];
                    var attached = await _workboard!.AttachRepositoryAsync(
                        viewer,
                        summary.ProjectId,
                        new AttachProjectRepoRequest(
                            Alias: repo.Alias,
                            LocalPath: repo.LocalPath,
                            RemoteUrl: null,
                            DefaultBranch: repo.Branch,
                            IsPrimary: i == 0),
                        ct).ConfigureAwait(false);
                    attachedRepos.Add(attached);
                }
            }
            catch (Exception ex)
            {
                await RollbackProjectAsync(viewer, summary.ProjectId, attachedRepos).ConfigureAwait(false);
                if (ex is LiveCommandException live)
                    throw new InvalidOperationException(live.Message, live);
                throw;
            }

            summary = RefreshSummary(viewer.WorkspaceId, summary);
        }

        await PublishProjectCreatedAsync(viewer, summary, attachedRepos.Count, ct).ConfigureAwait(false);
        return summary;
    }

    private ProjectBotSummary RefreshSummary(WorkspaceId workspaceId, ProjectBotSummary current)
    {
        using var db = _store.Open();
        var revision = db.Revision(workspaceId);
        var updatedAtMs = db.Number(
            "SELECT updated_at_ms FROM app_projects WHERE workspace_id=$0 AND project_id=$1",
            workspaceId.Value,
            current.ProjectId.Value);

        return current with
        {
            Revision = Math.Max(current.Revision, revision),
            UpdatedAt = updatedAtMs > 0 ? DateTimeOffset.FromUnixTimeMilliseconds(updatedAtMs) : current.UpdatedAt
        };
    }

    private async Task RollbackProjectAsync(
        ViewerContext viewer,
        ProjectId projectId,
        List<ProjectRepoSummary> attachedRepos)
    {
        if (_workboard is not null)
        {
            foreach (var repo in attachedRepos)
            {
                try
                {
                    await _workboard.RemoveRepositoryAsync(viewer, projectId, repo.RepoId, CancellationToken.None).ConfigureAwait(false);
                }
                catch (Exception ex) when (ex is not OutOfMemoryException)
                {
                    _logger.LogDebug(ex, "Best-effort rollback failed to remove repository {RepoId} for project {ProjectId}.", repo.RepoId, projectId);
                }
            }
        }

        try
        {
            _store.Write(db =>
            {
                var ws = viewer.WorkspaceId.Value;
                var pid = projectId.Value;
                if (db.Number("SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='app_project_repos')") == 1)
                    db.Execute("DELETE FROM app_project_repos WHERE workspace_id=$0 AND project_id=$1", ws, pid);

                db.Execute("DELETE FROM app_threads WHERE workspace_id=$0 AND project_id=$1", ws, pid);
                db.Execute("DELETE FROM app_projects WHERE workspace_id=$0 AND project_id=$1", ws, pid);
                return 0;
            });
        }
        catch (Exception ex) when (ex is not OutOfMemoryException)
        {
            _logger.LogWarning(ex, "Failed to roll back partially created project {ProjectId}.", projectId);
        }
    }

    private async Task PublishProjectCreatedAsync(
        ViewerContext viewer,
        ProjectBotSummary summary,
        int repositoryCount,
        CancellationToken ct)
    {
        if (_realtimeBroker is null)
            return;

        var payload = new ProjectCreatedPayload(
            ProjectId: summary.ProjectId.Value,
            ProjectSlug: summary.Slug,
            Slug: summary.Slug,
            Name: summary.Name,
            AccentColor: summary.AccentColor,
            BotThreadId: summary.BotThreadId.Value,
            ThreadId: summary.BotThreadId.Value,
            RepositoryCount: repositoryCount,
            RedirectUrl: "/p/" + summary.Slug);

        var evt = new NoeRealtimeEvent(
            Sequence: 0,
            EventName: ProjectCreatedEventName,
            WorkspaceId: viewer.WorkspaceId,
            ProjectId: summary.ProjectId,
            ThreadId: summary.BotThreadId,
            PayloadJson: JsonSerializer.Serialize(payload, NoeJsonConventions.Options),
            CreatedAt: summary.UpdatedAt);

        try
        {
            await _realtimeBroker.PublishLocalAsync(evt, ct).ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is not OutOfMemoryException && !ct.IsCancellationRequested)
        {
            _logger.LogWarning(ex, "Failed to publish realtime {EventName} event for project {ProjectId}.", ProjectCreatedEventName, summary.ProjectId);
        }
    }

    private static string ValidateName(string? name)
    {
        var trimmed = name?.Trim() ?? string.Empty;
        if (trimmed.Length is 0 or > MaxNameLength || HasControlChar(trimmed))
            throw new ArgumentException($"Project name is required and must be 1–{MaxNameLength} printable characters.", nameof(name));

        return trimmed;
    }

    private static string NormalizeAndValidateSlug(string? suppliedSlug, string validatedName)
    {
        string normalized;
        if (string.IsNullOrWhiteSpace(suppliedSlug))
        {
            normalized = DeriveSlugFromName(validatedName);
            if (normalized.Length == 0)
                throw new ArgumentException("Project slug could not be derived from name; provide a valid ASCII slug.", nameof(suppliedSlug));
        }
        else
        {
            var trimmed = suppliedSlug.Trim();
            if (HasControlChar(trimmed))
                throw new ArgumentException("Project slug contains invalid control characters.", nameof(suppliedSlug));

            normalized = trimmed.ToLowerInvariant();
        }

        if (normalized.Length > MaxSlugLength || !ValidSlugPattern().IsMatch(normalized))
            throw new ArgumentException($"Project slug '{normalized}' must be 1–{MaxSlugLength} lowercase ASCII letters, digits, or internal hyphens.", nameof(suppliedSlug));

        return normalized;
    }

    private static string DeriveSlugFromName(string name)
    {
        var sb = new StringBuilder(Math.Min(name.Length, MaxSlugLength));
        var previousHyphen = true;
        foreach (var ch in name)
        {
            if (char.IsAsciiLetterOrDigit(ch))
            {
                sb.Append(char.ToLowerInvariant(ch));
                previousHyphen = false;
            }
            else if (!previousHyphen)
            {
                sb.Append('-');
                previousHyphen = true;
            }
        }

        return sb.ToString().Trim('-');
    }

    private static string NormalizeAndValidateAccent(string? accentColor)
    {
        if (string.IsNullOrWhiteSpace(accentColor))
            return DefaultAccentHex;

        var trimmed = accentColor.Trim();
        if (HasControlChar(trimmed))
            throw new ArgumentException("Accent color contains invalid control characters.", nameof(accentColor));

        foreach (var swatch in OnboardingCatalog.AccentSwatches)
        {
            if (string.Equals(swatch.Key, trimmed, StringComparison.OrdinalIgnoreCase))
            {
                var hex = swatch.Hex.ToLowerInvariant();
                if (NoeUiFormat.IsBannedViolet(hex.AsSpan(1)))
                    throw new ArgumentException($"Accent color '{trimmed}' is in the banned violet/lavender hue range.", nameof(accentColor));

                return hex;
            }
        }

        if (trimmed.Length == 7 && trimmed[0] == '#' && !trimmed.AsSpan(1).ContainsAnyExcept("0123456789abcdefABCDEF"))
        {
            if (NoeUiFormat.IsBannedViolet(trimmed.AsSpan(1)))
                throw new ArgumentException($"Accent color '{trimmed}' is in the banned violet/lavender hue range (OKLCH 270–330°).", nameof(accentColor));

            return trimmed.ToLowerInvariant();
        }

        throw new ArgumentException($"Invalid accent color '{trimmed}'. Use a non-violet #rrggbb hex color or approved swatch key.", nameof(accentColor));
    }

    private static List<NormalizedRepo> NormalizeAndValidateRepositories(IReadOnlyList<NoeRepoDraft>? repositories)
    {
        if (repositories is null || repositories.Count == 0)
            return [];

        var result = new List<NormalizedRepo>(repositories.Count);
        var seenAliases = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        for (var i = 0; i < repositories.Count; i++)
        {
            var draft = repositories[i] ?? throw new ArgumentException($"Repository entry at index {i} cannot be null.", nameof(repositories));
            var alias = (draft.Alias ?? string.Empty).Trim().ToLowerInvariant();
            if (!ValidRepoAliasPattern().IsMatch(alias))
                throw new ArgumentException($"Invalid repository alias '{draft.Alias}'.", nameof(repositories));

            if (!seenAliases.Add(alias))
                throw new ArgumentException($"Duplicate repository alias '{alias}'.", nameof(repositories));

            var localPath = (draft.LocalPath ?? string.Empty).Trim();
            if (localPath.Length is 0 or > MaxPathLength || HasControlChar(localPath) || localPath.Contains("..", StringComparison.Ordinal))
                throw new ArgumentException($"Invalid repository local path for alias '{alias}'.", nameof(repositories));

            var branch = string.IsNullOrWhiteSpace(draft.Branch) ? "main" : draft.Branch.Trim();
            if (branch.Length > MaxBranchLength || HasControlChar(branch))
                throw new ArgumentException($"Invalid repository branch for alias '{alias}'.", nameof(repositories));

            result.Add(new NormalizedRepo(alias, localPath, branch));
        }

        return result;
    }

    private static bool HasControlChar(string value)
    {
        foreach (var ch in value)
        {
            if (char.IsControl(ch))
                return true;
        }

        return false;
    }

    private sealed record NormalizedRepo(string Alias, string LocalPath, string Branch);

    private sealed record ProjectCreatedPayload(
        string ProjectId,
        string ProjectSlug,
        string Slug,
        string Name,
        string AccentColor,
        string BotThreadId,
        string ThreadId,
        int RepositoryCount,
        string RedirectUrl);
}
