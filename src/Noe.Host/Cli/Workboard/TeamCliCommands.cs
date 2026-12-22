using Noe.Contracts.Ui;
using Noe.Host.Cli.Core;
using Noe.Identity.Sessions;
using Noe.Web.Projections.Live;
using XenoAtom.CommandLine;
using Command = XenoAtom.CommandLine.Command;

namespace Noe.Host.Cli;

public static partial class TeamsAndWorkboardCommands
{
    // -----------------------------------------------------------------------
    // 1. team: list | create <name> | models
    // -----------------------------------------------------------------------

    public static Command BuildTeamCommand(NoeCliContext? context = null, CancellationToken ct = default)
    {
        var group = Group("team", "Manage Noe teams, workspaces, and per-team model catalogs.");
        group.Add(BuildTeamListSubcommand(context, ct));
        group.Add(BuildTeamCreateSubcommand(context, ct));
        group.Add(BuildTeamModelsSubcommand(context, ct));
        return group;
    }

    private static Command BuildTeamListSubcommand(NoeCliContext? explicitContext, CancellationToken ct)
    {
        string? dataDir = null;
        var json = false;
        var cmd = Leaf("list", "List accessible teams.");
        cmd.Add("data-dir=", "Node data {DIR}.", v => dataDir = v);
        cmd.Add("json", "Emit JSON output.", v => json = v is not null);
        cmd.Add(async (runCtx, _) =>
        {
            var effectiveContext = explicitContext ?? NoeCliContext.CreateDefault();
            var stdout = ResolveOut(explicitContext, runCtx);
            var stderr = ResolveError(explicitContext, runCtx);
            try
            {
                var paths = ResolvePaths(effectiveContext, dataDir);
                var identityPath = Path.Combine(paths.Root, "identity.json");
                if (!File.Exists(identityPath))
                {
                    IReadOnlyList<TeamCliSummary> empty = [];
                    if (json)
                        return WriteJson(stdout, empty, TeamsAndWorkboardCliJsonContext.Default.IReadOnlyListTeamCliSummary);

                    stdout.WriteLine("No teams found. Run 'noe auth create-owner' first.");
                    return NoeCliExitCodes.Success;
                }

                var identity = new SharedJsonIdentityStore(identityPath);
                var viewerResult = await ResolveDefaultViewerAsync(identity, teamFilter: null, ct).ConfigureAwait(false);
                if (!viewerResult.IsSuccess)
                    return WriteError(stderr, viewerResult.ErrorCode!, viewerResult.ErrorMessage!, viewerResult.ExitCode, json);

                IReadOnlyList<TeamCliSummary> items;
                if (File.Exists(paths.MainDatabase))
                {
                    var store = new SqliteLiveWorkspaceStore(paths.MainDatabase, effectiveContext.TimeProvider);
                    var service = CreateTeamService(store, identity, effectiveContext.TimeProvider);
                    var teams = await service.ListMyTeamsAsync(viewerResult.Value!, ct).ConfigureAwait(false);
                    items = teams.Select(ToTeamCliSummary).ToArray();
                }
                else
                {
                    items = await ReadTeamsFromIdentityOnlyAsync(identity, viewerResult.Value!, ct).ConfigureAwait(false);
                }

                if (json)
                    return WriteJson(stdout, items, TeamsAndWorkboardCliJsonContext.Default.IReadOnlyListTeamCliSummary);

                if (items.Count == 0)
                {
                    stdout.WriteLine("No teams found.");
                    return NoeCliExitCodes.Success;
                }

                foreach (var team in items)
                {
                    var defaultModel = FormatDefaultModel(team.DefaultProviderKey, team.DefaultModelId);
                    stdout.WriteLine(
                        $"{team.TeamId}\t{team.Name}\trole={team.Role}\tmembers={team.MemberCount}\tprojects={team.ProjectCount}\tsubs={team.SubscriptionCount}\tdefault={defaultModel}");
                }

                return NoeCliExitCodes.Success;
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                return HandleException(stderr, ex, json);
            }
            finally
            {
                dataDir = null;
                json = false;
            }
        });
        return cmd;
    }

    private static Command BuildTeamCreateSubcommand(NoeCliContext? explicitContext, CancellationToken ct)
    {
        string? name = null;
        string? defaultProvider = null;
        string? defaultModel = null;
        string? dataDir = null;
        var json = false;
        var cmd = Leaf("create", "Create a new team.");
        cmd.Add("<name>", "Team display name.", v => name = v);
        cmd.Add("default-provider=", "Optional default provider key.", v => defaultProvider = v);
        cmd.Add("default-model=", "Optional default model id.", v => defaultModel = v);
        cmd.Add("data-dir=", "Node data {DIR}.", v => dataDir = v);
        cmd.Add("json", "Emit JSON output.", v => json = v is not null);
        cmd.Add(async (runCtx, _) =>
        {
            var effectiveContext = explicitContext ?? NoeCliContext.CreateDefault();
            var stdout = ResolveOut(explicitContext, runCtx);
            var stderr = ResolveError(explicitContext, runCtx);
            try
            {
                if (string.IsNullOrWhiteSpace(name))
                    return WriteError(stderr, "team.name_required", "Argument <name> is required.", NoeCliExitCodes.UsageOrValidation, json);

                var paths = ResolvePaths(effectiveContext, dataDir);
                var identityPath = Path.Combine(paths.Root, "identity.json");
                if (!File.Exists(identityPath))
                    return WriteError(stderr, "team.no_owner", "Run 'noe auth create-owner' first.", NoeCliExitCodes.UsageOrValidation, json);

                var identity = new SharedJsonIdentityStore(identityPath);
                var viewerResult = await ResolveDefaultViewerAsync(identity, teamFilter: null, ct).ConfigureAwait(false);
                if (!viewerResult.IsSuccess)
                    return WriteError(stderr, viewerResult.ErrorCode!, viewerResult.ErrorMessage!, viewerResult.ExitCode, json);

                var store = new SqliteLiveWorkspaceStore(paths.MainDatabase, effectiveContext.TimeProvider);
                var service = CreateTeamService(store, identity, effectiveContext.TimeProvider);
                var created = await service.CreateTeamAsync(
                    viewerResult.Value!,
                    new CreateTeamRequest(name.Trim(), defaultProvider?.Trim(), defaultModel?.Trim()),
                    ct).ConfigureAwait(false);

                var dto = ToTeamCliSummary(created);
                if (json)
                    return WriteJson(stdout, dto, TeamsAndWorkboardCliJsonContext.Default.TeamCliSummary);

                stdout.WriteLine($"Created team '{dto.Name}' ({dto.TeamId}).");
                return NoeCliExitCodes.Success;
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                return HandleException(stderr, ex, json);
            }
            finally
            {
                name = null;
                defaultProvider = null;
                defaultModel = null;
                dataDir = null;
                json = false;
            }
        });
        return cmd;
    }

    private static Command BuildTeamModelsSubcommand(NoeCliContext? explicitContext, CancellationToken ct)
    {
        string? teamFilter = null;
        string? dataDir = null;
        var json = false;
        var cmd = Leaf("models", "Show configured providers, subscriptions, and enabled models for a team.");
        cmd.Add("team|workspace=", "Team id or name (defaults to the first team).", v => teamFilter = v);
        cmd.Add("data-dir=", "Node data {DIR}.", v => dataDir = v);
        cmd.Add("json", "Emit JSON output.", v => json = v is not null);
        cmd.Add(async (runCtx, _) =>
        {
            var effectiveContext = explicitContext ?? NoeCliContext.CreateDefault();
            var stdout = ResolveOut(explicitContext, runCtx);
            var stderr = ResolveError(explicitContext, runCtx);
            try
            {
                var paths = ResolvePaths(effectiveContext, dataDir);
                var identityPath = Path.Combine(paths.Root, "identity.json");
                if (!File.Exists(identityPath))
                    return WriteError(stderr, "team.no_owner", "Run 'noe auth create-owner' first.", NoeCliExitCodes.UsageOrValidation, json);

                var identity = new SharedJsonIdentityStore(identityPath);
                var viewerResult = await ResolveDefaultViewerAsync(identity, teamFilter, ct).ConfigureAwait(false);
                if (!viewerResult.IsSuccess)
                    return WriteError(stderr, viewerResult.ErrorCode!, viewerResult.ErrorMessage!, viewerResult.ExitCode, json);

                TeamModelCatalogCliOutput dto;
                if (File.Exists(paths.MainDatabase))
                {
                    var store = new SqliteLiveWorkspaceStore(paths.MainDatabase, effectiveContext.TimeProvider);
                    var service = CreateTeamService(store, identity, effectiveContext.TimeProvider);
                    var catalog = await service.GetTeamCatalogAsync(viewerResult.Value!, ct).ConfigureAwait(false);
                    dto = ToTeamCatalogCliOutput(catalog);
                }
                else
                {
                    var ws = await identity.ExecuteAsync(tx => tx.FindWorkspace(viewerResult.Value!.WorkspaceId), ct).ConfigureAwait(false);
                    dto = new TeamModelCatalogCliOutput(
                        viewerResult.Value!.WorkspaceId.Value,
                        ws?.Name ?? viewerResult.Value!.WorkspaceId.Value,
                        DefaultProviderKey: null,
                        DefaultModelId: null,
                        DefaultCodingModelId: null,
                        DefaultCompactionModelId: null,
                        Revision: 0,
                        Subscriptions: [],
                        EnabledModels: []);
                }

                if (json)
                    return WriteJson(stdout, dto, TeamsAndWorkboardCliJsonContext.Default.TeamModelCatalogCliOutput);

                stdout.WriteLine($"Team: {dto.TeamName} ({dto.TeamId}) · revision={dto.Revision}");
                stdout.WriteLine($"Default model:    {FormatDefaultModel(dto.DefaultProviderKey, dto.DefaultModelId)}");
                if (!string.IsNullOrWhiteSpace(dto.DefaultCodingModelId))
                    stdout.WriteLine($"Coding default:   {dto.DefaultCodingModelId}");
                if (!string.IsNullOrWhiteSpace(dto.DefaultCompactionModelId))
                    stdout.WriteLine($"Compaction model: {dto.DefaultCompactionModelId}");

                if (dto.Subscriptions.Count == 0)
                {
                    stdout.WriteLine("No team model subscriptions configured.");
                    return NoeCliExitCodes.Success;
                }

                stdout.WriteLine($"Subscriptions ({dto.Subscriptions.Count}):");
                foreach (var sub in dto.Subscriptions)
                {
                    var state = sub.Enabled ? "enabled" : "disabled";
                    var cred = sub.HasCredential ? $"credential={sub.MaskedHint ?? "configured"}" : "credential=none";
                    stdout.WriteLine(
                        $"  {sub.ProviderKey}\t{sub.DisplayName}\ttype={sub.ProviderType}\tkind={sub.Kind}\tstate={state}\t{cred}\tmodels={sub.Models.Count}");
                }

                if (dto.EnabledModels.Count > 0)
                {
                    stdout.WriteLine($"Enabled models ({dto.EnabledModels.Count}):");
                    foreach (var model in dto.EnabledModels)
                    {
                        var flags = BuildModelFlags(model);
                        stdout.WriteLine($"  {model.ProviderKey}/{model.ModelId}{flags}");
                    }
                }

                return NoeCliExitCodes.Success;
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                return HandleException(stderr, ex, json);
            }
            finally
            {
                teamFilter = null;
                dataDir = null;
                json = false;
            }
        });
        return cmd;
    }

    private static async ValueTask<IReadOnlyList<TeamCliSummary>> ReadTeamsFromIdentityOnlyAsync(
        SharedJsonIdentityStore identity,
        ViewerContext viewer,
        CancellationToken ct)
    {
        return await identity.ExecuteAsync(tx =>
        {
            return (IReadOnlyList<TeamCliSummary>)(from m in tx.ListMemberships(viewer.UserId)
                where m.RemovedAt is null
                let team = tx.FindWorkspace(m.WorkspaceId)
                where team is not null
                orderby team.Name, team.WorkspaceId
                let members = tx.ListMembers(m.WorkspaceId).Count(x => x.RemovedAt is null)
                select new TeamCliSummary(
                    team.WorkspaceId.Value,
                    team.Name,
                    m.Role.ToString(),
                    members,
                    0,
                    0,
                    null,
                    null,
                    viewer.WorkspaceId == team.WorkspaceId)).ToArray();
        }, ct).ConfigureAwait(false);
    }

    private static string FormatDefaultModel(string? providerKey, string? modelId)
    {
        if (string.IsNullOrWhiteSpace(providerKey) && string.IsNullOrWhiteSpace(modelId))
            return "(none)";
        if (string.IsNullOrWhiteSpace(providerKey))
            return modelId!;
        if (string.IsNullOrWhiteSpace(modelId))
            return providerKey;
        return $"{providerKey}/{modelId}";
    }

    private static string BuildModelFlags(TeamModelOptionCliOutput model)
    {
        var tags = new List<string>();
        if (model.IsDefault) tags.Add("default");
        if (model.IsCodingDefault) tags.Add("coding");
        if (model.IsCompactionDefault) tags.Add("compaction");
        if (model.SupportsAudioInput) tags.Add("audio");
        return tags.Count == 0 ? string.Empty : $" [{string.Join(", ", tags)}]";
    }

    private static TeamCliSummary ToTeamCliSummary(TeamSummaryDto team) =>
        new(
            team.TeamId.Value,
            team.Name,
            team.MyRole.ToString(),
            team.MemberCount,
            team.ProjectCount,
            team.SubscriptionCount,
            team.DefaultProviderKey,
            team.DefaultModelId,
            team.IsCurrent);

    private static TeamModelCatalogCliOutput ToTeamCatalogCliOutput(TeamModelCatalogSnapshot catalog) =>
        new(
            catalog.TeamId.Value,
            catalog.TeamName,
            catalog.DefaultProviderKey,
            catalog.DefaultModelId,
            catalog.DefaultCodingModelId,
            catalog.DefaultCompactionModelId,
            catalog.Revision,
            catalog.Subscriptions.Select(s => new TeamSubscriptionCliOutput(
                s.SubscriptionId,
                s.ProviderKey,
                s.ProviderType,
                s.DisplayName,
                s.Kind.ToString(),
                s.ApiBaseUrl,
                s.DefaultModelId,
                s.HasCredential,
                s.MaskedHint,
                s.Enabled,
                s.Models.Select(ToModelOptionCliOutput).ToArray(),
                s.Revision,
                s.CreatedAt,
                s.UpdatedAt)).ToArray(),
            catalog.EnabledModels.Select(ToModelOptionCliOutput).ToArray());

    private static TeamModelOptionCliOutput ToModelOptionCliOutput(TeamModelOptionDto m) =>
        new(
            m.ProviderKey,
            m.ModelId,
            m.DisplayName,
            m.Enabled,
            m.IsDefault,
            m.SupportsAudioInput,
            m.IsCodingDefault,
            m.IsCompactionDefault);
}
