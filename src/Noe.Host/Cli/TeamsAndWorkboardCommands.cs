using System.Text.Json;
using System.Text.Json.Serialization.Metadata;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Options;
using Noe.Contracts.Ui;
using Noe.Host.Cli.Core;
using Noe.Host.Config;
using Noe.Identity.Sessions;
using Noe.Primitives;
using Noe.Web.Projections.Live;
using XenoAtom.CommandLine;
using Command = XenoAtom.CommandLine.Command;

namespace Noe.Host.Cli;

/// <summary>
/// Registers the Noe CLI command groups for Teams &amp; Models (<c>team</c>), Multi-Repo Projects (<c>repo</c>),
/// Live Mission Checklist (<c>mission</c>), Bot Soul (<c>soul</c>), Bot Routines (<c>routine</c>), and HomeLab
/// STT Proxy health checks (<c>voice</c>).
/// </summary>
public static partial class TeamsAndWorkboardCommands
{
    private static readonly IServiceProvider EmptyServices = new ServiceCollection().BuildServiceProvider();

    /// <summary>
    /// Attaches all teams, workboard, multi-repo, soul, routine, and voice commands to <paramref name="app"/>.
    /// </summary>
    public static CommandApp AddTo(
        CommandApp app,
        NoeCliContext? context = null,
        Func<HttpClient>? httpClientFactory = null,
        CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(app);
        RegisterAll(app, context, httpClientFactory, cancellationToken);
        return app;
    }

    /// <summary>
    /// Registers all command groups onto any <see cref="Command"/> root (matching <c>DomainCliCommandGroup.RegisterAll</c>).
    /// </summary>
    public static void RegisterAll(
        Command root,
        NoeCliContext? context = null,
        Func<HttpClient>? httpClientFactory = null,
        CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(root);

        root.Add(BuildTeamCommand(context, cancellationToken));
        root.Add(BuildMissionCommand(context, cancellationToken));
        root.Add(BuildRepoCommand(context, cancellationToken));
        root.Add(BuildSoulCommand(context, cancellationToken));
        root.Add(BuildRoutineCommand(context, cancellationToken));
        root.Add(BuildVoiceCommand(context, httpClientFactory, cancellationToken));
    }

    // -----------------------------------------------------------------------
    // Helpers: Command builders, Path/Identity/Project resolution, Output
    // -----------------------------------------------------------------------

    private static Command Group(string name, string help)
    {
        var command = new Command(name, help)
        {
            new CommandUsage(),
            new HelpOption(),
        };
        command.Add((runCtx, _) =>
        {
            runCtx.Error.WriteLine($"Specify a '{name}' subcommand. Run 'noe {name} --help' for available subcommands.");
            return ValueTask.FromResult(NoeCliExitCodes.UsageOrValidation);
        });
        return command;
    }

    private static Command Leaf(string name, string help) =>
        new(name, help)
        {
            new HelpOption(),
        };

    private static TextWriter ResolveOut(NoeCliContext? explicitContext, CommandRunContext runCtx) =>
        explicitContext is not null && !ReferenceEquals(explicitContext.Out, Console.Out)
            ? explicitContext.Out
            : runCtx.Out;

    private static TextWriter ResolveError(NoeCliContext? explicitContext, CommandRunContext runCtx) =>
        explicitContext is not null && !ReferenceEquals(explicitContext.Error, Console.Error)
            ? explicitContext.Error
            : runCtx.Error;

    private static NoePaths ResolvePaths(NoeCliContext context, string? explicitDataDir)
    {
        var explicitRoot = !string.IsNullOrWhiteSpace(explicitDataDir) ? explicitDataDir : context.DefaultDataDir;
        var loader = context.CreateConfigLoader();
        NoeConfig config;
        if (!string.IsNullOrWhiteSpace(explicitRoot))
        {
            var paths = new NoePaths(context.ResolveDataDir(explicitRoot));
            config = File.Exists(paths.ConfigFile)
                ? loader.Load(paths.ConfigFile).GetValidConfigOrThrow()
                : loader.Parse(string.Empty).GetValidConfigOrThrow();
            config.Node.DataDir = paths.Root;
            return NoePaths.FromConfig(config);
        }

        config = loader.Load(context.DefaultConfigPath).GetValidConfigOrThrow();
        return NoePaths.FromConfig(config);
    }

    private static TeamSubscriptionService CreateTeamService(
        SqliteLiveWorkspaceStore store,
        IIdentityStore identity,
        TimeProvider clock)
    {
        var sessions = new IdentitySessionService(identity, Options.Create(new IdentitySessionOptions()), clock);
        return new TeamSubscriptionService(new LiveTeamSubscriptionStore(store), identity, sessions);
    }

    private sealed record Resolution<T>(T? Value, string? ErrorCode, string? ErrorMessage, int ExitCode)
    {
        public bool IsSuccess => ErrorCode is null;
        public static Resolution<T> Ok(T value) => new(value, null, null, NoeCliExitCodes.Success);
        public static Resolution<T> Fail(string code, string message, int exitCode) => new(default, code, message, exitCode);
    }

    private sealed record ResolvedProject(WorkspaceId WorkspaceId, ProjectId ProjectId, string Slug, string Name, ViewerContext Viewer);

    private static async ValueTask<Resolution<ViewerContext>> ResolveDefaultViewerAsync(
        SharedJsonIdentityStore identity,
        string? teamFilter,
        CancellationToken ct)
    {
        return await identity.ExecuteAsync(tx =>
        {
            var activeMemberships = tx.ListUsers()
                .Where(u => u.Account.DisabledAt is null)
                .SelectMany(u => tx.ListMemberships(u.Account.UserId)
                    .Where(m => m.RemovedAt is null)
                    .Select(m => (User: u, Membership: m, Workspace: tx.FindWorkspace(m.WorkspaceId))))
                .Where(x => x.Workspace is not null)
                .OrderBy(x => x.Workspace!.CreatedAt)
                .ThenBy(x => x.Workspace!.WorkspaceId)
                .ThenByDescending(x => x.Membership.Role == WorkspaceRole.Owner)
                .ToArray();

            if (activeMemberships.Length == 0)
                return Resolution<ViewerContext>.Fail("team.no_owner", "Run 'noe auth create-owner' first.", NoeCliExitCodes.UsageOrValidation);

            if (string.IsNullOrWhiteSpace(teamFilter))
            {
                var first = activeMemberships[0];
                return Resolution<ViewerContext>.Ok(new ViewerContext(
                    first.User.Account.UserId,
                    first.User.Account.DisplayName,
                    first.User.Account.Handle,
                    first.Workspace!.WorkspaceId,
                    first.Membership.Role));
            }

            var filter = teamFilter.Trim();
            var byId = activeMemberships.FirstOrDefault(x => string.Equals(x.Workspace!.WorkspaceId.Value, filter, StringComparison.Ordinal));
            if (byId.Workspace is not null)
            {
                return Resolution<ViewerContext>.Ok(new ViewerContext(
                    byId.User.Account.UserId,
                    byId.User.Account.DisplayName,
                    byId.User.Account.Handle,
                    byId.Workspace.WorkspaceId,
                    byId.Membership.Role));
            }

            var byName = activeMemberships
                .Where(x => string.Equals(x.Workspace!.Name, filter, StringComparison.OrdinalIgnoreCase))
                .GroupBy(x => x.Workspace!.WorkspaceId)
                .Select(g => g.First())
                .ToArray();

            if (byName.Length == 1)
            {
                var match = byName[0];
                return Resolution<ViewerContext>.Ok(new ViewerContext(
                    match.User.Account.UserId,
                    match.User.Account.DisplayName,
                    match.User.Account.Handle,
                    match.Workspace!.WorkspaceId,
                    match.Membership.Role));
            }

            if (byName.Length > 1)
                return Resolution<ViewerContext>.Fail("team.ambiguous", $"Multiple teams match '{filter}'. Specify the team id from 'noe team list'.", NoeCliExitCodes.UsageOrValidation);

            return Resolution<ViewerContext>.Fail("team.not_found", $"Team '{filter}' not found.", NoeCliExitCodes.Error);
        }, ct).ConfigureAwait(false);
    }

    private static async ValueTask<Resolution<ResolvedProject>> ResolveProjectAsync(
        NoePaths paths,
        string projectSlug,
        string? teamFilter,
        CancellationToken ct)
    {
        if (!File.Exists(paths.MainDatabase))
            return Resolution<ResolvedProject>.Fail("project.not_found", $"Project '{projectSlug}' not found.", NoeCliExitCodes.Error);

        string? resolvedWorkspaceFilter = null;
        var identityPath = Path.Combine(paths.Root, "identity.json");
        if (!string.IsNullOrWhiteSpace(teamFilter))
        {
            var filter = teamFilter.Trim();
            if (File.Exists(identityPath))
            {
                var identity = new SharedJsonIdentityStore(identityPath);
                var teamViewer = await ResolveDefaultViewerAsync(identity, filter, ct).ConfigureAwait(false);
                if (teamViewer.IsSuccess)
                    resolvedWorkspaceFilter = teamViewer.Value!.WorkspaceId.Value;
                else if (teamViewer.ErrorCode == "team.ambiguous")
                    return Resolution<ResolvedProject>.Fail(teamViewer.ErrorCode, teamViewer.ErrorMessage!, teamViewer.ExitCode);
                else
                    resolvedWorkspaceFilter = filter;
            }
            else
            {
                resolvedWorkspaceFilter = filter;
            }
        }

        var matches = QueryMatchingProjects(paths.MainDatabase, projectSlug, resolvedWorkspaceFilter);
        if (matches.Count == 0)
            return Resolution<ResolvedProject>.Fail("project.not_found", $"Project '{projectSlug}' not found.", NoeCliExitCodes.Error);

        if (matches.Count > 1)
        {
            return Resolution<ResolvedProject>.Fail(
                "project.ambiguous",
                $"Multiple projects match slug '{projectSlug}'. Pass --team <team-id> to disambiguate.",
                NoeCliExitCodes.UsageOrValidation);
        }

        var match = matches[0];
        var workspaceId = new WorkspaceId(match.WorkspaceId);
        ViewerContext? viewer = null;
        if (File.Exists(identityPath))
        {
            var identity = new SharedJsonIdentityStore(identityPath);
            var teamViewer = await ResolveDefaultViewerAsync(identity, workspaceId.Value, ct).ConfigureAwait(false);
            if (teamViewer.IsSuccess)
                viewer = teamViewer.Value;
        }

        viewer ??= new ViewerContext(
            new UserId("cli-operator"),
            "Local Operator",
            "cli",
            workspaceId,
            WorkspaceRole.Owner);

        return Resolution<ResolvedProject>.Ok(new ResolvedProject(
            workspaceId,
            new ProjectId(match.ProjectId),
            match.Slug,
            match.Name,
            viewer));
    }

    private sealed record ProjectRow(string WorkspaceId, string ProjectId, string Slug, string Name);

    private static List<ProjectRow> QueryMatchingProjects(string dbPath, string slug, string? workspaceId)
    {
        using var db = new SqliteConnection(new SqliteConnectionStringBuilder
        {
            DataSource = dbPath,
            Mode = SqliteOpenMode.ReadOnly,
            Pooling = false,
            DefaultTimeout = 5,
        }.ToString());
        db.Open();

        using var check = db.CreateCommand();
        check.CommandText = "SELECT 1 FROM sqlite_master WHERE type='table' AND name='app_projects'";
        if (check.ExecuteScalar() is null)
            return [];

        using var cmd = db.CreateCommand();
        cmd.CommandText = workspaceId is null
            ? "SELECT workspace_id, project_id, slug, name FROM app_projects WHERE slug = $slug COLLATE NOCASE LIMIT 2"
            : "SELECT workspace_id, project_id, slug, name FROM app_projects WHERE workspace_id = $ws AND slug = $slug COLLATE NOCASE LIMIT 2";
        cmd.Parameters.AddWithValue("$slug", slug);
        if (workspaceId is not null)
            cmd.Parameters.AddWithValue("$ws", workspaceId);

        var rows = new List<ProjectRow>();
        using var reader = cmd.ExecuteReader();
        while (reader.Read())
        {
            rows.Add(new ProjectRow(reader.GetString(0), reader.GetString(1), reader.GetString(2), reader.GetString(3)));
        }

        return rows;
    }

    private static string? ScrubSecret(string? value, string? secret)
    {
        if (string.IsNullOrEmpty(value) || string.IsNullOrEmpty(secret))
            return value;

        return value.Replace(secret, "[redacted]", StringComparison.Ordinal);
    }

    private static bool IsLiveCommandException(Exception ex)
    {
        // LiveCommandException is internal to Noe.Web (InternalsVisibleTo only covers Noe.Web.Tests),
        // so match exact assembly and full type name rather than bare class Name.
        var type = ex.GetType();
        return type.Assembly == typeof(SqliteLiveWorkspaceStore).Assembly
            && string.Equals(type.FullName, "Noe.Web.Projections.Live.LiveCommandException", StringComparison.Ordinal);
    }

    private static int HandleException(TextWriter stderr, Exception ex, bool json, string? secretToScrub = null)
    {
        if (ex is NoeConfigException)
            return WriteError(stderr, "local.config", "Check noe.toml and the NOE_* configuration overrides.", NoeCliExitCodes.UsageOrValidation, json);

        if (ex is BotIntelligenceException botEx)
        {
            var exitCode = botEx.Status is >= 400 and < 500 and not 404
                ? NoeCliExitCodes.UsageOrValidation
                : NoeCliExitCodes.Error;
            return WriteError(stderr, botEx.Code, ScrubSecret(botEx.Message, secretToScrub) ?? botEx.Code, exitCode, json);
        }

        if (IsLiveCommandException(ex))
        {
            var code = ScrubSecret(ex.Message, secretToScrub) ?? "command.invalid";
            return WriteError(stderr, code, code, NoeCliExitCodes.UsageOrValidation, json);
        }

        if (ex is SqliteException)
            return WriteError(stderr, "local.database", "Cannot access noe.db. Check the data directory, schema and database lock.", NoeCliExitCodes.Error, json);

        if (ex is UnauthorizedAccessException)
            return WriteError(stderr, "auth.unauthorized", "Access denied for the selected team or resource.", NoeCliExitCodes.Error, json);

        if (ex is KeyNotFoundException)
            return WriteError(stderr, "resource.not_found", "Requested resource was not found.", NoeCliExitCodes.Error, json);

        var message = ScrubSecret(ex.Message, secretToScrub) ?? "Command failed.";
        return WriteError(stderr, "runtime.failed", message, NoeCliExitCodes.Error, json);
    }

    private static int WriteError(TextWriter stderr, string code, string message, int exitCode, bool json)
    {
        if (json)
        {
            var payload = new TeamsAndWorkboardCliErrorOutput(code, message, exitCode);
            stderr.WriteLine(JsonSerializer.Serialize(payload, TeamsAndWorkboardCliJsonContext.Default.TeamsAndWorkboardCliErrorOutput));
        }
        else
        {
            stderr.WriteLine($"error [{code}]: {message}");
        }

        return exitCode;
    }

    private static int WriteJson<T>(TextWriter stdout, T payload, JsonTypeInfo<T> typeInfo)
    {
        stdout.WriteLine(JsonSerializer.Serialize(payload, typeInfo));
        return NoeCliExitCodes.Success;
    }
}
