using System.Globalization;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.Components;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.JSInterop;
using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Blazor.Adapters;
using Noe.Web.Projections;
using Noe.Web.Projections.Live;
using Noe.Web.Realtime;
using Noe.Web.Streaming;

namespace Noe.Web.Blazor.State;

/// <summary>
/// Scoped (one per Blazor circuit) reactive state container for the Noe web UI. It loads projections and team /
/// workboard / soul data through optional services, subscribes to <see cref="INoeRealtimeBroker"/> when registered
/// (SignalR push of <c>token.delta</c>, <c>message.created</c>, <c>block.final</c>, <c>turn.completed</c>,
/// <c>turn.failed</c>, <c>stream.resync</c>, <c>work_item.updated</c>, <c>work_item.heartbeat</c>,
/// <c>bot.soul.captured</c>, <c>needs_you</c>, <c>pow.verified</c>) and raises <see cref="Changed"/> so components call
/// <c>InvokeAsync(StateHasChanged)</c>. Every dependency is optional: isolated renders never fail on missing DI.
/// </summary>
public sealed partial class NoeAppState : IAsyncDisposable
{
    public const int MaxStreamEntries = 400;
    public const int MaxToasts = 4;
    private const int MaxOpenDocuments = 12;

    private readonly IServiceProvider _services;
    private readonly ILogger _logger;
    private readonly TimeProvider _time;
    private readonly Lock _gate = new();
    private readonly CancellationTokenSource _lifetime = new();
    private readonly SemaphoreSlim _initGate = new(1, 1);
    private readonly SemaphoreSlim _focusGate = new(1, 1);
    private CancellationTokenSource? _realtimeCts;
    private long _loadGeneration;
    private long _workboardLoad;
    private long _soulLoad;
    private int _resyncInFlight;
    private int _resyncPending;
    private bool _switchingTeam;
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
    public bool IsLive { get; private set; }
    public bool IsInitialized => _initialized;
    public bool IsDemo => Svc<NoeCircuitContext>()?.IsDemo ?? (Svc<ISeededDemoMutator>() is not null);
    public string? LoadError { get; private set; }

    public IReadOnlyList<TeamSummaryDto> Teams { get; private set; } = [];
    public TeamModelCatalogSnapshot? Catalog { get; private set; }
    public TeamSummaryDto? CurrentTeam => Teams.FirstOrDefault(static t => t.IsCurrent) ?? Teams.FirstOrDefault();

    public SidebarProjection? Sidebar { get; private set; }
    public IReadOnlyList<ProjectBotSummary> Projects => Sidebar?.Projects ?? [];
    public IReadOnlyList<NeedsYouSummary> NeedsYou => Sidebar?.NeedsYou ?? [];
    public int NeedsYouCount { get; private set; }

    public ProjectBotSummary? FocusedProject { get; private set; }
    public string? CurrentWorkspaceId => Viewer?.WorkspaceId.Value;
    public string? ActiveProjectId => FocusedProject?.ProjectId.Value;
    public string ProjectScope => $"{CurrentWorkspaceId}:{ActiveProjectId}";
    public WorkboardSnapshot? Workboard { get; private set; }
    public NoeChecklistView Checklist { get; private set; } = NoeChecklistView.Empty;
    public BotSoulSnapshot? Soul { get; private set; }
    public IReadOnlyList<BotRoutineSummary> Routines { get; private set; } = [];
    public IReadOnlyList<LearnedSkillSummary> Skills { get; private set; } = [];
    public PowSummary? LatestPow { get; private set; }
    public IReadOnlyList<CrewMemberSummary> Crew { get; private set; } = [];
    public IReadOnlyList<string> ChangedFiles { get; private set; } = [];

    public IReadOnlyList<NoeStreamEntry> Stream => Volatile.Read(ref _stream);

    /// <summary>The bot's latest step, for example "Using search". Its tool rows are not part of the conversation.</summary>
    public string? BotActivity { get; private set; }

    public IReadOnlyList<NoeToastNotice> Toasts => Volatile.Read(ref _toasts);

    public bool IsNavOpen { get; private set; }
    public bool IsPaletteOpen { get; private set; }
    public bool IsNewProjectOpen { get; private set; }

    public bool IsNewWorkspaceOpen { get; private set; }
    public NoeSidePaneTab SidePaneTab { get; private set; } = NoeSidePaneTab.Checklist;
    public bool IsSidePaneOpen { get; private set; }
    public NoeEditorDocument? ActiveDocument { get; private set; }

    /// <summary>The code editor's open files, in tab order. Instructions opened from a chat live in the Soul editor instead.</summary>
    public IReadOnlyList<NoeEditorDocument> OpenDocuments { get; private set; } = [];

    public ProjectBotDigest? DigestFor(ProjectId projectId)
    {
        lock (_gate)
            return _digests.TryGetValue(projectId.Value, out var digest) ? digest : null;
    }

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
        if ((_initialized && LoadError is null) || _disposed)
            return;

        await _initGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            if (_initialized && LoadError is null)
                return;

            Viewer = await NoeViewerResolution.ResolveAsync(_services, ct).ConfigureAwait(false);
            if (Viewer is not null)
            {
                RestoreWorkspaceUiState(Viewer);
                await LoadTeamsAsync(ct).ConfigureAwait(false);
                await LoadShellAsync(ct).ConfigureAwait(false);
                await ReloadAgentsAsync(ct).ConfigureAwait(false);
                StartRealtime();
            }

            LoadError = null;
            _initialized = true;
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            // The next navigation or "Try again" repeats the load, so one busy moment does not break the whole session.
            LoadError = "Couldn't load your workspace.";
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
        if (Viewer is not { } viewer) return;
        if (Svc<INoeTeamSubscriptionService>() is not { } teams)
        {
            if (Svc<ISeededDemoMutator>() is not null && Svc<LiveWorkspaceMutator>() is null)
                Catalog = DemoCatalog(viewer.WorkspaceId);
            return;
        }

        try
        {
            var list = await teams.ListMyTeamsAsync(viewer, ct).ConfigureAwait(false);
            var catalog = await teams.GetTeamCatalogAsync(viewer, ct).ConfigureAwait(false);
            lock (_gate)
            {
                if (viewer != Viewer)
                    return;
                Teams = list;
                Catalog = catalog;
            }
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            _logger.LogWarning(ex, "Loading teams failed.");
        }
    }

    private async Task LoadShellAsync(CancellationToken ct)
    {
        if (Viewer is not { } viewer || Svc<INoeProjectionReader>() is not { } reader)
            return;

        var sidebar = await reader.GetSidebarAsync(viewer.WorkspaceId, ct).ConfigureAwait(false);
        var visible = sidebar.NeedsYou.Where(static n => n.Kind is not (NeedsYouKind.Approval or NeedsYouKind.Policy)).ToArray();
        if (visible.Length != sidebar.NeedsYou.Count)
        {
            var counts = visible.Where(static n => n.State is NeedsYouState.Open or NeedsYouState.Claimed)
                .ToLookup(static n => n.ProjectId);
            sidebar = sidebar with
            {
                NeedsYou = visible,
                Projects = sidebar.Projects.Select(p => p with { OpenNeedsYouCount = counts[p.ProjectId].Count() }).ToArray()
            };
        }
        lock (_gate)
        {
            if (viewer != Viewer)
                return;
            Sidebar = sidebar;
            NeedsYouCount = sidebar.NeedsYou.Count(static n => n.State is NeedsYouState.Open or NeedsYouState.Claimed);
        }

        if (Svc<INoeWorkboardService>() is { } workboard)
        {
            var projects = sidebar.Projects.Take(64);
            if (workboard is WorkboardOrchestrationService live)
            {
                try
                {
                    var batch = live.SidebarDigests(viewer, projects.Select(p => p.ProjectId), ct);
                    lock (_gate)
                    {
                        if (Viewer == viewer) _digests = batch;
                    }
                    return;
                }
                catch (Exception ex) when (ex is not OperationCanceledException)
                {
                    _logger.LogWarning(ex, "Loading sidebar digests individually after the batch failed.");
                }
            }

            var digests = new Dictionary<string, ProjectBotDigest>(StringComparer.Ordinal);
            foreach (var project in projects)
            {
                try
                {
                    if (await workboard.BuildBotDigestAsync(viewer, project.ProjectId, ct).ConfigureAwait(false) is { } digest)
                        digests[project.ProjectId.Value] = digest;
                }
                catch (Exception ex) when (ex is not OperationCanceledException)
                {
                    _logger.LogDebug(ex, "Digest for {Project} unavailable.", project.Slug);
                }
            }

            lock (_gate)
            {
                if (Viewer == viewer)
                    _digests = digests;
            }
        }
    }

    // ------------------------------------------------------------------ focus

    /// <summary>Focuses the single eternal Project Bot for <paramref name="slug"/>: workboard, soul, transcript.</summary>
    public async Task<bool> FocusProjectAsync(string? slug, CancellationToken ct = default)
    {
        long generation;
        lock (_gate)
            generation = ++_loadGeneration;
        await EnsureInitializedAsync(ct).ConfigureAwait(false);
        var project = Projects.FirstOrDefault(p => string.Equals(p.Slug, slug, StringComparison.OrdinalIgnoreCase));
        if (FocusedProject is { } previous && previous.ProjectId != project?.ProjectId)
            await WriteUiStateAsync().ConfigureAwait(false);

        bool switched;
        ViewerContext? viewer;
        lock (_gate)
        {
            if (generation != _loadGeneration || _disposed)
                return false;
            if (Viewer is null)
                project = null;
            switched = FocusedProject?.ProjectId != project?.ProjectId;
            if (switched)
                ResetProject();
            FocusedProject = project;
            IsNavOpen = false;
            viewer = Viewer;
        }

        if (viewer is not null && project is not null)
            LoadBotModel(viewer, project, generation);

        // Paint the cached draft, pane and transcript before the authoritative loads below complete.
        if (switched && project is not null && viewer is not null
            && RestoreProjectUiState(viewer, project, generation))
        {
            Notify(NoeStateArea.Stream);
        }

        Notify(NoeStateArea.Navigation);
        await UpdateRealtimeFocusAsync(ct).ConfigureAwait(false);
        if (project is null || generation != Volatile.Read(ref _loadGeneration))
            return false;

        await Task.WhenAll(
            ReloadWorkboardAsync(ct),
            ReloadSoulAsync(ct),
            LoadTranscriptAsync(project, generation, ct)).ConfigureAwait(false);

        if (generation != Volatile.Read(ref _loadGeneration))
            return false;
        Notify(NoeStateArea.Navigation);
        return true;
    }

    private void ResetProject()
    {
        FocusedProject = null;
        BotModel = null;
        ActiveDocument = null;
        OpenDocuments = [];
        IsSidePaneOpen = false;
        SidePaneTab = NoeSidePaneTab.Checklist;
        Volatile.Write(ref _stream, []);
        Workboard = null;
        Checklist = NoeChecklistView.Empty;
        Soul = null;
        Routines = [];
        Skills = [];
        LatestPow = null;
        Crew = [];
        ChangedFiles = [];
        ResetUiTracking();
    }

    public async Task ReloadWorkboardAsync(CancellationToken ct = default)
    {
        var generation = Volatile.Read(ref _loadGeneration);
        if (Viewer is not { } viewer || FocusedProject is not { } project || Svc<INoeWorkboardService>() is not { } workboard)
            return;

        var load = Interlocked.Increment(ref _workboardLoad);
        try
        {
            var snapshot = await workboard.GetWorkboardAsync(viewer, project.ProjectId, ct).ConfigureAwait(false);
            lock (_gate)
            {
                if (generation != _loadGeneration || load != _workboardLoad || project != FocusedProject || _disposed)
                    return;
                Workboard = snapshot;
                Checklist = NoeMissionChecklist.Build(snapshot);
            }
            Notify(NoeStateArea.Workboard);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            _logger.LogWarning(ex, "Loading the workboard failed.");
        }
    }

    public async Task ReloadSoulAsync(CancellationToken ct = default)
    {
        var generation = Volatile.Read(ref _loadGeneration);
        if (Viewer is not { } viewer || FocusedProject is not { } project || Svc<INoeBotIntelligenceService>() is not { } intel)
            return;

        var load = Interlocked.Increment(ref _soulLoad);
        try
        {
            var soul = await intel.GetSoulAsync(viewer, project.ProjectId, ct).ConfigureAwait(false);
            var routines = await intel.ListRoutinesAsync(viewer, project.ProjectId, ct).ConfigureAwait(false);
            var skills = await intel.ListSkillsAsync(viewer, project.ProjectId, ct).ConfigureAwait(false);
            lock (_gate)
            {
                if (generation != _loadGeneration || load != _soulLoad || project != FocusedProject || _disposed)
                    return;
                Soul = soul;
                Routines = routines;
                Skills = skills;
            }
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            _logger.LogWarning(ex, "Loading the Bot Soul failed.");
        }

        Notify(NoeStateArea.Soul);
    }

    private async Task LoadTranscriptAsync(ProjectBotSummary project, long generation, CancellationToken ct)
    {
        if (Svc<INoeProjectionReader>() is not { } reader)
            return;

        try
        {
            var before = Volatile.Read(ref _stream);
            var beforeLoad = before.ToHashSet(ReferenceEqualityComparer.Instance);
            var beforeText = before.Where(static e => e.IsStreaming)
                .ToDictionary(static e => e.EntryId, static e => e.ContentMarkdown, StringComparer.Ordinal);
            var page = await reader.GetChatPageAsync(project.ProjectId, project.BotThreadId, limit: 100, ct: ct).ConfigureAwait(false);
            if (page is null)
                return;

            var entries = page.Blocks
                .OrderBy(static b => b.Seq)
                .Select(static b => new NoeStreamEntry(
                    b.BlockId, NoeStreamEntryKind.Message, b.CreatedAt, b.AuthorRole, b.AuthorLabel,
                    b.ContentMarkdown, b.IsStreaming, b.IsAside, VoiceTier: b.VoiceTier, AudioUrl: b.AudioUrl))
                .ToList();

            foreach (var request in NeedsYou.Where(n => n.ThreadId == project.BotThreadId
                && n.State is NeedsYouState.Open or NeedsYouState.Claimed))
            {
                entries.Add(new NoeStreamEntry("ny-" + request.RequestId.Value, NoeStreamEntryKind.NeedsYou, request.CreatedAt, NeedsYou: request));
            }

            lock (_gate)
            {
                if (generation != _loadGeneration || _disposed)
                    return;
                LatestPow = page.LatestPow;
                Crew = page.Crew;
                ChangedFiles = page.SidePane?.ChangedFiles ?? [];
                // Keep deltas and locally sent blocks received while the snapshot was loading.
                var entryById = entries.ToDictionary(static e => e.EntryId, StringComparer.Ordinal);
                var changed = _stream.Where(e => !beforeLoad.Contains(e)
                    || (e.AudioUrl is not null && (!entryById.TryGetValue(e.EntryId, out var loaded) || loaded.AudioUrl is null)))
                    .Select(e => e.IsStreaming && entryById.TryGetValue(e.EntryId, out var loaded)
                        ? e with { ContentMarkdown = MergeStreamed(loaded.ContentMarkdown, beforeText.GetValueOrDefault(e.EntryId), e.ContentMarkdown) }
                        : e);
                Volatile.Write(ref _stream, [.. changed.Concat(entries).DistinctBy(static e => e.EntryId)
                    .OrderBy(static e => e.At).TakeLast(MaxStreamEntries)]);
                IsTranscriptFromCache = false;
            }

            TouchTranscriptCache();
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            _logger.LogWarning(ex, "Loading the Project Bot transcript failed.");
        }

        Notify(NoeStateArea.Stream);
    }

    /// <summary>
    /// Joins a stored partial reply with the deltas that arrived while it loaded. The recorder stores a delta before it
    /// publishes it, so the two usually overlap: keeping either side alone loses text, and concatenating repeats it.
    /// </summary>
    internal static string MergeStreamed(string? stored, string? before, string? current)
    {
        stored ??= string.Empty;
        current ??= string.Empty;
        if (current.StartsWith(stored, StringComparison.Ordinal))
            return current;

        var arrived = before is not null && current.StartsWith(before, StringComparison.Ordinal) ? current[before.Length..] : current;
        for (var overlap = Math.Min(stored.Length, arrived.Length); overlap > 0; overlap--)
        {
            if (stored.AsSpan().EndsWith(arrived.AsSpan(0, overlap), StringComparison.Ordinal))
                return string.Concat(stored, arrived.AsSpan(overlap));
        }

        return stored + arrived;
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

    internal bool BotHasActiveRun => Viewer is { } viewer && FocusedProject is { } project &&
        Svc<INoeLiveChatDispatcher>()?.HasActiveRun(viewer.WorkspaceId, project.BotThreadId) == true;

    public async Task<NoeSendResult> SendMessageAsync(
        string text,
        IReadOnlyList<NoeComposerAttachment>? attachments = null,
        string? voiceTier = null,
        string mode = "send",
        CancellationToken ct = default,
        NoeTurnSelection? turn = null,
        string? queuedBlockId = null)
    {
        var body = ComposeBody(text, attachments);
        var audio = attachments?.Where(static a => a.Kind == "audio").ToArray() ?? [];
        var audioUrl = audio.FirstOrDefault()?.PlaybackUrl;
        var images = attachments?.Where(static a => a.Kind == "image").ToArray() ?? [];
        if (queuedBlockId is null && string.IsNullOrWhiteSpace(body) && audio.Length == 0 && images.Length == 0)
            return new NoeSendResult(false, "Type a message or attach a file first.");
        if (Viewer is not { } viewer || FocusedProject is not { } project)
            return new NoeSendResult(false, "Open a Project Bot first.");

        var token = Linked(ct, out var cts);
        using var lifetime = cts;
        var messageId = "msg-" + Guid.CreateVersion7().ToString("N");
        var at = _time.GetUtcNow();
        bool isQueue = mode is "queue" or "queued";
        bool isAside = mode == "aside";
        AutoCaptureResult? captures = null;
        try
        {
            var dispatcher = Svc<INoeLiveChatDispatcher>();
            if (dispatcher is not null && await LiveDispatch.ReadyAsync(dispatcher, viewer.WorkspaceId, token).ConfigureAwait(false))
            {
                if (viewer.Role == WorkspaceRole.Viewer)
                    return SendFailed("You need collaborator access to send messages.");

                if (Svc<LiveWorkspaceMutator>() is { } live && Svc<LiveDispatch>() is { } dispatch)
                {
                    // Validate the composer's model/effort/mode before anything is persisted, so a rejected
                    // choice leaves the text in the composer and no pending turn behind.
                    if (turn is null && queuedBlockId is null && !isAside && BotModel is { } saved)
                        turn = new(saved.Provider, saved.Model, saved.Effort);
                    var (options, invalid) = await ValidateTurnAsync(viewer, turn, token).ConfigureAwait(false);
                    if (invalid is not null)
                        return SendFailed(invalid);
                    // The same durable path as /cmd/threads/{threadId}/messages. SubmitAsync reads the
                    // current primary repo_path and resolves workspace-owned snippets for admission.
                    var voiceSnippetIds = audio.Length == 0 ? null : audio.Select(static a => a.Id).ToArray();
                    var files = await ResolveComposerImagesAsync(viewer.WorkspaceId, viewer.UserId, project.BotThreadId, images, token).ConfigureAwait(false);
                    if (files is null)
                        return SendFailed("An image could not be verified. Remove it and paste it again.");
                    var posted = live.Post(viewer, project.BotThreadId.Value, messageId, messageId, mode, body,
                        isAside, queuedBlockId, files, true, options with { VoiceSnippetIds = voiceSnippetIds, VoiceTier = voiceTier });
                    body = posted.Text;
                    if (queuedBlockId is not null)
                    {
                        isAside = posted.Aside;
                        (audioUrl, voiceTier) = live.PostedAudio(viewer, project.BotThreadId, posted.BlockId);
                    }
                    var command = messageId;
                    messageId = posted.BlockId;
                    at = posted.At;
                    bool isBotTurn = posted.Fresh && !isQueue && mode != "steer" && !posted.Aside && posted.Thread.Holder is null && posted.Thread.Kind == ThreadKind.Bot;
                    if (isBotTurn)
                    {
                        captures = await InspectBotSoulAsync(viewer, project, queuedBlockId is null ? text : posted.Prompt, messageId, live, token).ConfigureAwait(false);
                        await TriageMissionIfDetectedAsync(viewer, project, posted.Prompt, posted.AutoTriage, messageId, token).ConfigureAwait(false);
                    }
                    if (!isQueue && Svc<NoeStreamPublisher>() is { } publisher)
                    {
                        try
                        {
                            await LiveTranscriptRecorder.PublishMessageAsync(publisher, posted.Thread,
                                new(project.BotThreadId.Value, messageId, posted.Seq, "user", viewer.DisplayName, posted.Text,
                                    at, project.Slug, IsAside: posted.Aside, ClientCommandId: command),
                                token, posted.Aside ? viewer.UserId : null).ConfigureAwait(false);
                        }
                        catch (Exception ex) when (ex is not OperationCanceledException)
                        {
                            // A notification failure must not prevent delivery of the committed turn.
                            _logger.LogWarning(ex, "Could not publish chat block {BlockId}.", messageId);
                        }
                    }
                    if (!isQueue && !posted.Aside && posted.Thread.Holder is null)
                        await dispatch.SubmitAsync(project.BotThreadId.Value, messageId, token).ConfigureAwait(false);
                }
                else
                {
                    if (isQueue || queuedBlockId is not null)
                        return SendFailed("Queued drafts require the live message store.");
                    if (images.Length > 0)
                        return SendFailed("This host cannot deliver image attachments. Your draft is still in the composer.");
                    if (audio.Length > 0)
                        return SendFailed("This host cannot deliver voice snippets.");
                    if (!isQueue && !isAside)
                    {
                        captures = await InspectBotSoulAsync(viewer, project, text, messageId, live: null, token).ConfigureAwait(false);
                        await TriageMissionIfDetectedAsync(viewer, project, body, autoTriage: null, messageId, token).ConfigureAwait(false);
                    }
                    var repoPath = Workboard?.Repositories.FirstOrDefault(static r => r.IsPrimary)?.LocalPath;
                    var result = await dispatcher.DispatchUserMessageAsync(new LiveChatTurnRequest(
                        viewer.WorkspaceId.Value, project.ProjectId.Value, project.Slug, project.BotThreadId.Value,
                        viewer.UserId.Value, viewer.DisplayName, body, messageId, messageId, repoPath, mode), token).ConfigureAwait(false);
                    if (!result.Accepted)
                        return SendFailed(result.Error ?? "The Project Bot didn't accept the message.");
                }
            }
            else if (!isQueue && queuedBlockId is null && Svc<ISeededDemoMutator>() is { } demo)
            {
                if (images.Length > 0)
                    return SendFailed("Image attachments require a live chat provider. Your draft is still in the composer.");
                if (audio.Length > 0)
                    return SendFailed("Voice snippets require a live chat provider.");
                var block = demo.AppendMessage(project.ProjectId, project.BotThreadId, "user", viewer.DisplayName, body, isAside);
                messageId = block.BlockId;
                at = block.CreatedAt;
                if (!isQueue && !isAside)
                {
                    captures = await InspectBotSoulAsync(viewer, project, text, messageId, live: null, token).ConfigureAwait(false);
                    await TriageMissionIfDetectedAsync(viewer, project, body, autoTriage: null, messageId, token).ConfigureAwait(false);
                }
            }
            else
            {
                return SendFailed("No model is ready for this workspace. Check Settings → Models.");
            }
        }
        catch (LiveCommandException ex) when (queuedBlockId is not null && ex.Message == "not_queued")
        {
            return SendFailed("This draft is no longer queued.");
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            _logger.LogWarning(ex, "Sending a message failed.");
            return SendFailed(queuedBlockId is null
                ? "Sending failed. Your text is still in the composer."
                : "Could not send the queued draft.");
        }

        if (Viewer != viewer || FocusedProject != project)
            return new NoeSendResult(true, null, captures);
        if (isQueue || queuedBlockId is not null)
            Notify(NoeStateArea.QueuedDrafts);
        if (isQueue)
            return new NoeSendResult(true);
        AppendEntry(new NoeStreamEntry(messageId, NoeStreamEntryKind.Message, at, "user", viewer.DisplayName,
            body, IsAside: isAside, VoiceTier: voiceTier, AudioUrl: audioUrl));
        TouchTranscriptCache();
        if (captures is { HasCaptures: true })
            await ApplyCapturedRulesAsync(captures, token).ConfigureAwait(false);
        return new NoeSendResult(true, null, captures);
    }

    /// <summary>Maps a composer selection onto <see cref="LiveTurnOptions"/>. Effort and mode are allowlisted; a pinned
    /// model must be enabled in the viewer's workspace catalog (fresh from the team service, else the cached one).
    /// The dispatcher re-checks the model at admission time.</summary>
    private async Task<(LiveTurnOptions Options, string? Error)> ValidateTurnAsync(
        ViewerContext viewer, NoeTurnSelection? turn, CancellationToken ct)
    {
        if (turn is null)
            return (new LiveTurnOptions(), null);

        string? effort, interaction;
        try
        {
            effort = LiveTurnOptions.Effort(turn.ReasoningEffort);
            interaction = LiveTurnOptions.Mode(turn.InteractionMode);
        }
        catch (LiveCommandException)
        {
            return (new LiveTurnOptions(), "That reasoning effort or mode isn't supported.");
        }

        string? provider = string.IsNullOrWhiteSpace(turn.ProviderKey) ? null : turn.ProviderKey.Trim().ToLowerInvariant();
        string? model = string.IsNullOrWhiteSpace(turn.ModelId) ? null : turn.ModelId.Trim();
        if (provider is not null || model is not null)
        {
            var catalog = Catalog;
            if (Svc<INoeTeamSubscriptionService>() is { } teams)
            {
                try
                {
                    catalog = await teams.GetTeamCatalogAsync(viewer, ct).ConfigureAwait(false);
                }
                catch (Exception ex) when (ex is not OperationCanceledException)
                {
                    _logger.LogDebug(ex, "Team catalog unavailable; using the cached catalog for model validation.");
                }
            }

            // No catalog at all (projection-only host): nothing to check here; LiveDispatch re-checks when one exists.
            if (catalog is not null && (catalog.TeamId != viewer.WorkspaceId || !LiveTurnOptions.IsEnabled(catalog, provider, model)))
                return (new LiveTurnOptions(), $"“{model ?? provider}” isn't enabled for this team. Pick another model.");
        }

        return (new LiveTurnOptions(provider, model, ReasoningEffort: effort, InteractionMode: interaction), null);
    }

    private NoeSendResult SendFailed(string error)
    {
        ShowToast("error", "Message not sent", error);
        return new NoeSendResult(false, error);
    }

    private static string ComposeBody(string text, IReadOnlyList<NoeComposerAttachment>? attachments)
    {
        if (attachments is not { Count: > 0 })
            return text.Trim();

        var builder = new System.Text.StringBuilder(text.Trim());
        foreach (var attachment in attachments)
        {
            if (attachment.Kind != "audio" && !string.IsNullOrEmpty(attachment.Text))
            {
                var fence = NoeLanguages.FromPath(attachment.Name) is var lang and not "plaintext" ? lang : string.Empty;
                builder.Append(CultureInfo.InvariantCulture, $"\n\n`{attachment.Name}`\n```{fence}\n{attachment.Text.TrimEnd()}\n```");
            }
        }

        return builder.ToString().Trim();
    }

    [GeneratedRegex(@"^(?:[-*+•]|\d+[.)])\s+")]
    private static partial Regex StepMarker();

    [GeneratedRegex(@"^(?:please\s+)?(?:add|build|change|check|create|debug|delete|deploy|document|drop|fix|implement|investigate|merge|migrate|push|refactor|release|remove|research|review|rotate|run|test|update|verify|write|corrija|crie|adicione|implemente|revise|teste|atualize)\b",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex TaskVerb();

    // Mirrors LiveCommands.MissionPrompt: keeps conversation, standing instructions and checked items out of worker assignments.
    internal static string? DetectMissionPrompt(string prompt, bool? autoTriage = null)
    {
        if (autoTriage == false || string.IsNullOrWhiteSpace(prompt))
            return null;
        if (autoTriage == true)
            return prompt;

        List<string> steps = [];
        string? heading = null;
        bool fenced = false;
        foreach (var line in prompt.Split(['\r', '\n', ';'], StringSplitOptions.TrimEntries | StringSplitOptions.RemoveEmptyEntries))
        {
            if (line.StartsWith("~~~", StringComparison.Ordinal) || line.StartsWith("```", StringComparison.Ordinal))
            {
                fenced = !fenced;
                continue;
            }
            if (fenced || line.StartsWith('>') || line.EndsWith('?'))
                continue;
            var marker = StepMarker().Match(line);
            string task = line[marker.Length..].Trim();
            if (task.StartsWith("[x]", StringComparison.OrdinalIgnoreCase))
                continue;
            bool checkbox = task.StartsWith("[ ]", StringComparison.Ordinal);
            if (checkbox)
                task = task[3..].Trim();
            if (task.Length == 0 || !RuleIntentDetector.Scan(task).IsEmpty)
                continue;
            if (steps.Count == 0 && line.EndsWith(':'))
            {
                heading = line;
                continue;
            }
            if (marker.Success || checkbox || TaskVerb().IsMatch(task))
                steps.Add(task);
        }

        if (steps.Count == 0)
            return null;
        if (heading is not null)
            steps.Insert(0, heading);
        return string.Join('\n', steps);
    }

    private async Task<AutoCaptureResult?> InspectBotSoulAsync(
        ViewerContext viewer,
        ProjectBotSummary project,
        string text,
        string entryId,
        LiveWorkspaceMutator? live,
        CancellationToken ct)
    {
        if (string.IsNullOrWhiteSpace(text) || Svc<INoeBotIntelligenceService>() is not { } intel)
            return null;

        try
        {
            var captures = await intel.InspectAndCaptureFromMessageAsync(viewer, project.ProjectId, text, ct).ConfigureAwait(false);
            if (captures.HasCaptures && live is not null)
            {
                var json = JsonSerializer.Serialize(new
                {
                    projectId = project.ProjectId.Value,
                    threadId = project.BotThreadId.Value,
                    blockId = entryId,
                    capturedRules = captures.CapturedRules.Select(static r => new { ruleId = r.RuleId, ruleText = r.RuleText, triggerPhrase = r.TriggerPhrase }),
                    createdRoutines = captures.CreatedRoutines.Select(static r => new { routineId = r.RoutineId, name = r.Name }),
                    createdSkills = captures.CreatedSkills.Select(static s => new { skillId = s.SkillId, name = s.Name, slug = s.Slug })
                });
                live.SaveCaptures(entryId, json);
            }

            return captures;
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            _logger.LogDebug(ex, "Soul auto-capture failed for {Entry}.", entryId);
            return null;
        }
    }

    private async Task ApplyCapturedRulesAsync(AutoCaptureResult captures, CancellationToken ct)
    {
        if (!captures.HasCaptures)
            return;

        var generation = Volatile.Read(ref _loadGeneration);
        if (generation != Volatile.Read(ref _loadGeneration))
            return;

        foreach (var rule in captures.CapturedRules)
        {
            var entryId = "cap-" + rule.RuleId;
            if (Stream.Any(e => e.EntryId == entryId))
                continue;
            AppendEntry(new NoeStreamEntry(entryId, NoeStreamEntryKind.SoulCapture, _time.GetUtcNow(), Rule: rule));
        }

        await ReloadSoulAsync(ct).ConfigureAwait(false);
    }

    private async Task TriageMissionIfDetectedAsync(
        ViewerContext viewer,
        ProjectBotSummary project,
        string prompt,
        bool? autoTriage,
        string entryId,
        CancellationToken ct)
    {
        if (Svc<INoeWorkboardService>() is not { } workboard)
            return;
        if (DetectMissionPrompt(prompt, autoTriage) is not { } missionPrompt)
            return;

        try
        {
            if (workboard is WorkboardOrchestrationService orchestration && Svc<LiveWorkspaceMutator>() is not null)
                await orchestration.EnsureChatMissionAsync(viewer, project.ProjectId, project.BotThreadId,
                    entryId, missionPrompt, ct, autoSpawn: true).ConfigureAwait(false);
            else
                await workboard.TriageBrainDumpAsync(viewer, project.ProjectId, missionPrompt, ct).ConfigureAwait(false);
            await ReloadWorkboardAsync(ct).ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            _logger.LogWarning(ex, "Automatic mission triage failed for {Entry}.", entryId);
        }
    }

    /// <summary>Stop / steer / compact the Project Bot's current turn.</summary>
    public async Task<bool> ControlAsync(string action, string? text = null, CancellationToken ct = default)
    {
        var project = FocusedProject;
        var viewer = Viewer;
        if (viewer is null || viewer.Role == WorkspaceRole.Viewer || project is null ||
            !Projects.Any(p => p.ProjectId == project.ProjectId && p.BotThreadId == project.BotThreadId))
            return false;

        if (Svc<NoeCircuitContext>() is { } circuit)
        {
            var current = await circuit.RefreshAndValidateAsync(ct).ConfigureAwait(false);
            if (current is null || current.WorkspaceId != viewer.WorkspaceId || current.UserId != viewer.UserId ||
                current.Role == WorkspaceRole.Viewer || Viewer != viewer || project != FocusedProject)
                return false;
        }

        if (Svc<INoeLiveChatDispatcher>() is not { IsConfigured: true } dispatcher)
        {
            ShowToast("info", "Not connected", "Bot controls need a live runtime on this host.");
            return false;
        }

        try
        {
            if (action == "stop")
                action = "interrupt";
            var ok = await dispatcher.ControlThreadAsync(new(viewer.WorkspaceId, viewer.UserId), project.BotThreadId.Value, action, text, ct).ConfigureAwait(false);
            ShowToast(ok ? "success" : "warning", ok ? action switch
            {
                "interrupt" => "Stopped",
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

    public async Task<bool> ApproveWorkItemAsync(string workItemId, CancellationToken ct = default)
    {
        if (Viewer is not { } viewer || Svc<INoeWorkboardService>() is not { } workboard)
            return false;

        var requestId = new RequestId("req-" + workItemId);
        if (Svc<INoeNeedsYouResponder>() is { } responder)
        {
            bool approved;
            try
            {
                approved = await responder.AnswerAsync(viewer, requestId, "approve", ct).ConfigureAwait(false);
            }
            catch (LiveCommandException ex)
            {
                await RefreshWorkboardAfterMutationAsync(viewer, workboard, ct).ConfigureAwait(false);
                ShowToast("error", "Approval failed", FormatWorkItemError(ex.Message));
                return false;
            }
            catch (InvalidOperationException ex)
            {
                await RefreshWorkboardAfterMutationAsync(viewer, workboard, ct).ConfigureAwait(false);
                ShowToast("error", "Approval failed", ex.Message);
                return false;
            }

            if (approved)
            {
                MarkNeedsYouResolvedLocally(requestId);
                await RefreshWorkboardAfterMutationAsync(viewer, workboard, ct).ConfigureAwait(false);
                var after = Workboard?.Items.FirstOrDefault(i => i.WorkItemId == workItemId);
                if (after is not null && after.Status != WorkItemStatus.NeedsYou)
                    return true;
            }
        }
        else if (Svc<LiveWorkspaceMutator>() is { } mutator && Svc<SqliteLiveWorkspaceStore>() is { } store)
        {
            try
            {
                if (FindOpenNeedsYouRequest(store, viewer.WorkspaceId, requestId) is { } pending)
                {
                    mutator.UpdateRequest(viewer, pending, "approve", "Approved.");
                    MarkNeedsYouResolvedLocally(requestId);
                }
            }
            catch (LiveCommandException ex)
            {
                await RefreshWorkboardAfterMutationAsync(viewer, workboard, ct).ConfigureAwait(false);
                ShowToast("error", "Approval failed", FormatWorkItemError(ex.Message));
                return false;
            }
            catch (InvalidOperationException ex)
            {
                await RefreshWorkboardAfterMutationAsync(viewer, workboard, ct).ConfigureAwait(false);
                ShowToast("error", "Approval failed", ex.Message);
                return false;
            }
        }

        return await UpdateWorkItemStatusAsync(workItemId, WorkItemStatus.Queued, ct).ConfigureAwait(false);
    }

    /// <summary>Hand a planned step to a worker, or retry a failed one with a fresh worker.</summary>
    public async Task<bool> StartWorkItemAsync(string workItemId, CancellationToken ct = default)
    {
        if (Viewer is not { } viewer || Svc<INoeWorkboardService>() is not { } workboard)
            return false;

        var started = false;
        string? error = null;
        try
        {
            started = await workboard.SpawnWorkerForWorkItemAsync(viewer, workItemId, ct).ConfigureAwait(false)
                is { Status: WorkItemStatus.Running };
        }
        catch (LiveCommandException ex) { error = FormatWorkItemError(ex.Message); }
        catch (InvalidOperationException ex) { error = ex.Message; }

        await RefreshWorkboardAfterMutationAsync(viewer, workboard, ct).ConfigureAwait(false);
        if (error is not null)
            ShowToast("error", "Could not start worker", error);
        return started;
    }

    public Task<bool> SetWorkItemDoneAsync(string workItemId, bool done, CancellationToken ct = default) =>
        UpdateWorkItemStatusAsync(workItemId, done ? WorkItemStatus.Done : WorkItemStatus.Inbox, ct);

    private async Task<bool> UpdateWorkItemStatusAsync(string workItemId, WorkItemStatus status, CancellationToken ct)
    {
        if (Viewer is not { } viewer || Svc<INoeWorkboardService>() is not { } workboard)
            return false;

        var current = Workboard?.Items.FirstOrDefault(i => i.WorkItemId == workItemId);
        WorkItemSummary? updated;
        try
        {
            updated = await workboard.UpdateWorkItemAsync(viewer, workItemId,
                new UpdateWorkItemRequest(Status: status, ExpectedRevision: current?.Revision), ct).ConfigureAwait(false);
        }
        catch (InvalidOperationException ex) when (ex.Message.Contains("revision", StringComparison.OrdinalIgnoreCase))
        {
            await RefreshWorkboardAfterMutationAsync(viewer, workboard, ct).ConfigureAwait(false);
            ShowToast("info", "Checklist updated in background — refreshed.", null);
            return false;
        }
        catch (LiveCommandException ex)
        {
            await RefreshWorkboardAfterMutationAsync(viewer, workboard, ct).ConfigureAwait(false);
            ShowToast("error", "Checklist update failed", FormatWorkItemError(ex.Message));
            return false;
        }
        catch (InvalidOperationException ex)
        {
            await RefreshWorkboardAfterMutationAsync(viewer, workboard, ct).ConfigureAwait(false);
            ShowToast("error", "Checklist update failed", ex.Message);
            return false;
        }

        if (updated is not null && status == WorkItemStatus.Queued)
        {
            try
            {
                await workboard.SpawnWorkerForWorkItemAsync(viewer, workItemId, ct).ConfigureAwait(false);
            }
            catch (LiveCommandException ex) when (string.Equals(ex.Message, "dependencies_pending", StringComparison.Ordinal))
            {
                await RefreshWorkboardAfterMutationAsync(viewer, workboard, ct).ConfigureAwait(false);
                ShowToast("info", "Work item queued", "Waiting for prerequisite steps to complete.");
                return true;
            }
            catch (LiveCommandException ex)
            {
                await RefreshWorkboardAfterMutationAsync(viewer, workboard, ct).ConfigureAwait(false);
                ShowToast("error", "Could not start worker", FormatWorkItemError(ex.Message));
                return false;
            }
            catch (InvalidOperationException ex)
            {
                await RefreshWorkboardAfterMutationAsync(viewer, workboard, ct).ConfigureAwait(false);
                ShowToast("error", "Could not start worker", ex.Message);
                return false;
            }
        }

        await RefreshWorkboardAfterMutationAsync(viewer, workboard, ct).ConfigureAwait(false);
        return updated is not null;
    }

    private async Task RefreshWorkboardAfterMutationAsync(ViewerContext viewer, INoeWorkboardService workboard, CancellationToken ct)
    {
        if (FocusedProject is not null)
        {
            await ReloadWorkboardAsync(ct).ConfigureAwait(false);
            return;
        }

        if (Workboard?.ProjectId is not { } projectId)
            return;

        try
        {
            if (await workboard.GetWorkboardAsync(viewer, projectId, ct).ConfigureAwait(false) is { } snapshot)
                SetWorkboard(snapshot);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            _logger.LogDebug(ex, "Refreshing workboard snapshot failed.");
        }
    }

    private void MarkNeedsYouResolvedLocally(RequestId requestId)
    {
        RemoveEntry("ny-" + requestId.Value);
        if (Sidebar is not null && Sidebar.NeedsYou.Any(n => n.RequestId == requestId))
        {
            var remaining = Sidebar.NeedsYou.Where(n => n.RequestId != requestId).ToArray();
            Sidebar = Sidebar with { NeedsYou = remaining };
            NeedsYouCount = remaining.Count(static n => n.State is NeedsYouState.Open or NeedsYouState.Claimed);
            Notify(NoeStateArea.NeedsYou);
        }
    }

    private static NeedsYouSummary? FindOpenNeedsYouRequest(SqliteLiveWorkspaceStore store, WorkspaceId workspaceId, RequestId requestId)
    {
        using var db = store.Open();
        return db.Query("""
            SELECT n.id,n.project_id,p.slug,n.thread_id,n.kind,n.status,n.title,n.body,n.urgency,n.claimed_by,n.created_at_ms,n.revision
            FROM app_needs_you n
            JOIN app_projects p ON n.project_id=p.project_id AND n.workspace_id=p.workspace_id
            WHERE n.workspace_id=$0 AND n.id=$1 AND n.status IN ('Open','Claimed')
            """,
            r => new NeedsYouSummary(
                new RequestId(r.GetString(0)),
                new ProjectId(r.GetString(1)),
                r.GetString(2),
                r.Optional(3) is { } threadId ? new ThreadId(threadId) : null,
                Enum.Parse<NeedsYouKind>(r.GetString(4)),
                Enum.Parse<NeedsYouState>(r.GetString(5)),
                r.GetString(6),
                r.GetString(7),
                r.GetBoolean(8),
                r.Optional(9) is { } claimedBy ? new UserId(claimedBy) : null,
                r.Date(10),
                Revision: r.GetInt64(11)),
            workspaceId.Value,
            requestId.Value).SingleOrDefault();
    }

    private static string FormatWorkItemError(string code) => code switch
    {
        "approval_required" => "This step still requires approval before it can run.",
        "dependencies_pending" => "Prerequisite steps must finish first.",
        "forbidden" => "You need collaborator or owner access to update the checklist.",
        "required_mission_step" => "Required mission steps cannot be archived.",
        "worker_scope_managed" => "This step is already managed by an active worker.",
        "claimed_by_other" => "This approval request is currently claimed by another teammate.",
        "stale_revision" => "This item changed in the background. Please try again.",
        _ => code
    };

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

        try
        {
            if (!await intel.DeleteRuleAsync(Viewer, FocusedProject.ProjectId, ruleId, ct).ConfigureAwait(false))
                return;
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            _logger.LogWarning(ex, "Undoing a captured rule failed.");
            ShowToast("error", "Rule not removed", "You may not have permission to change this bot. Ask an owner or try again.");
            return;
        }

        RemoveEntry("cap-" + ruleId);
        ShowToast("info", "Rule removed from Bot Soul", null);
        await ReloadSoulAsync(ct).ConfigureAwait(false);
    }

    // ------------------------------------------------------------------ teams

    public async Task SwitchTeamAsync(WorkspaceId teamId, CancellationToken ct = default)
    {
        if (_switchingTeam || Viewer is not { } viewer || viewer.WorkspaceId == teamId)
            return;

        var team = Teams.FirstOrDefault(t => t.TeamId == teamId);
        if (team is null)
            return;

        _switchingTeam = true;
        var persisted = false;
        try
        {
            var next = viewer with { WorkspaceId = teamId, Role = team.MyRole };
            var demo = IsDemo;
            if (!demo)
            {
                // Only a browser request can install the HttpOnly workspace cookie for the next circuit.
                if (Svc<IJSRuntime>() is { } js)
                {
                    await using var ui = await js.InvokeAsync<IJSObjectReference>("import", ct, "/js/noe-ui.js");
                    persisted = await ui.InvokeAsync<bool>("switchWorkspace", ct, teamId.Value);
                    if (!persisted)
                    {
                        ShowToast("error", "Workspace not switched", "Could not save the selected workspace.");
                        return;
                    }
                }

                var accessor = Svc<INoeBlazorViewerAccessor>() as NoeCircuitViewerAccessor ?? Svc<NoeCircuitViewerAccessor>();
                if (accessor is not null)
                {
                    var validated = await accessor.SwitchWorkspaceAsync(teamId, ct);
                    if (validated is null || validated.WorkspaceId != teamId)
                    {
                        ShowToast("error", "Workspace not switched", "The workspace could not be verified.");
                        return;
                    }
                    next = validated;
                }
            }

            await WriteUiStateAsync();
            await StopRealtimeAsync();
            lock (_gate)
            {
                ++_loadGeneration;
                ResetProject();
                Viewer = next;
                Sidebar = null;
                Catalog = null;
                NeedsYouCount = 0;
                Agents = [];
                _digests.Clear();
                Teams = [.. Teams.Select(t => t with { IsCurrent = t.TeamId == teamId })];
                LastProjectSlug = null;
            }
            RestoreWorkspaceUiState(next);
            Notify(NoeStateArea.Navigation);
            await LoadTeamsAsync(ct);
            Teams = [.. Teams.Select(t => t with { IsCurrent = t.TeamId == teamId })];
            await LoadShellAsync(ct);
            await ReloadAgentsAsync(ct);
            StartRealtime();
            ShowToast("success", "Switched workspace", team.Name);
            Notify(NoeStateArea.Teams);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            _logger.LogWarning(ex, "Switching teams failed.");
            ShowToast("error", "Workspace not switched", "Check your connection and try again.");
        }
        finally
        {
            _switchingTeam = false;
            if (persisted)
                Svc<NavigationManager>()?.NavigateTo("/", forceLoad: true);
        }
    }

    /// <summary>Creates a workspace and switches to it; <see langword="null"/> when it could not be created.</summary>
    public async Task<TeamSummaryDto?> CreateTeamAsync(string name, CancellationToken ct = default)
    {
        if (Viewer is null || string.IsNullOrWhiteSpace(name) || Svc<INoeTeamSubscriptionService>() is not { } teams)
            return null;

        TeamSummaryDto team;
        try
        {
            team = await teams.CreateTeamAsync(Viewer, new CreateTeamRequest(name.Trim()), ct);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            _logger.LogWarning(ex, "Creating a team failed.");
            return null;
        }

        Teams = [.. Teams, team];
        IsNewWorkspaceOpen = false;
        Notify(NoeStateArea.Teams);
        Notify(NoeStateArea.Shell);
        await SwitchTeamAsync(team.TeamId, ct).ConfigureAwait(false);
        return team;
    }

    public async Task RefreshCatalogAsync(CancellationToken ct = default)
    {
        await LoadTeamsAsync(ct).ConfigureAwait(false);
        Notify(NoeStateArea.Teams);
    }

    // ------------------------------------------------------------------ UI chrome

    public void ToggleNav(bool? open = null)
    {
        if (open == IsNavOpen) return;
        IsNavOpen = open ?? !IsNavOpen;
        Notify(NoeStateArea.Navigation);
    }

    public void SetPaletteOpen(bool open)
    {
        IsPaletteOpen = open;
        Notify(NoeStateArea.Palette);
    }

    public void SetNewWorkspaceOpen(bool open)
    {
        IsNewWorkspaceOpen = open;
        Notify(NoeStateArea.Shell);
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
        TouchPane();
        Notify(NoeStateArea.Editor);
    }

    public void CloseSidePane()
    {
        IsSidePaneOpen = false;
        TouchPane();
        Notify(NoeStateArea.Editor);
    }

    public void OpenInEditor(NoeEditorDocument document)
    {
        ArgumentNullException.ThrowIfNull(document);
        ActiveDocument = document;
        if (document.Origin == "soul")
        {
            OpenSidePane(NoeSidePaneTab.Soul);
            return;
        }

        var open = OpenDocuments.ToList();
        var at = open.FindIndex(d => d.Path == document.Path);
        if (at >= 0)
            open[at] = document;
        else
            open.Add(document);
        if (open.Count > MaxOpenDocuments)
            open.RemoveAt(0);
        OpenDocuments = open;
        OpenSidePane(NoeSidePaneTab.Code);
    }

    /// <summary>Closes a file's tab. When it was the open one, returns the neighbour to show instead (null when none is left).</summary>
    public NoeEditorDocument? CloseDocument(string path)
    {
        var open = OpenDocuments.ToList();
        var at = open.FindIndex(d => d.Path == path);
        if (at < 0)
            return null;
        open.RemoveAt(at);
        OpenDocuments = open;
        NoeEditorDocument? next = null;
        if (ActiveDocument?.Path == path)
            ActiveDocument = next = open.Count == 0 ? null : open[Math.Min(at, open.Count - 1)];
        Notify(NoeStateArea.Editor);
        return next;
    }

    public void ShowToast(string kind, string title, string? body, Func<Task>? undo = null)
    {
        var toast = new NoeToastNotice("t-" + Guid.CreateVersion7().ToString("N"), kind, title, body, _time.GetUtcNow(), undo);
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
        if (_disposed || Viewer is null || Svc<INoeRealtimeBroker>() is not { } broker || _realtimeLoop is not null)
            return;

        var filter = new NoeRealtimeSubscriptionFilter(Viewer.WorkspaceId, Viewer.UserId,
            FocusedProject?.ProjectId, FocusedProject?.BotThreadId);
        _realtimeCts = CancellationTokenSource.CreateLinkedTokenSource(_lifetime.Token);
        var token = _realtimeCts.Token;
        _realtimeLoop = Task.Run(() => RunRealtimeAsync(broker, filter, token));
    }

    private async Task StopRealtimeAsync()
    {
        if (_realtimeCts is not { } source || _realtimeLoop is not { } loop)
            return;

        lock (_gate)
        {
            _realtimeCts = null;
            _realtimeLoop = null;
            _subscription = null;
            IsLive = false;
        }
        await source.CancelAsync().ConfigureAwait(false);
        // RunRealtimeAsync owns disposal, including subscriptions that arrive after cancellation.
        try
        {
            await loop.WaitAsync(TimeSpan.FromSeconds(2)).ConfigureAwait(false);
        }
        catch (TimeoutException)
        {
            _logger.LogDebug("Realtime subscription is still shutting down.");
        }
        finally
        {
            source.Dispose();
        }
    }

    private async Task UpdateRealtimeFocusAsync(CancellationToken ct)
    {
        await _focusGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            INoeRealtimeSubscription? sub;
            ProjectBotSummary? project;
            lock (_gate)
            {
                sub = _subscription;
                project = FocusedProject;
            }
            if (sub is not null)
                await sub.UpdateFocusAsync(project?.ProjectId, project?.BotThreadId, ct).ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            _logger.LogDebug(ex, "Realtime focus update failed.");
        }
        finally
        {
            _focusGate.Release();
        }
    }

    private async Task RunRealtimeAsync(INoeRealtimeBroker broker, NoeRealtimeSubscriptionFilter filter, CancellationToken ct)
    {
        try
        {
            var subscription = await broker.SubscribeAsync(filter, ct).ConfigureAwait(false);
            await using (subscription.ConfigureAwait(false))
            {
                lock (_gate)
                {
                    if (_realtimeCts?.Token != ct || ct.IsCancellationRequested)
                        return;
                    _subscription = subscription;
                }
                await UpdateRealtimeFocusAsync(ct).ConfigureAwait(false);
                lock (_gate)
                {
                    if (_subscription != subscription || ct.IsCancellationRequested)
                        return;
                    IsLive = true;
                }
                Notify(NoeStateArea.Connection);
                await foreach (var evt in subscription.ReadAllAsync(ct).ConfigureAwait(false))
                {
                    ct.ThrowIfCancellationRequested();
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
            lock (_gate)
            {
                if (_realtimeCts?.Token == ct)
                {
                    _subscription = null;
                    IsLive = false;
                }
            }
            if (!_disposed && !ct.IsCancellationRequested)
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
        if (evt.EventName is "thread.tree.updated" or "thread.status" or "thread.created" or "work_item.updated" or "work_item.heartbeat")
            QueueAgentReload();
        bool focused = FocusedProject is { } fp
            && (evt.ProjectId is null || evt.ProjectId == fp.ProjectId)
            && (evt.ThreadId is null || evt.ThreadId == fp.BotThreadId);

        switch (evt.EventName)
        {
            case "token.delta" when focused:
                ApplyTokenDelta(payload, evt.CreatedAt);
                break;
            case "message.created" or "message.completed" or NoeStreamKinds.BlockFinal when focused:
                ApplyMessage(payload, evt.CreatedAt, completed: evt.EventName is "message.completed" or NoeStreamKinds.BlockFinal);
                break;
            case NoeStreamKinds.TurnCompleted or NoeStreamKinds.TurnFailed when focused:
                ApplyTurnEnded(payload, failed: evt.EventName == NoeStreamKinds.TurnFailed);
                break;
            case NoeRealtimeBroker.ResyncEventName:
                _ = ReloadAuthoritativeStateAsync();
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
        var voiceTier = Str(payload, "voiceTier");
        var audioUrl = Str(payload, "audioUrl");
        var streaming = !completed && payload.TryGetProperty("isStreaming", out var s) && s.ValueKind == JsonValueKind.True;
        if (Str(payload, "authorRole") == "tool")
        {
            BotActivity = content == "Thinking" || Str(payload, "authorLabel") is not { Length: > 0 } tool ? "Thinking" : "Using " + tool;
            Notify(NoeStateArea.Stream, id);
            return;
        }

        BotActivity = null;
        lock (_gate)
        {
            var index = Array.FindIndex(_stream, e => e.EntryId == id);
            if (index >= 0)
            {
                var copy = (NoeStreamEntry[])_stream.Clone();
                copy[index] = copy[index] with
                {
                    ContentMarkdown = content ?? copy[index].ContentMarkdown,
                    IsStreaming = streaming,
                    VoiceTier = voiceTier ?? copy[index].VoiceTier,
                    AudioUrl = audioUrl ?? copy[index].AudioUrl
                };
                _stream = copy;
            }
            else
            {
                _stream = Trim([.. _stream, new NoeStreamEntry(id, NoeStreamEntryKind.Message, at,
                    Str(payload, "authorRole") ?? "bot", Str(payload, "authorLabel") ?? FocusedProject?.Name ?? "Project Bot",
                    content ?? string.Empty, streaming,
                    payload.TryGetProperty("isAside", out var a) && a.ValueKind == JsonValueKind.True,
                    VoiceTier: voiceTier, AudioUrl: audioUrl)]);
            }
        }

        if (!streaming)
            TouchTranscriptCache();
        Notify(NoeStateArea.Stream, id);
    }

    private void ApplyTurnEnded(JsonElement payload, bool failed)
    {
        var blockId = Str(payload, "blockId", "messageId", "id");
        bool changed = false;
        lock (_gate)
        {
            NoeStreamEntry[]? copy = null;
            for (int i = 0; i < _stream.Length; i++)
            {
                var entry = _stream[i];
                if (entry.Kind != NoeStreamEntryKind.Message || !entry.IsStreaming)
                    continue;
                if (entry.IsUser && (blockId is null || !string.Equals(entry.EntryId, blockId, StringComparison.Ordinal)))
                    continue;
                copy ??= (NoeStreamEntry[])_stream.Clone();
                copy[i] = entry with { IsStreaming = false };
                changed = true;
            }

            if (copy is not null)
                _stream = copy;
        }

        if (changed)
        {
            TouchTranscriptCache();
            Notify(NoeStateArea.Stream, blockId);
        }

        if (failed)
        {
            var error = Str(payload, "error", "message", "reason");
            ShowToast("error", "Bot turn failed",
                string.IsNullOrWhiteSpace(error) ? "The Project Bot could not complete that turn." : error);
        }
    }

    private async Task ReloadAuthoritativeStateAsync()
    {
        if (_disposed)
            return;

        Interlocked.Exchange(ref _resyncPending, 1);
        if (Interlocked.CompareExchange(ref _resyncInFlight, 1, 0) != 0)
            return;

        try
        {
            while (!_disposed && !_lifetime.IsCancellationRequested
                && Interlocked.Exchange(ref _resyncPending, 0) != 0)
            {
                var token = _lifetime.Token;
                var generation = Volatile.Read(ref _loadGeneration);
                await LoadShellAsync(token).ConfigureAwait(false);
                await ReloadAgentsAsync(token).ConfigureAwait(false);
                Notify(NoeStateArea.Shell);
                Notify(NoeStateArea.NeedsYou);

                ProjectBotSummary? project;
                lock (_gate)
                    project = generation == _loadGeneration ? FocusedProject : null;

                if (project is not null && generation == Volatile.Read(ref _loadGeneration))
                {
                    await Task.WhenAll(
                        LoadTranscriptAsync(project, generation, token),
                        ReloadWorkboardAsync(token),
                        ReloadSoulAsync(token)).ConfigureAwait(false);
                }
            }
        }
        catch (OperationCanceledException)
        {
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "Authoritative state resync failed.");
        }
        finally
        {
            Volatile.Write(ref _resyncInFlight, 0);
            if (!_disposed && !_lifetime.IsCancellationRequested && Volatile.Read(ref _resyncPending) != 0)
                _ = ReloadAuthoritativeStateAsync();
        }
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
            // Worker activity arrives as a full item, so its heartbeat and result travel with it.
            if (payload.TryGetProperty("lastHeartbeatAt", out var beat) && beat.ValueKind == JsonValueKind.String &&
                beat.TryGetDateTimeOffset(out var beatAt))
                updated = updated with { LastHeartbeatAt = beatAt };
            if (Str(payload, "proofSummary") is { } proof)
                updated = updated with { ProofSummary = proof };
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
        // Live summaries can include historical approval requests, which the Inbox no longer shows.
        if (Svc<INoeProjectionReader>() is not SqliteNoeProjectionReader &&
            payload.TryGetProperty("count", out var count) && count.TryGetInt32(out var value))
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

    internal static string? Str(JsonElement element, params ReadOnlySpan<string> names)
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
        try
        {
            // Circuit gone (tab closed, reload, eviction, shutdown): keep the latest draft and pane for the next one.
            await WriteUiStateAsync().ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is not OutOfMemoryException)
        {
            _logger.LogDebug(ex, "Final UI state flush failed.");
        }

        await _lifetime.CancelAsync().ConfigureAwait(false);
        await StopRealtimeAsync().ConfigureAwait(false);
        _lifetime.Dispose();
        _initGate.Dispose();
    }
}
