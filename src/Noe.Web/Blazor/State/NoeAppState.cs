using System.Globalization;
using System.Text.Json;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Projections;
using Noe.Web.Projections.Live;

namespace Noe.Web.Blazor.State;

/// <summary>
/// Scoped (one per Blazor circuit) reactive state container for the Noe web UI. It loads projections and team /
/// workboard / soul data through optional services, subscribes to <see cref="INoeRealtimeBroker"/> when registered
/// (SignalR push of <c>token.delta</c>, <c>message.created</c>, <c>work_item.updated</c>, <c>work_item.heartbeat</c>,
/// <c>bot.soul.captured</c>, <c>needs_you</c>, <c>pow.verified</c>) and raises <see cref="Changed"/> so components call
/// <c>InvokeAsync(StateHasChanged)</c>. Every dependency is optional: isolated renders never fail on missing DI.
/// </summary>
public sealed class NoeAppState : IAsyncDisposable
{
    public const int MaxStreamEntries = 400;
    public const int MaxToasts = 4;

    private readonly IServiceProvider _services;
    private readonly ILogger _logger;
    private readonly TimeProvider _time;
    private readonly Lock _gate = new();
    private readonly CancellationTokenSource _lifetime = new();
    private readonly SemaphoreSlim _initGate = new(1, 1);
    private Task? _realtimeLoop;
    private INoeRealtimeSubscription? _subscription;
    private bool _initialized;
    private bool _disposed;

    private NoeStreamEntry[] _stream = [];
    private NoeToastNotice[] _toasts = [];
    private Dictionary<string, ProjectBotDigest> _digests = new(StringComparer.Ordinal);

    public NoeAppState(IServiceProvider services)
    {
        ArgumentNullException.ThrowIfNull(services);
        _services = services;
        _logger = services.GetService<ILoggerFactory>()?.CreateLogger<NoeAppState>() ?? NullLogger<NoeAppState>.Instance;
        _time = services.GetService<TimeProvider>() ?? TimeProvider.System;
    }

    /// <summary>Raised after any state change. Handlers must marshal to their renderer (<c>InvokeAsync</c>).</summary>
    public event Action<NoeStateChange>? Changed;

    public ViewerContext? Viewer { get; private set; }
    public string Theme { get; private set; } = "oled";
    public bool IsLive { get; private set; }
    public bool IsInitialized => _initialized;
    public string? LoadError { get; private set; }

    public IReadOnlyList<TeamSummaryDto> Teams { get; private set; } = [];
    public TeamModelCatalogSnapshot? Catalog { get; private set; }
    public TeamSummaryDto? CurrentTeam => Teams.FirstOrDefault(static t => t.IsCurrent) ?? Teams.FirstOrDefault();

    public SidebarProjection? Sidebar { get; private set; }
    public IReadOnlyList<ProjectBotSummary> Projects => Sidebar?.Projects ?? [];
    public IReadOnlyList<NeedsYouSummary> NeedsYou => Sidebar?.NeedsYou ?? [];
    public int NeedsYouCount { get; private set; }

    public ProjectBotSummary? FocusedProject { get; private set; }
    public WorkboardSnapshot? Workboard { get; private set; }
    public NoeChecklistView Checklist { get; private set; } = NoeChecklistView.Empty;
    public BotSoulSnapshot? Soul { get; private set; }
    public IReadOnlyList<BotRoutineSummary> Routines { get; private set; } = [];
    public IReadOnlyList<LearnedSkillSummary> Skills { get; private set; } = [];
    public PowSummary? LatestPow { get; private set; }
    public IReadOnlyList<CrewMemberSummary> Crew { get; private set; } = [];
    public IReadOnlyList<string> ChangedFiles { get; private set; } = [];

    public IReadOnlyList<NoeStreamEntry> Stream => Volatile.Read(ref _stream);
    public IReadOnlyList<NoeToastNotice> Toasts => Volatile.Read(ref _toasts);

    public bool IsNavOpen { get; private set; }
    public bool IsPaletteOpen { get; private set; }
    public bool IsNewProjectOpen { get; private set; }
    public NoeSidePaneTab SidePaneTab { get; private set; } = NoeSidePaneTab.Checklist;
    public bool IsSidePaneOpen { get; private set; }
    public NoeEditorDocument? ActiveDocument { get; private set; }

    public ProjectBotDigest? DigestFor(ProjectId projectId)
    {
        lock (_gate)
            return _digests.TryGetValue(projectId.Value, out var digest) ? digest : null;
    }

    public TeamModelOptionDto? ActiveModel =>
        Catalog?.EnabledModels.FirstOrDefault(m => m.IsDefault)
        ?? Catalog?.EnabledModels.FirstOrDefault(m => string.Equals(m.ModelId, Catalog?.DefaultModelId, StringComparison.Ordinal))
        ?? Catalog?.EnabledModels.FirstOrDefault();

    private T? Svc<T>() where T : class => _services.GetService<T>();

    private CancellationToken Linked(CancellationToken ct, out CancellationTokenSource? cts)
    {
        if (!ct.CanBeCanceled)
        {
            cts = null;
            return _lifetime.Token;
        }

        cts = CancellationTokenSource.CreateLinkedTokenSource(ct, _lifetime.Token);
        return cts.Token;
    }

    // ------------------------------------------------------------------ lifecycle

    /// <summary>Loads viewer, teams, sidebar and starts the realtime subscription once per circuit.</summary>
    public async Task EnsureInitializedAsync(CancellationToken ct = default)
    {
        if (_initialized || _disposed)
            return;

        await _initGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            if (_initialized)
                return;

            Viewer = await NoeViewerResolution.ResolveAsync(_services, ct).ConfigureAwait(false);
            if (Viewer is not null)
            {
                Theme = Viewer.Theme is "light" ? "light" : "oled";
                await LoadTeamsAsync(ct).ConfigureAwait(false);
                await LoadShellAsync(ct).ConfigureAwait(false);
                StartRealtime();
            }

            _initialized = true;
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            LoadError = "Couldn't load your workspace. Check the server logs and reload.";
            _logger.LogWarning(ex, "Noe Blazor state initialization failed.");
            _initialized = true;
        }
        finally
        {
            _initGate.Release();
        }

        Notify(NoeStateArea.Shell);
    }

    /// <summary>Lets tests and hosts seed the viewer without DI (no-op once a viewer exists).</summary>
    public void UseViewer(ViewerContext viewer)
    {
        ArgumentNullException.ThrowIfNull(viewer);
        Viewer = viewer;
        Notify(NoeStateArea.Shell);
    }

    private async Task LoadTeamsAsync(CancellationToken ct)
    {
        if (Viewer is null || Svc<INoeTeamSubscriptionService>() is not { } teams)
            return;

        try
        {
            Teams = await teams.ListMyTeamsAsync(Viewer, ct).ConfigureAwait(false);
            Catalog = await teams.GetTeamCatalogAsync(Viewer, ct).ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            _logger.LogWarning(ex, "Loading teams failed.");
        }
    }

    private async Task LoadShellAsync(CancellationToken ct)
    {
        if (Viewer is null || Svc<INoeProjectionReader>() is not { } reader)
            return;

        Sidebar = await reader.GetSidebarAsync(Viewer.WorkspaceId, ct).ConfigureAwait(false);
        NeedsYouCount = Sidebar.NeedsYou.Count(static n => n.State is NeedsYouState.Open or NeedsYouState.Claimed);

        if (Svc<INoeWorkboardService>() is { } workboard)
        {
            var digests = new Dictionary<string, ProjectBotDigest>(StringComparer.Ordinal);
            foreach (var project in Sidebar.Projects.Take(64))
            {
                try
                {
                    if (await workboard.BuildBotDigestAsync(Viewer, project.ProjectId, ct).ConfigureAwait(false) is { } digest)
                        digests[project.ProjectId.Value] = digest;
                }
                catch (Exception ex) when (ex is not OperationCanceledException)
                {
                    _logger.LogDebug(ex, "Digest for {Project} unavailable.", project.Slug);
                }
            }

            lock (_gate)
                _digests = digests;
        }
    }

    // ------------------------------------------------------------------ focus

    /// <summary>Focuses the single eternal Project Bot for <paramref name="slug"/>: workboard, soul, transcript.</summary>
    public async Task<bool> FocusProjectAsync(string? slug, CancellationToken ct = default)
    {
        await EnsureInitializedAsync(ct).ConfigureAwait(false);
        var project = Projects.FirstOrDefault(p => string.Equals(p.Slug, slug, StringComparison.OrdinalIgnoreCase));
        if (project is null || Viewer is null)
        {
            FocusedProject = null;
            Notify(NoeStateArea.Navigation);
            return false;
        }

        bool changed = FocusedProject?.ProjectId != project.ProjectId;
        FocusedProject = project;
        IsNavOpen = false;
        if (changed)
        {
            Volatile.Write(ref _stream, []);
            Workboard = null;
            Checklist = NoeChecklistView.Empty;
            Soul = null;
            Routines = [];
            Skills = [];
            LatestPow = null;
            Crew = [];
            ChangedFiles = [];
        }

        await Task.WhenAll(
            ReloadWorkboardAsync(ct),
            ReloadSoulAsync(ct),
            LoadTranscriptAsync(project, ct)).ConfigureAwait(false);

        if (_subscription is not null)
        {
            try
            {
                await _subscription.UpdateFocusAsync(project.ProjectId, project.BotThreadId, ct).ConfigureAwait(false);
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                _logger.LogDebug(ex, "Realtime focus update failed.");
            }
        }

        Notify(NoeStateArea.Navigation);
        return true;
    }

    public async Task ReloadWorkboardAsync(CancellationToken ct = default)
    {
        if (Viewer is null || FocusedProject is null || Svc<INoeWorkboardService>() is not { } workboard)
            return;

        try
        {
            var snapshot = await workboard.GetWorkboardAsync(Viewer, FocusedProject.ProjectId, ct).ConfigureAwait(false);
            SetWorkboard(snapshot);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            _logger.LogWarning(ex, "Loading the workboard failed.");
        }
    }

    public async Task ReloadSoulAsync(CancellationToken ct = default)
    {
        if (Viewer is null || FocusedProject is null || Svc<INoeBotIntelligenceService>() is not { } intel)
            return;

        try
        {
            var projectId = FocusedProject.ProjectId;
            Soul = await intel.GetSoulAsync(Viewer, projectId, ct).ConfigureAwait(false);
            Routines = await intel.ListRoutinesAsync(Viewer, projectId, ct).ConfigureAwait(false);
            Skills = await intel.ListSkillsAsync(Viewer, projectId, ct).ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            _logger.LogWarning(ex, "Loading the Bot Soul failed.");
        }

        Notify(NoeStateArea.Soul);
    }

    private async Task LoadTranscriptAsync(ProjectBotSummary project, CancellationToken ct)
    {
        if (Svc<INoeProjectionReader>() is not { } reader)
            return;

        try
        {
            var page = await reader.GetChatPageAsync(project.ProjectId, project.BotThreadId, limit: 100, ct: ct).ConfigureAwait(false);
            if (page is null)
                return;

            LatestPow = page.LatestPow;
            Crew = page.Crew;
            ChangedFiles = page.SidePane?.ChangedFiles ?? [];
            var entries = page.Blocks
                .OrderBy(static b => b.Seq)
                .Select(static b => new NoeStreamEntry(
                    b.BlockId, NoeStreamEntryKind.Message, b.CreatedAt, b.AuthorRole, b.AuthorLabel,
                    b.ContentMarkdown, b.IsStreaming, b.IsAside))
                .ToList();

            foreach (var request in NeedsYou.Where(n => n.ThreadId == project.BotThreadId
                && n.State is NeedsYouState.Open or NeedsYouState.Claimed))
            {
                entries.Add(new NoeStreamEntry("ny-" + request.RequestId.Value, NoeStreamEntryKind.NeedsYou, request.CreatedAt, NeedsYou: request));
            }

            Volatile.Write(ref _stream, [.. entries.OrderBy(static e => e.At).TakeLast(MaxStreamEntries)]);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            _logger.LogWarning(ex, "Loading the Project Bot transcript failed.");
        }

        Notify(NoeStateArea.Stream);
    }

    private void SetWorkboard(WorkboardSnapshot? snapshot)
    {
        Workboard = snapshot;
        Checklist = NoeMissionChecklist.Build(snapshot);
        Notify(NoeStateArea.Workboard);
    }

    /// <summary>Directly installs a workboard snapshot (tests, prerender handoff).</summary>
    public void ApplyWorkboard(WorkboardSnapshot? snapshot) => SetWorkboard(snapshot);

    // ------------------------------------------------------------------ chat

    public async Task<NoeSendResult> SendMessageAsync(
        string text,
        IReadOnlyList<NoeComposerAttachment>? attachments = null,
        string? voiceTier = null,
        string mode = "send",
        CancellationToken ct = default)
    {
        var body = ComposeBody(text, attachments);
        if (string.IsNullOrWhiteSpace(body))
            return new NoeSendResult(false, "Type a message or attach a snippet first.");
        if (Viewer is null || FocusedProject is not { } project)
            return new NoeSendResult(false, "Open a Project Bot first.");

        var token = Linked(ct, out var cts);
        using var _ = cts;
        var messageId = "msg-" + Guid.CreateVersion7().ToString("N");
        var audio = attachments?.FirstOrDefault(static a => a.Kind == "audio");
        AppendEntry(new NoeStreamEntry(messageId, NoeStreamEntryKind.Message, _time.GetUtcNow(), "user", Viewer.DisplayName,
            body, IsAside: mode == "aside", VoiceTier: voiceTier, AudioUrl: audio?.PlaybackUrl));

        string? error = null;
        try
        {
            if (Svc<INoeLiveChatDispatcher>() is { IsConfigured: true } dispatcher)
            {
                var result = await dispatcher.DispatchUserMessageAsync(new LiveChatTurnRequest(
                    Viewer.WorkspaceId.Value, project.ProjectId.Value, project.Slug, project.BotThreadId.Value,
                    Viewer.UserId.Value, Viewer.DisplayName, body, messageId, messageId, null, mode), token).ConfigureAwait(false);
                if (!result.Accepted)
                    error = result.Error ?? "The Project Bot didn't accept the message.";
            }
            else if (Svc<ISeededDemoMutator>() is { } demo)
            {
                demo.AppendMessage(project.ProjectId, project.BotThreadId, "user", Viewer.DisplayName, body, mode == "aside");
            }
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            _logger.LogWarning(ex, "Sending a message failed.");
            error = "Sending failed. Your text is still in the composer.";
        }

        if (error is not null)
        {
            RemoveEntry(messageId);
            ShowToast("error", "Message not sent", error);
            return new NoeSendResult(false, error);
        }

        var captures = await CaptureFromMessageAsync(text, messageId, token).ConfigureAwait(false);
        return new NoeSendResult(true, null, captures);
    }

    private static string ComposeBody(string text, IReadOnlyList<NoeComposerAttachment>? attachments)
    {
        if (attachments is not { Count: > 0 })
            return text.Trim();

        var builder = new System.Text.StringBuilder(text.Trim());
        foreach (var attachment in attachments)
        {
            if (attachment.Kind == "audio")
            {
                builder.Append(CultureInfo.InvariantCulture, $"\n\n[voice snippet: {attachment.Name}]({attachment.PlaybackUrl})");
            }
            else if (!string.IsNullOrEmpty(attachment.Text))
            {
                var fence = NoeLanguages.FromPath(attachment.Name) is var lang and not "plaintext" ? lang : string.Empty;
                builder.Append(CultureInfo.InvariantCulture, $"\n\n`{attachment.Name}`\n```{fence}\n{attachment.Text.TrimEnd()}\n```");
            }
        }

        return builder.ToString().Trim();
    }

    private async Task<AutoCaptureResult?> CaptureFromMessageAsync(string text, string afterEntryId, CancellationToken ct)
    {
        if (Viewer is null || FocusedProject is null || string.IsNullOrWhiteSpace(text)
            || Svc<INoeBotIntelligenceService>() is not { } intel)
            return null;

        try
        {
            var captures = await intel.InspectAndCaptureFromMessageAsync(Viewer, FocusedProject.ProjectId, text, ct).ConfigureAwait(false);
            if (captures.HasCaptures)
            {
                foreach (var rule in captures.CapturedRules)
                    AppendEntry(new NoeStreamEntry("cap-" + rule.RuleId, NoeStreamEntryKind.SoulCapture, _time.GetUtcNow(), Rule: rule));
                await ReloadSoulAsync(ct).ConfigureAwait(false);
            }

            return captures;
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            _logger.LogDebug(ex, "Soul auto-capture failed for {Entry}.", afterEntryId);
            return null;
        }
    }

    /// <summary>Stop / steer / compact the Project Bot's current turn.</summary>
    public async Task<bool> ControlAsync(string action, string? text = null, CancellationToken ct = default)
    {
        if (FocusedProject is null || Svc<INoeLiveChatDispatcher>() is not { IsConfigured: true } dispatcher)
        {
            ShowToast("info", "Not connected", "Bot controls need a live runtime on this host.");
            return false;
        }

        try
        {
            var ok = await dispatcher.ControlThreadAsync(FocusedProject.BotThreadId.Value, action, text, ct).ConfigureAwait(false);
            ShowToast(ok ? "success" : "warning", ok ? action switch
            {
                "stop" => "Stopped",
                "compact" => "Compaction started",
                _ => "Steering sent"
            } : "Control rejected", null);
            return ok;
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            _logger.LogWarning(ex, "Control {Action} failed.", action);
            ShowToast("error", "Control failed", null);
            return false;
        }
    }

    public async Task<bool> AnswerNeedsYouAsync(RequestId requestId, string answer, CancellationToken ct = default)
    {
        if (Viewer is null || string.IsNullOrWhiteSpace(answer))
            return false;

        bool ok = false;
        try
        {
            if (Svc<INoeNeedsYouResponder>() is { } responder)
                ok = await responder.AnswerAsync(Viewer, requestId, answer.Trim(), ct).ConfigureAwait(false);
            else if (Svc<ISeededDemoMutator>() is { } demo)
                ok = demo.TryAnswerNeedsYou(requestId, Viewer.UserId, answer.Trim(), out _, out _);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            _logger.LogWarning(ex, "Answering Needs You failed.");
        }

        if (ok)
        {
            RemoveEntry("ny-" + requestId.Value);
            NeedsYouCount = Math.Max(0, NeedsYouCount - 1);
            if (Sidebar is not null)
                Sidebar = Sidebar with { NeedsYou = [.. Sidebar.NeedsYou.Where(n => n.RequestId != requestId)] };
            ShowToast("success", "Answer sent", null);
            Notify(NoeStateArea.NeedsYou);
        }
        else
        {
            ShowToast("error", "Answer not delivered", "Try again or open the thread.");
        }

        return ok;
    }

    // ------------------------------------------------------------------ workboard commands

    public async Task<WorkItemSummary?> AddTodoAsync(string title, CancellationToken ct = default)
    {
        if (Viewer is null || FocusedProject is null || string.IsNullOrWhiteSpace(title)
            || Svc<INoeWorkboardService>() is not { } workboard)
            return null;

        var item = await workboard.CreateWorkItemAsync(Viewer, FocusedProject.ProjectId,
            new CreateWorkItemRequest(title.Trim(), title.Trim(), AutoSpawn: false), ct).ConfigureAwait(false);
        await ReloadWorkboardAsync(ct).ConfigureAwait(false);
        return item;
    }

    public async Task<bool> ApproveWorkItemAsync(string workItemId, CancellationToken ct = default)
    {
        if (Viewer is null || Svc<INoeWorkboardService>() is not { } workboard)
            return false;

        var current = Workboard?.Items.FirstOrDefault(i => i.WorkItemId == workItemId);
        var updated = await workboard.UpdateWorkItemAsync(Viewer, workItemId,
            new UpdateWorkItemRequest(Status: WorkItemStatus.Queued, ExpectedRevision: current?.Revision), ct).ConfigureAwait(false);
        if (updated is not null)
            await workboard.SpawnWorkerForWorkItemAsync(Viewer, workItemId, ct).ConfigureAwait(false);
        await ReloadWorkboardAsync(ct).ConfigureAwait(false);
        return updated is not null;
    }

    public async Task<bool> SetWorkItemDoneAsync(string workItemId, bool done, CancellationToken ct = default)
    {
        if (Viewer is null || Svc<INoeWorkboardService>() is not { } workboard)
            return false;

        var current = Workboard?.Items.FirstOrDefault(i => i.WorkItemId == workItemId);
        var updated = await workboard.UpdateWorkItemAsync(Viewer, workItemId,
            new UpdateWorkItemRequest(Status: done ? WorkItemStatus.Done : WorkItemStatus.Inbox, ExpectedRevision: current?.Revision), ct)
            .ConfigureAwait(false);
        await ReloadWorkboardAsync(ct).ConfigureAwait(false);
        return updated is not null;
    }

    public async Task<ProjectRepoSummary?> AttachRepositoryAsync(AttachProjectRepoRequest request, CancellationToken ct = default)
    {
        if (Viewer is null || FocusedProject is null || Svc<INoeWorkboardService>() is not { } workboard)
            return null;

        var repo = await workboard.AttachRepositoryAsync(Viewer, FocusedProject.ProjectId, request, ct).ConfigureAwait(false);
        await ReloadWorkboardAsync(ct).ConfigureAwait(false);
        ShowToast("success", "Repository attached", repo.Alias);
        return repo;
    }

    public async Task<bool> RemoveRepositoryAsync(string repoId, CancellationToken ct = default)
    {
        if (Viewer is null || FocusedProject is null || Svc<INoeWorkboardService>() is not { } workboard)
            return false;

        var ok = await workboard.RemoveRepositoryAsync(Viewer, FocusedProject.ProjectId, repoId, ct).ConfigureAwait(false);
        await ReloadWorkboardAsync(ct).ConfigureAwait(false);
        return ok;
    }

    public async Task<ProjectBotSummary?> CreateProjectAsync(NoeCreateProjectRequest request, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(request);
        if (Viewer is null)
            return null;
        if (Svc<INoeProjectCreationService>() is not { } creator)
        {
            ShowToast("warning", "Project creation unavailable", "This host hasn't enabled project creation yet.");
            return null;
        }

        var project = await creator.CreateProjectAsync(Viewer, request, ct).ConfigureAwait(false);
        if (project is null)
            return null;

        if (Svc<INoeWorkboardService>() is { } workboard)
        {
            bool primary = true;
            foreach (var repo in request.Repositories.Where(static r => !string.IsNullOrWhiteSpace(r.LocalPath)))
            {
                await workboard.AttachRepositoryAsync(Viewer, project.ProjectId,
                    new AttachProjectRepoRequest(repo.Alias.Trim(), repo.LocalPath.Trim(), null,
                        string.IsNullOrWhiteSpace(repo.Branch) ? "main" : repo.Branch.Trim(), primary), ct).ConfigureAwait(false);
                primary = false;
            }
        }

        IsNewProjectOpen = false;
        await LoadShellAsync(ct).ConfigureAwait(false);
        ShowToast("success", "Project created", project.Name);
        Notify(NoeStateArea.Shell);
        return project;
    }

    // ------------------------------------------------------------------ soul

    public async Task UndoCaptureAsync(string ruleId, CancellationToken ct = default)
    {
        if (Viewer is null || FocusedProject is null || Svc<INoeBotIntelligenceService>() is not { } intel)
            return;

        if (await intel.DeleteRuleAsync(Viewer, FocusedProject.ProjectId, ruleId, ct).ConfigureAwait(false))
        {
            RemoveEntry("cap-" + ruleId);
            ShowToast("info", "Rule removed from Bot Soul", null);
            await ReloadSoulAsync(ct).ConfigureAwait(false);
        }
    }

    // ------------------------------------------------------------------ teams

    public async Task SwitchTeamAsync(WorkspaceId teamId, CancellationToken ct = default)
    {
        if (Viewer is null || Viewer.WorkspaceId == teamId)
            return;

        var team = Teams.FirstOrDefault(t => t.TeamId == teamId);
        Viewer = Viewer with { WorkspaceId = teamId, Role = team?.MyRole ?? Viewer.Role };
        Teams = [.. Teams.Select(t => t with { IsCurrent = t.TeamId == teamId })];
        FocusedProject = null;
        Workboard = null;
        Checklist = NoeChecklistView.Empty;
        Volatile.Write(ref _stream, []);
        await LoadTeamsAsync(ct).ConfigureAwait(false);
        Teams = [.. Teams.Select(t => t with { IsCurrent = t.TeamId == teamId })];
        await LoadShellAsync(ct).ConfigureAwait(false);
        await RestartRealtimeAsync().ConfigureAwait(false);
        ShowToast("success", "Switched team", team?.Name);
        Notify(NoeStateArea.Teams);
    }

    public async Task<TeamSummaryDto?> CreateTeamAsync(string name, CancellationToken ct = default)
    {
        if (Viewer is null || string.IsNullOrWhiteSpace(name) || Svc<INoeTeamSubscriptionService>() is not { } teams)
            return null;

        var team = await teams.CreateTeamAsync(Viewer, new CreateTeamRequest(name.Trim()), ct).ConfigureAwait(false);
        Teams = [.. Teams, team];
        Notify(NoeStateArea.Teams);
        await SwitchTeamAsync(team.TeamId, ct).ConfigureAwait(false);
        return team;
    }

    public async Task RefreshCatalogAsync(CancellationToken ct = default)
    {
        await LoadTeamsAsync(ct).ConfigureAwait(false);
        Notify(NoeStateArea.Teams);
    }

    // ------------------------------------------------------------------ UI chrome

    public void SetTheme(string theme)
    {
        Theme = theme is "light" ? "light" : "oled";
        Notify(NoeStateArea.Theme);
    }

    public void ToggleNav(bool? open = null)
    {
        IsNavOpen = open ?? !IsNavOpen;
        Notify(NoeStateArea.Navigation);
    }

    public void SetPaletteOpen(bool open)
    {
        IsPaletteOpen = open;
        Notify(NoeStateArea.Palette);
    }

    public void SetNewProjectOpen(bool open)
    {
        IsNewProjectOpen = open;
        Notify(NoeStateArea.Shell);
    }

    public void OpenSidePane(NoeSidePaneTab tab)
    {
        SidePaneTab = tab;
        IsSidePaneOpen = true;
        Notify(NoeStateArea.Editor);
    }

    public void CloseSidePane()
    {
        IsSidePaneOpen = false;
        Notify(NoeStateArea.Editor);
    }

    public void OpenInEditor(NoeEditorDocument document)
    {
        ArgumentNullException.ThrowIfNull(document);
        ActiveDocument = document;
        OpenSidePane(document.Language == "markdown" && document.Origin == "soul" ? NoeSidePaneTab.Soul : NoeSidePaneTab.Code);
    }

    public void ShowToast(string kind, string title, string? body)
    {
        var toast = new NoeToastNotice("t-" + Guid.CreateVersion7().ToString("N"), kind, title, body, _time.GetUtcNow());
        lock (_gate)
            _toasts = [.. _toasts.TakeLast(MaxToasts - 1), toast];
        Notify(NoeStateArea.Toast);
    }

    public void DismissToast(string id)
    {
        lock (_gate)
            _toasts = [.. _toasts.Where(t => t.Id != id)];
        Notify(NoeStateArea.Toast);
    }

    // ------------------------------------------------------------------ realtime

    private void StartRealtime()
    {
        if (Viewer is null || Svc<INoeRealtimeBroker>() is not { } broker || _realtimeLoop is not null)
            return;

        var filter = new NoeRealtimeSubscriptionFilter(Viewer.WorkspaceId, Viewer.UserId,
            FocusedProject?.ProjectId, FocusedProject?.BotThreadId);
        _realtimeLoop = Task.Run(() => RunRealtimeAsync(broker, filter, _lifetime.Token));
    }

    private async Task RestartRealtimeAsync()
    {
        if (_subscription is { } sub)
        {
            _subscription = null;
            try
            {
                await sub.DisposeAsync().ConfigureAwait(false);
            }
            catch (Exception ex)
            {
                _logger.LogDebug(ex, "Realtime subscription disposal failed.");
            }
        }

        if (_realtimeLoop is { } loop)
        {
            _realtimeLoop = null;
            try
            {
                await loop.WaitAsync(TimeSpan.FromSeconds(2)).ConfigureAwait(false);
            }
            catch (Exception ex) when (ex is TimeoutException or OperationCanceledException or ObjectDisposedException)
            {
                // The loop observes the disposed subscription and exits.
            }
        }

        StartRealtime();
    }

    private async Task RunRealtimeAsync(INoeRealtimeBroker broker, NoeRealtimeSubscriptionFilter filter, CancellationToken ct)
    {
        try
        {
            var subscription = await broker.SubscribeAsync(filter, ct).ConfigureAwait(false);
            await using (subscription.ConfigureAwait(false))
            {
                _subscription = subscription;
                IsLive = true;
                Notify(NoeStateArea.Connection);
                await foreach (var evt in subscription.ReadAllAsync(ct).ConfigureAwait(false))
                {
                    try
                    {
                        ApplyRealtimeEvent(evt);
                    }
                    catch (Exception ex) when (ex is JsonException or FormatException or InvalidOperationException)
                    {
                        _logger.LogDebug(ex, "Ignoring malformed realtime event {Event}.", evt.EventName);
                    }
                }
            }
        }
        catch (OperationCanceledException)
        {
        }
        catch (ObjectDisposedException)
        {
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "Realtime subscription ended.");
        }
        finally
        {
            IsLive = false;
            if (!_disposed)
                Notify(NoeStateArea.Connection);
        }
    }

    /// <summary>Applies one realtime event. Public so tests and the hub client can drive the state directly.</summary>
    public void ApplyRealtimeEvent(NoeRealtimeEvent evt)
    {
        ArgumentNullException.ThrowIfNull(evt);
        if (Viewer is not null && evt.WorkspaceId != Viewer.WorkspaceId)
            return;

        using var doc = JsonDocument.Parse(string.IsNullOrWhiteSpace(evt.PayloadJson) ? "{}" : evt.PayloadJson);
        var payload = doc.RootElement;
        bool focused = FocusedProject is { } fp
            && (evt.ProjectId is null || evt.ProjectId == fp.ProjectId)
            && (evt.ThreadId is null || evt.ThreadId == fp.BotThreadId);

        switch (evt.EventName)
        {
            case "token.delta" when focused:
                ApplyTokenDelta(payload, evt.CreatedAt);
                break;
            case "message.created" or "message.completed" when focused:
                ApplyMessage(payload, evt.CreatedAt, completed: evt.EventName == "message.completed");
                break;
            case "work_item.updated" or "work_item.heartbeat":
                if (evt.ProjectId is null || evt.ProjectId == FocusedProject?.ProjectId)
                    ApplyWorkItem(payload, evt.CreatedAt, heartbeat: evt.EventName == "work_item.heartbeat");
                break;
            case "bot.soul.captured" when evt.ProjectId is null || evt.ProjectId == FocusedProject?.ProjectId:
                ApplySoulCaptured(payload, evt.CreatedAt);
                break;
            case "needs_you":
                ApplyNeedsYou(payload);
                break;
            case "pow.verified":
                ShowToast("success", "Proof of work verified", Str(payload, "summary", "title", "headSha"));
                break;
        }
    }

    private void ApplyTokenDelta(JsonElement payload, DateTimeOffset at)
    {
        var id = Str(payload, "blockId", "messageId", "id");
        var delta = Str(payload, "delta", "text", "token") ?? string.Empty;
        if (id is null || delta.Length == 0)
            return;

        lock (_gate)
        {
            var index = Array.FindIndex(_stream, e => e.EntryId == id);
            if (index >= 0)
            {
                var copy = (NoeStreamEntry[])_stream.Clone();
                copy[index] = copy[index] with { ContentMarkdown = copy[index].ContentMarkdown + delta, IsStreaming = true };
                _stream = copy;
            }
            else
            {
                _stream = Trim([.. _stream, new NoeStreamEntry(id, NoeStreamEntryKind.Message, at,
                    Str(payload, "authorRole") ?? "bot", Str(payload, "authorLabel") ?? FocusedProject?.Name ?? "Project Bot",
                    delta, IsStreaming: true)]);
            }
        }

        Notify(NoeStateArea.Stream, id);
    }

    private void ApplyMessage(JsonElement payload, DateTimeOffset at, bool completed)
    {
        var id = Str(payload, "blockId", "messageId", "id");
        if (id is null)
            return;

        var content = Str(payload, "contentMarkdown", "markdown", "text");
        var streaming = !completed && payload.TryGetProperty("isStreaming", out var s) && s.ValueKind == JsonValueKind.True;
        lock (_gate)
        {
            var index = Array.FindIndex(_stream, e => e.EntryId == id);
            if (index >= 0)
            {
                var copy = (NoeStreamEntry[])_stream.Clone();
                copy[index] = copy[index] with { ContentMarkdown = content ?? copy[index].ContentMarkdown, IsStreaming = streaming };
                _stream = copy;
            }
            else
            {
                _stream = Trim([.. _stream, new NoeStreamEntry(id, NoeStreamEntryKind.Message, at,
                    Str(payload, "authorRole") ?? "bot", Str(payload, "authorLabel") ?? "Project Bot",
                    content ?? string.Empty, streaming, payload.TryGetProperty("isAside", out var a) && a.ValueKind == JsonValueKind.True)]);
            }
        }

        Notify(NoeStateArea.Stream, id);
    }

    private void ApplyWorkItem(JsonElement payload, DateTimeOffset at, bool heartbeat)
    {
        var id = Str(payload, "workItemId", "id");
        var snapshot = Workboard;
        if (id is null || snapshot is null)
            return;

        var index = -1;
        for (int i = 0; i < snapshot.Items.Count; i++)
        {
            if (snapshot.Items[i].WorkItemId == id)
            {
                index = i;
                break;
            }
        }

        if (index < 0)
        {
            _ = ReloadWorkboardAsync(_lifetime.Token);
            return;
        }

        var item = snapshot.Items[index];
        var line = Str(payload, "liveStatusLine", "line", "status_line");
        var updated = item with
        {
            LiveStatusLine = line ?? item.LiveStatusLine,
            LastHeartbeatAt = heartbeat ? at : item.LastHeartbeatAt,
            UpdatedAt = at
        };

        if (!heartbeat)
        {
            if (TryParseStatus(Str(payload, "status"), out var status))
                updated = updated with { Status = status };
            if (Str(payload, "title") is { } title)
                updated = updated with { Title = title };
            if (payload.TryGetProperty("revision", out var rev) && rev.TryGetInt64(out var revision))
                updated = updated with { Revision = revision };
            if (ThreadId.TryParse(Str(payload, "workerThreadId"), out var worker))
                updated = updated with { WorkerThreadId = worker };

            if (updated.Status is WorkItemStatus.Done or WorkItemStatus.NeedsYou or WorkItemStatus.Failed && updated.Status != item.Status)
            {
                AppendEntry(new NoeStreamEntry("pulse-" + id + "-" + updated.Status, NoeStreamEntryKind.WorkerPulse, at, WorkItem: updated));
            }
        }

        var items = snapshot.Items.ToArray();
        items[index] = updated;
        SetWorkboard(snapshot with { Items = items });
    }

    private void ApplySoulCaptured(JsonElement payload, DateTimeOffset at)
    {
        var rules = new List<BotSoulRule>();
        if (payload.TryGetProperty("rules", out var array) && array.ValueKind == JsonValueKind.Array)
        {
            foreach (var element in array.EnumerateArray())
                if (ParseRule(element, at) is { } rule)
                    rules.Add(rule);
        }
        else if (ParseRule(payload, at) is { } single)
        {
            rules.Add(single);
        }

        foreach (var rule in rules)
        {
            if (Stream.Any(e => e.EntryId == "cap-" + rule.RuleId))
                continue;
            AppendEntry(new NoeStreamEntry("cap-" + rule.RuleId, NoeStreamEntryKind.SoulCapture, at, Rule: rule));
        }

        _ = ReloadSoulAsync(_lifetime.Token);
    }

    private BotSoulRule? ParseRule(JsonElement element, DateTimeOffset at)
    {
        var id = Str(element, "ruleId", "id");
        var text = Str(element, "ruleText", "text");
        if (id is null || text is null || FocusedProject is null)
            return null;

        return new BotSoulRule(id, FocusedProject.ProjectId, Str(element, "triggerPhrase") ?? string.Empty, text,
            BotRuleSource.AutoCaptured, Pinned: false, Enabled: true, at, at);
    }

    private void ApplyNeedsYou(JsonElement payload)
    {
        if (payload.TryGetProperty("count", out var count) && count.TryGetInt32(out var value))
        {
            NeedsYouCount = Math.Max(0, value);
            Notify(NoeStateArea.NeedsYou);
            return;
        }

        _ = RefreshShellAsync();
    }

    private async Task RefreshShellAsync()
    {
        try
        {
            await LoadShellAsync(_lifetime.Token).ConfigureAwait(false);
            Notify(NoeStateArea.NeedsYou);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            _logger.LogDebug(ex, "Shell refresh failed.");
        }
    }

    private static bool TryParseStatus(string? value, out WorkItemStatus status)
    {
        status = default;
        return value is not null && Enum.TryParse(value.Replace("_", string.Empty, StringComparison.Ordinal)
            .Replace("-", string.Empty, StringComparison.Ordinal), ignoreCase: true, out status);
    }

    private static string? Str(JsonElement element, params ReadOnlySpan<string> names)
    {
        if (element.ValueKind != JsonValueKind.Object)
            return null;

        foreach (var name in names)
        {
            if (element.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.String)
                return value.GetString();
        }

        return null;
    }

    private void AppendEntry(NoeStreamEntry entry)
    {
        lock (_gate)
        {
            var index = Array.FindIndex(_stream, e => e.EntryId == entry.EntryId);
            if (index >= 0)
            {
                var copy = (NoeStreamEntry[])_stream.Clone();
                copy[index] = entry;
                _stream = copy;
            }
            else
            {
                _stream = Trim([.. _stream, entry]);
            }
        }

        Notify(NoeStateArea.Stream, entry.EntryId);
    }

    private void RemoveEntry(string entryId)
    {
        lock (_gate)
            _stream = [.. _stream.Where(e => e.EntryId != entryId)];
        Notify(NoeStateArea.Stream, entryId);
    }

    private static NoeStreamEntry[] Trim(NoeStreamEntry[] entries) =>
        entries.Length <= MaxStreamEntries ? entries : entries[^MaxStreamEntries..];

    private void Notify(NoeStateArea area, string? detail = null)
    {
        if (_disposed)
            return;

        try
        {
            Changed?.Invoke(new NoeStateChange(area, detail));
        }
        catch (Exception ex)
        {
            _logger.LogDebug(ex, "A state change handler threw.");
        }
    }

    public async ValueTask DisposeAsync()
    {
        if (_disposed)
            return;

        _disposed = true;
        Changed = null;
        await _lifetime.CancelAsync().ConfigureAwait(false);
        if (_subscription is { } sub)
        {
            try
            {
                await sub.DisposeAsync().ConfigureAwait(false);
            }
            catch (Exception ex)
            {
                _logger.LogDebug(ex, "Realtime subscription disposal failed.");
            }
        }

        if (_realtimeLoop is { } loop)
        {
            try
            {
                await loop.WaitAsync(TimeSpan.FromSeconds(2)).ConfigureAwait(false);
            }
            catch (Exception ex) when (ex is TimeoutException or OperationCanceledException or ObjectDisposedException)
            {
            }
        }

        _lifetime.Dispose();
        _initGate.Dispose();
    }
}
