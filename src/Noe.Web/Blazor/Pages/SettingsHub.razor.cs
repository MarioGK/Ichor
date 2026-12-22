using System.Globalization;
using Microsoft.AspNetCore.Components;
using Microsoft.JSInterop;
using BlazorBlueprint.Components;
using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Blazor.Components.Settings;
using Noe.Web.Blazor.State;
using Noe.Web.Projections;
using Noe.Web.Projections.Live;
using Noe.Web.Realtime;

namespace Noe.Web.Blazor.Pages;

public partial class SettingsHub
{
    private static readonly (string Label, string Slot)[] DefaultSlots =
        [("Bot", "bot"), ("Coding", "coding"), ("Compaction", "compaction")];

    private static readonly IReadOnlySet<NoeStateArea> Areas =
        new HashSet<NoeStateArea> { NoeStateArea.Teams, NoeStateArea.Shell, NoeStateArea.Workboard };

    private string? _error;
    private bool _saving;
    private WorkspaceId? _switchingTeam;
    private PendingConfirm? _confirm;
    private string? _modelsFor;
    private string? _loadedWorkspace;
    private string _filter = string.Empty;
    private BbInputGroupInput? _searchInput;
    private SettingsCard? _providersCard;
    private Task? _searchData;
    private SubscriptionDraft? _sub;
    private TeamSubscriptionSummaryDto? _reAuthSub;
    private TeamLoadBalanceStrategy _loadBalanceStrategy = TeamLoadBalanceStrategy.QuotaAware;
    private readonly Dictionary<string, string> _defaults = new(StringComparer.Ordinal) { ["bot"] = "", ["coding"] = "", ["compaction"] = "" };
    private VoiceCapabilitiesDto? _voice;
    private VoiceProxyStatusDto? _proxy;
    private bool _testingProxy;
    private bool? _browserStt;
    private string? _repoProject;
    private bool _attaching;
    private string _repoAlias = string.Empty;
    private string _repoPath = string.Empty;
    private string _repoBranch = "main";
    private SeededWorkspaceDetail? _workspace;
    private string? _discoveredWorkspace;
    private ElementReference _body;
    private string? _scrolledFor;

    /// <summary>A destructive action waiting for confirmation in the alert dialog.</summary>
    private sealed record PendingConfirm(string Title, string Body, string Action, Func<Task> Run);

    private sealed record VoiceProbe(bool SpeechRecognition, bool MediaRecorder, bool SecureContext);

    [Parameter] public string? Tab { get; set; }

    protected override IReadOnlySet<NoeStateArea>? ObservedAreas => Areas;

    private string Current => SettingsSectionCatalog.Resolve(Tab).Key;
    private IReadOnlyList<TeamSubscriptionSummaryDto> Subscriptions => State.Catalog?.Subscriptions ?? [];
    private SeededWorkspaceDetail? Workspace => _workspace;
    private bool CanManage => State.Viewer?.Role == WorkspaceRole.Owner;
    private bool Filtering => !string.IsNullOrWhiteSpace(_filter);
    private string WorkspaceName => State.CurrentTeam?.Name ?? State.Catalog?.TeamName ?? "Workspace";
    private string RoleKey => State.Viewer?.Role.ToString().ToLowerInvariant() ?? "signed-out";
    private string RoleLabel => State.Viewer?.Role.ToString() ?? "Signed out";
    private int EnabledModelCount => State.Catalog?.EnabledModels.Count ?? 0;

    private string ModelsEmptyBody => (Subscriptions.Count, CanManage) switch
    {
        (0, true) => "Connect a provider and its models appear here. Then pick the default for bots, coding and compaction.",
        (0, false) => "Models appear here once a workspace owner connects a provider.",
        (_, true) => "Your connections have no enabled models yet. Edit a connection and list the models this workspace may use.",
        _ => "None of this workspace’s connections have enabled models yet. Ask a workspace owner to enable some."
    };

    private Task OpenShortcutsDialogAsync() =>
        InvokeModuleVoidAsync("/js/noe-shortcuts.js", "openShortcutsDialog");

    private static string SearchTerms(string key) => key switch
    {
        "preferences" => "chat editor font size display spacing density motion animations accessibility timestamps sidebar badge send Enter keyboard shortcuts archive archived restore threads",
        "fleet" => "servers cpu memory disk cost spend usage tokens",
        "sandboxes" => "containers runners images readiness",
        "events" => "activity log realtime statuses",
        "analytics" => "cost usage tokens charts",
        "audit" => "history log outcome who changed",
        "logs" => "errors warnings failures diagnostics server turns",
        "recoverability" => "backups restore snapshots",
        "onboarding" => "setup readiness checklist golden image",
        _ => string.Empty
    };

    private static string ScopeIcon(SettingsScope scope) => scope switch
    {
        SettingsScope.Project => "folder",
        SettingsScope.Activity => "activity",
        SettingsScope.Device => "eye",
        _ => "users"
    };

    private string ScopeText(SettingsSection section)
    {
        var workspace = State.CurrentTeam?.Name ?? State.Catalog?.TeamName ?? "this workspace";
        return section.Scope switch
        {
            SettingsScope.Project => "Applies to one project at a time. Choose the project below.",
            SettingsScope.Activity => $"Activity across {workspace}.",
            SettingsScope.Personal => "Saved in this browser for your account in this workspace.",
            SettingsScope.Device => $"Combines this browser’s speech support with the models in {workspace}.",
            _ when State.Viewer is null => "Sign in to see this workspace’s settings.",
            _ when CanManage => $"Applies to everyone in {workspace}.",
            _ => $"Applies to everyone in {workspace}. Workspace owners make changes."
        };
    }

    private void ConfirmDeleteSubscription(TeamSubscriptionSummaryDto sub) => _confirm = new(
        $"Delete {sub.DisplayName}?",
        "Bots in this workspace stop using this connection and its models. Saved credentials are removed.",
        "Delete connection", () => DeleteSubscriptionAsync(sub));

    private void ConfirmRemoveRepository(ProjectRepoSummary repo) => _confirm = new(
        $"Remove {repo.Alias}?",
        "The project stops using this repository. The checkout on the server is not deleted.",
        "Remove repository", () => State.RemoveRepositoryAsync(repo.RepoId));

    private void OnConfirmOpenChanged(bool open)
    {
        if (!open && !_saving) _confirm = null;
    }

    private async Task ConfirmAsync()
    {
        if (_confirm is not { } pending) return;
        await RunAsync(pending.Run);
        _confirm = null;
    }

    private async Task SwitchTeamAsync(WorkspaceId team)
    {
        if (_switchingTeam is not null) return;
        _switchingTeam = team;
        try { await State.SwitchTeamAsync(team); }
        finally { _switchingTeam = null; }
    }

    private void EditSubscription(SubscriptionDraft draft)
    {
        _error = null;
        _reAuthSub = null;
        draft.Workspace = State.CurrentWorkspaceId;
        _sub = draft;
    }

    private void StartReAuth(TeamSubscriptionSummaryDto sub)
    {
        _error = null;
        _sub = null;
        _reAuthSub = sub;
    }

    private Dictionary<AccountPoolKey, int> PoolCounts()
    {
        var counts = new Dictionary<AccountPoolKey, int>();
        foreach (var s in Subscriptions.Where(s => s.Enabled))
        {
            var key = AccountPoolKey.From(s);
            counts[key] = counts.GetValueOrDefault(key) + 1;
        }
        return counts;
    }

    private Dictionary<string, TeamAccountHealthDto> AccountHealthMap()
    {
        if (State.Viewer is not { } viewer || Optional<IAccountPoolStatusProvider>() is not { } provider)
            return [];
        return provider.GetStatus(viewer.WorkspaceId).ToDictionary(h => h.SubscriptionId, StringComparer.Ordinal);
    }

    private async Task RunAsync(Func<Task> action)
    {
        if (_saving) return;
        _saving = true;
        _error = null;
        try { await action(); }
        catch (LiveCommandException ex)
        {
            _error = ex.Message switch
            {
                "invalid_alias" => "Use lowercase letters, numbers, dots, underscores or hyphens. Start with a letter or number.",
                "alias_taken" => "This project already uses that repository alias.",
                "alias_reserved" => "Noe uses that alias itself. Choose another one.",
                "invalid_local_path" or "local_path_required" or "invalid_address" => "Enter a Git address such as https://github.com/acme/api.git, or a folder on this host.",
                "address_with_password" => "Leave the password out of the address. Servers use their own Git sign-in.",
                "repository_attached" => "This project already has that repository.",
                "duplicate_provider_key" => "That provider key is already in use in this workspace.",
                "invalid_provider_type" => "Select a supported provider type.",
                "provider_credential_required" or "new_credential_required" => "Enter an API key for this provider.",
                "default_model_not_enabled" => "Choose a default from the enabled models.",
                "invalid_provider_url" or "provider_url_required" => "Enter the provider’s HTTP or HTTPS base URL.",
                _ => "Check the required fields and try again."
            };
        }
        catch (UnauthorizedAccessException) { _error = "You no longer have permission to change this workspace."; }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            _error = "Couldn’t save these settings. Check your connection and try again.";
        }
        finally { _saving = false; }
    }

    private async Task ClearFilterAsync()
    {
        _filter = string.Empty;
        if (_searchInput is not null) await TryFocusAsync(_searchInput.Element);
    }

    private Task FocusProvidersAsync() => _providersCard is { } card ? TryFocusAsync(card.TitleElement) : Task.CompletedTask;

    private static async Task TryFocusAsync(ElementReference element)
    {
        try { await element.FocusAsync(); }
        catch (Exception ex) when (ex is JSException or JSDisconnectedException or InvalidOperationException or TaskCanceledException) { }
    }

    private bool Matches(string text) => text.Contains(_filter.Trim(), StringComparison.OrdinalIgnoreCase);

    private (bool Show, IReadOnlyList<T> Rows) FilterRows<T>(IReadOnlyList<T>? rows, string heading, Func<T, string> describe)
    {
        if (Matches(heading))
            return (true, rows ?? []);

        var matches = rows?.Where(row => Matches(describe(row))).ToArray() ?? [];
        return (matches.Length > 0, matches);
    }

    protected override async Task OnInitializedAsync() => await State.EnsureInitializedAsync();

    protected override async Task OnParametersSetAsync()
    {
        _loadedWorkspace = State.CurrentWorkspaceId;
        _error = null;
        _sub = null;
        _reAuthSub = null;
        SyncDefaults();
        await LoadSectionAsync();
    }

    protected override async Task OnStateChangedAsync(NoeStateChange change)
    {
        if (_loadedWorkspace == State.CurrentWorkspaceId)
        {
            if (change.Area == NoeStateArea.Teams) SyncDefaults();
            return;
        }
        _loadedWorkspace = State.CurrentWorkspaceId;
        _sub = null;
        _reAuthSub = null;
        _modelsFor = null;
        _workspace = null;
        _voice = null;
        _proxy = null;
        _repoProject = null;
        ResetRepoForm();
        _searchData = null;
        _filter = string.Empty;
        _error = null;
        SyncDefaults();
        if (State.IsInitialized) await LoadSectionAsync();
    }

    private async Task LoadSectionAsync()
    {
        switch (Current)
        {
            case "voice":
                await LoadVoiceAsync();
                break;
            case "repositories" when _repoProject is null:
                _repoProject = State.FocusedProject?.Slug ?? State.Projects.FirstOrDefault()?.Slug;
                if (_repoProject is not null && State.FocusedProject?.Slug != _repoProject)
                    await State.FocusProjectAsync(_repoProject);
                break;
            case "vault" or "skills" or "mcp" or "members":
                await LoadWorkspaceAsync();
                break;
        }
    }

    // Share the initial metadata load across keystrokes. Typing never changes the focused project.
    private Task LoadSearchDataAsync() => Filtering
        ? _searchData ??= LoadMetadataAsync()
        : Task.CompletedTask;

    private async Task LoadMetadataAsync()
    {
        await LoadWorkspaceAsync();
        await LoadVoiceAsync();
    }

    private async Task LoadWorkspaceAsync()
    {
        if (State.Viewer is not { } viewer) return;
        try
        {
            if (_workspace is null && Optional<INoeRichProjectionReader>() is { } rich)
            {
                var actor = Optional<NoeCircuitContext>() is { } circuit ? await circuit.GetValidatedPrincipalAsync() : null;
                var detail = await rich.GetWorkspaceDetailAsync(viewer, principal: actor);
                if (State.Viewer == viewer) _workspace = detail;
            }
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            _error = "Couldn’t load workspace settings. Reopen this section to retry.";
        }
    }

    private async Task LoadVoiceAsync()
    {
        if (_voice is null && State.Viewer is { } viewer && Optional<INoeVoiceCapabilityService>() is { } voice)
        {
            var capabilities = await voice.GetCapabilitiesAsync(viewer, State.FocusedProject?.BotThreadId);
            if (State.Viewer == viewer) _voice = capabilities;
        }
    }

    protected override async Task OnAfterRenderAsync(bool firstRender)
    {
        // Only the body scrolls; opening another section starts it at the top instead of mid-page.
        if (_scrolledFor != Current)
        {
            var first = _scrolledFor is null;
            _scrolledFor = Current;
            if (!first) await InvokeModuleVoidAsync("/js/noe-ui.js", "scrollToTop", _body);
        }
        if (Current == "team" && _discoveredWorkspace != State.CurrentWorkspaceId &&
            Subscriptions.Any(s => s.Enabled && s.Kind is (TeamSubscriptionKind.CodexCli or TeamSubscriptionKind.OpenCodeCli) && !s.HasCredential))
        {
            _discoveredWorkspace = State.CurrentWorkspaceId;
            await State.DiscoverModelsAsync();
        }
        if ((Current == "voice" || Filtering) && _browserStt is null)
        {
            var probe = await InvokeModuleAsync<VoiceProbe?>("/js/noe-ui.js", "voiceProbe");
            if (probe is not null)
            {
                _browserStt = probe.SpeechRecognition;
                StateHasChanged();
            }
        }
    }

    private void SyncDefaults()
    {
        if (State.Catalog is not { } catalog)
        {
            foreach (var (_, slot) in DefaultSlots) _defaults[slot] = string.Empty;
            return;
        }
        _defaults["bot"] = Pick(catalog, static m => m.IsDefault);
        _defaults["coding"] = Pick(catalog, static m => m.IsCodingDefault);
        _defaults["compaction"] = Pick(catalog, static m => m.IsCompactionDefault);
        _loadBalanceStrategy = catalog.LoadBalanceStrategy;
    }

    private static string Pick(TeamModelCatalogSnapshot catalog, Func<TeamModelOptionDto, bool> predicate) =>
        catalog.EnabledModels.FirstOrDefault(predicate) is { } m ? $"{m.ProviderKey}|{m.ModelId}" : string.Empty;

    private async Task SaveSubscriptionAsync()
    {
        if (_sub is not { } draft || draft.Workspace != State.CurrentWorkspaceId || !CanManage || State.Viewer is not { } viewer || Optional<INoeTeamSubscriptionService>() is not { } teams)
            return;

        var models = (draft.Models ?? string.Empty).Split([',', ' ', '\n'], StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
        if (!string.IsNullOrWhiteSpace(draft.DefaultModel) && !models.Contains(draft.DefaultModel.Trim()))
            models = [draft.DefaultModel.Trim(), .. models];
        var priority = int.TryParse(draft.PriorityText, out var parsedPriority) ? parsedPriority : 0;
        var weight = int.TryParse(draft.WeightText, out var parsedWeight) ? parsedWeight : 1;
        await teams.UpsertSubscriptionAsync(viewer, new UpsertTeamSubscriptionRequest(
            draft.ProviderKey.Trim(), string.IsNullOrWhiteSpace(draft.ProviderType) ? draft.ProviderKey.Trim() : draft.ProviderType.Trim(),
            draft.DisplayName.Trim(), draft.Kind, string.IsNullOrEmpty(draft.Secret) ? null : draft.Secret,
            string.IsNullOrWhiteSpace(draft.BaseUrl) ? null : draft.BaseUrl.Trim(),
            string.IsNullOrWhiteSpace(draft.DefaultModel) ? null : draft.DefaultModel.Trim(), models, draft.Enabled,
            AccountId: draft.AccountId, Priority: priority, Weight: weight), draft.Id);
        draft.Secret = null;
        _sub = null;
        State.ShowToast("success", "Subscription saved", null);
        await State.RefreshCatalogAsync();
    }

    private async Task DeleteSubscriptionAsync(TeamSubscriptionSummaryDto sub)
    {
        if (State.Viewer is not { } viewer || Optional<INoeTeamSubscriptionService>() is not { } teams)
            return;
        await teams.DeleteSubscriptionAsync(viewer, sub.SubscriptionId);
        await State.RefreshCatalogAsync();
    }

    private async Task SaveDefaultsAsync()
    {
        if (State.Viewer is not { } viewer || Optional<INoeTeamSubscriptionService>() is not { } teams)
            return;

        static (string? Provider, string? Model) Split(string value) =>
            value.Split('|', 2) is [var p, var m] ? (p, m) : (null, null);

        var bot = Split(_defaults["bot"]);
        await teams.UpdateModelDefaultsAsync(viewer, new UpdateTeamModelDefaultsRequest(bot.Provider, bot.Model,
            Split(_defaults["coding"]).Model, Split(_defaults["compaction"]).Model, _loadBalanceStrategy));
        State.ShowToast("success", "Model defaults saved", null);
        await State.RefreshCatalogAsync();
    }

    private async Task TestProxyAsync()
    {
        if (Optional<INoeVoiceCapabilityService>() is not { } voice)
        {
            _proxy = new VoiceProxyStatusDto(false, false, null, null, null, "Voice service isn't enabled on this host.");
            return;
        }

        _testingProxy = true;
        try
        {
            _proxy = await voice.TestHomeLabProxyAsync();
        }
        finally
        {
            _testingProxy = false;
        }
    }

    private void ResetRepoForm()
    {
        _attaching = false;
        _repoAlias = _repoPath = string.Empty;
        _repoBranch = "main";
    }

    private async Task AttachRepoAsync()
    {
        if (!CanManage || _repoProject is null || State.FocusedProject?.Slug != _repoProject) return;
        var repo = await State.AttachRepositoryAsync(new AttachProjectRepoRequest(_repoAlias.Trim(), _repoPath.Trim(),
            DefaultBranch: string.IsNullOrWhiteSpace(_repoBranch) ? "main" : _repoBranch.Trim()));
        if (repo is not null) ResetRepoForm();
        else _error = "Could not attach this repository.";
    }

    private async Task SelectRepoProjectAsync(string? project)
    {
        ResetRepoForm();
        _repoProject = string.IsNullOrEmpty(project) ? null : project;
        if (_repoProject is not null)
            await State.FocusProjectAsync(_repoProject);
    }

    private static string KindLabel(TeamSubscriptionKind kind) => kind switch
    {
        TeamSubscriptionKind.ApiKey => "API key",
        TeamSubscriptionKind.OpenAiCompatibleEndpoint => "OpenAI-compatible URL",
        TeamSubscriptionKind.CodexCli => "Codex CLI",
        TeamSubscriptionKind.ClaudeCodeCli => "Claude Code CLI",
        TeamSubscriptionKind.AntigravityCli => "Antigravity CLI",
        TeamSubscriptionKind.OpenCodeCli => "OpenCode CLI",
        _ => kind.ToString()
    };

    private sealed class SubscriptionDraft
    {
        public bool Enabled { get; set; } = true;
        public string? Workspace { get; set; }
        public string? Id { get; set; }
        public TeamSubscriptionKind Kind { get; set; } = TeamSubscriptionKind.ApiKey;
        public string DisplayName { get; set; } = string.Empty;
        public string ProviderKey { get; set; } = string.Empty;
        public string? ProviderType { get; set; } = "openai-chat";
        public string? Secret { get; set; }
        public string? BaseUrl { get; set; }
        public string? DefaultModel { get; set; }
        public string? Models { get; set; }
        public string? AccountId { get; set; }
        public string PriorityText { get; set; } = "0";
        public string WeightText { get; set; } = "1";

        public static SubscriptionDraft From(TeamSubscriptionSummaryDto sub) => new()
        {
            Enabled = sub.Enabled,
            Id = sub.SubscriptionId,
            Kind = sub.Kind,
            DisplayName = sub.DisplayName,
            ProviderKey = sub.ProviderKey,
            ProviderType = sub.ProviderType,
            BaseUrl = sub.ApiBaseUrl,
            DefaultModel = sub.DefaultModelId,
            Models = string.Join(", ", sub.Models.Where(static m => m.Enabled).Select(static m => m.ModelId)),
            AccountId = sub.AccountId,
            PriorityText = sub.Priority.ToString(CultureInfo.InvariantCulture),
            WeightText = sub.Weight.ToString(CultureInfo.InvariantCulture)
        };
    }
}
