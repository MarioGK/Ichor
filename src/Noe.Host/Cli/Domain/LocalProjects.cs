using Microsoft.Data.Sqlite;
using Microsoft.Extensions.Options;
using Noe.Contracts.Policy;
using Noe.Data;
using Noe.Data.Writers;
using Noe.Identity.Sessions;
using Noe.Primitives;

namespace Noe.Host.Cli.Domain;

internal sealed partial class LocalCliStore
{
    private string IdentityPath => Path.Combine(_paths.Root, "identity.json");

    private static WorkspaceView View(WorkspaceDescriptor w) =>
        new(w.WorkspaceId.Value, w.Name, w.OwnerUserId.Value, w.DefaultAccent, w.CreatedAt);

    private async ValueTask<WorkspaceView[]> ReadWorkspaces(CancellationToken ct)
    {
        if (!File.Exists(IdentityPath))
            return [];

        return await new SharedJsonIdentityStore(IdentityPath).ExecuteAsync(tx => tx.ListUsers()
            .SelectMany(u => tx.ListMemberships(u.Account.UserId))
            .Where(m => m.RemovedAt is null)
            .Select(m => m.WorkspaceId).Distinct()
            .Select(tx.FindWorkspace).OfType<WorkspaceDescriptor>()
            .OrderBy(w => w.CreatedAt).ThenBy(w => w.WorkspaceId)
            .Select(View).ToArray(), ct);
    }

    internal async ValueTask<DomainCliResult<IReadOnlyList<WorkspaceView>>> Workspaces(CancellationToken ct) =>
        DomainCliResult<IReadOnlyList<WorkspaceView>>.Ok(await ReadWorkspaces(ct));

    internal async ValueTask<DomainCliResult<WorkspaceView>> CreateWorkspace(string name, CancellationToken ct)
    {
        var first = (await ReadWorkspaces(ct)).FirstOrDefault();
        if (first is null)
            return DomainCliResult<WorkspaceView>.Invalid("workspace.no_owner", "Run 'noe auth create-owner' first.");

        var identity = new IdentitySessionService(new SharedJsonIdentityStore(IdentityPath),
            Options.Create(new IdentitySessionOptions()), Clock);
        var actor = CliPrincipal.LocalOperator with { UserId = new UserId(first.OwnerUserId) };
        var created = await identity.CreateWorkspaceAsync(actor, name, first.DefaultAccent, ct);
        return created.IsSuccess ? DomainCliResult<WorkspaceView>.Ok(View(created.Value))
            : NoeErrorMapper.FromError<WorkspaceView>(created.Error);
    }

    private static ProjectSummary Project(SqliteDataReader r) =>
        new(r.GetString(0), r.GetString(1), r.GetString(2), Optional(r, 3) ?? "", r.GetString(4),
            "main", Optional(r, 5) ?? "default", r.GetString(6) == "archived", Time(r, 7));

    private const string SelectProjects = """
        SELECT project_id, slug, name, repo_path, workspace_id, accent, status, created_at_ms
        FROM app_projects
        """;

    internal ValueTask<DomainCliResult<IReadOnlyList<ProjectSummary>>> Projects(string? workspace, CancellationToken ct) =>
        Query("app_projects", _ => SelectProjects + " WHERE $filter IS NULL OR workspace_id=$filter ORDER BY slug",
            Project, ct, workspace);

    internal async ValueTask<DomainCliResult<ProjectSummary>> ShowProject(string slug, CancellationToken ct)
    {
        var result = await Query("app_projects", _ => SelectProjects + " WHERE slug=$filter LIMIT 2", Project, ct, slug);
        return result.Value.Count switch
        {
            0 => DomainCliResult<ProjectSummary>.Fail("project.not_found", "Project not found."),
            1 => DomainCliResult<ProjectSummary>.Ok(result.Value[0]),
            _ => DomainCliResult<ProjectSummary>.Invalid("project.ambiguous", "Use 'project list --workspace <id>' to disambiguate."),
        };
    }

    internal async ValueTask<DomainCliResult<ProjectSummary>> CreateProject(ProjectAddRequest request, CancellationToken ct)
    {
        if (!ProjectId.TryParse(request.Slug, out _))
            return DomainCliResult<ProjectSummary>.Invalid("project.invalid_slug", "Specify a valid project slug.");

        var workspaces = await ReadWorkspaces(ct);
        var workspace = request.Workspace is null ? workspaces.FirstOrDefault()
            : workspaces.FirstOrDefault(w => w.WorkspaceId == request.Workspace);
        if (workspace is null && request.Workspace is not null)
        {
            var matches = workspaces.Where(w => w.Name.Equals(request.Workspace, StringComparison.OrdinalIgnoreCase)).ToArray();
            if (matches.Length == 1)
                workspace = matches[0];
        }
        if (workspace is null)
            return DomainCliResult<ProjectSummary>.Invalid("project.invalid_workspace", workspaces.Length == 0
                ? "Run 'noe auth create-owner' first." : "Specify a workspace id from 'noe workspace list'.");

        ct.ThrowIfCancellationRequested();
        SqliteDatabaseLockFile lease;
        try { lease = new SqliteDatabaseLockFile(_paths.MainDatabase); }
        catch (IOException)
        {
            return DomainCliResult<ProjectSummary>.Fail("project.lock", "Cannot acquire the noe.db writer lock. Stop the node before creating a local project.");
        }

        using var owner = lease;
        using var db = Open(SqliteOpenMode.ReadWriteCreate);
        using var version = db.CreateCommand();
        version.CommandText = "PRAGMA user_version";
        if (version.ExecuteScalar() is long schema && schema > NoeSchemaMetadata.CurrentSchemaVersion)
            return DomainCliResult<ProjectSummary>.Fail("project.schema", "A newer Noe version owns this database. Update the CLI.");

        // A project can be the first write before the host runs its migrations.
        SqlitePragmaConfigurator.InitializeDatabase(db);
        new SqlitePragmaConfigurator().ConfigureWriter(db);
        using var transaction = db.BeginTransaction();
        using var cmd = db.CreateCommand();
        cmd.Transaction = transaction;
        cmd.CommandText = """
            CREATE TABLE IF NOT EXISTS app_projects (
                project_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, slug TEXT NOT NULL,
                name TEXT NOT NULL, repo_path TEXT NOT NULL, accent TEXT NOT NULL, status TEXT NOT NULL,
                created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL,
                UNIQUE(workspace_id, slug)
            ) STRICT;
            """;
        cmd.ExecuteNonQuery();
        cmd.CommandText = """
            INSERT INTO app_projects(project_id,workspace_id,slug,name,repo_path,accent,status,created_at_ms,updated_at_ms)
            SELECT $id,$workspace,$slug,$name,$repo,$accent,'active',$now,$now
            WHERE NOT EXISTS (SELECT 1 FROM app_projects WHERE workspace_id=$workspace AND slug=$slug)
            ON CONFLICT DO NOTHING
            RETURNING project_id,slug,name,repo_path,workspace_id,accent,status,created_at_ms
            """;
        cmd.Parameters.AddWithValue("$id", ProjectId.New().Value);
        cmd.Parameters.AddWithValue("$workspace", workspace.WorkspaceId);
        cmd.Parameters.AddWithValue("$slug", request.Slug);
        cmd.Parameters.AddWithValue("$name", string.IsNullOrWhiteSpace(request.Name) ? request.Slug : request.Name);
        cmd.Parameters.AddWithValue("$repo", request.Repo);
        cmd.Parameters.AddWithValue("$accent", string.IsNullOrWhiteSpace(request.Accent) ? workspace.DefaultAccent : request.Accent);
        cmd.Parameters.AddWithValue("$now", Clock.GetUtcNow().ToUnixTimeMilliseconds());
        ProjectSummary project;
        using (var reader = cmd.ExecuteReader())
        {
            if (!reader.Read())
                return DomainCliResult<ProjectSummary>.Invalid("project.duplicate", "Project slug already exists.");
            project = Project(reader);
        }
        transaction.Commit();
        return DomainCliResult<ProjectSummary>.Ok(project);
    }
}
