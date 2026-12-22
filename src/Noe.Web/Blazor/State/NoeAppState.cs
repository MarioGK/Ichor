using System.Collections;
using System.Text;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Projections;
using Noe.Web.Projections.Live;
using Noe.Web.Realtime;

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
    private static readonly TimeSpan CatalogFreshnessWindow = TimeSpan.FromSeconds(60);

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

    // Guarded by _gate. _stream holds committed entries; while a block is actively streaming via token.delta,
    // _streamingBuffer accumulates chunks in O(1) without cloning _stream or O(M²) string concatenation,
    // and _streamView caches an immutable IReadOnlyList view until the next mutation.
    private NoeStreamEntry[] _stream = [];
    private IReadOnlyList<NoeStreamEntry>? _streamView = Array.Empty<NoeStreamEntry>();
    private string? _streamingEntryId;
    private int _streamingIndex = -1;
    private NoeStreamEntry? _streamingTemplate;
    private NoeStreamEntry? _streamingMaterialized;
    private StringBuilder? _streamingBuffer;

    private DateTimeOffset _catalogLoadedAt;
    private NoeToastNotice[] _toasts = [];
    private Dictionary<string, ProjectBotDigest> _digests = new(StringComparer.Ordinal);
    private readonly Dictionary<(WorkspaceId Workspace, ProjectId Project), CachedProjectIcon> _projectIcons = new();
    private readonly Dictionary<(WorkspaceId Workspace, ProjectId Project), Task<string?>> _projectIconLoads = new();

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

    public IReadOnlyList<NoeStreamEntry> Stream
    {
        get
        {
            if (Volatile.Read(ref _streamView) is { } cached)
                return cached;

            lock (_gate)
                return GetStreamViewLocked();
        }
    }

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
                        if (Viewer == viewer)
                            _digests = batch;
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

    private async Task RefreshShellAsync()
    {
        try
        {
            await LoadShellAsync(_lifetime.Token).ConfigureAwait(false);
            SyncRequests();
            Notify(NoeStateArea.NeedsYou);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            _logger.LogDebug(ex, "Shell refresh failed.");
        }
    }

    // ------------------------------------------------------------------ toasts & notifications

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

    // ------------------------------------------------------------------ project icon cache (circuit-scoped)

    private readonly record struct CachedProjectIcon(string? Icon, DateTimeOffset ExpiresAt);

    internal bool TryGetCachedProjectIcon(WorkspaceId workspaceId, ProjectId projectId, out string? icon)
    {
        var now = _time.GetUtcNow();
        lock (_gate)
        {
            if (_projectIcons.TryGetValue((workspaceId, projectId), out var entry) && entry.ExpiresAt > now)
            {
                icon = entry.Icon;
                return true;
            }
        }

        icon = null;
        return false;
    }

    internal void ClearCachedProjectIcon(WorkspaceId workspaceId, ProjectId projectId)
    {
        lock (_gate)
            _projectIcons.Remove((workspaceId, projectId));
    }

    internal Task<string?> GetOrLoadProjectIconAsync(
        WorkspaceId workspaceId,
        ProjectId projectId,
        Func<Task<(bool Cacheable, string? Icon)>> loader)
    {
        var key = (workspaceId, projectId);
        var now = _time.GetUtcNow();
        TaskCompletionSource<string?> tcs;
        lock (_gate)
        {
            if (_projectIcons.TryGetValue(key, out var cached) && cached.ExpiresAt > now)
                return Task.FromResult(cached.Icon);
            if (_projectIconLoads.TryGetValue(key, out var inFlight))
                return inFlight;

            tcs = new TaskCompletionSource<string?>(TaskCreationOptions.RunContinuationsAsynchronously);
            _projectIconLoads[key] = tcs.Task;
        }

        _ = LoadAndCacheProjectIconAsync(key, loader, tcs);
        return tcs.Task;
    }

    private async Task LoadAndCacheProjectIconAsync(
        (WorkspaceId Workspace, ProjectId Project) key,
        Func<Task<(bool Cacheable, string? Icon)>> loader,
        TaskCompletionSource<string?> tcs)
    {
        bool completed = false;
        string? result = null;
        Exception? failure = null;
        try
        {
            var (cacheable, icon) = await loader().ConfigureAwait(false);
            if (cacheable && !_disposed && Viewer?.WorkspaceId == key.Workspace)
            {
                var ttl = icon is not null ? TimeSpan.FromMinutes(10) : TimeSpan.FromMinutes(1);
                lock (_gate)
                {
                    if (_projectIcons.Count >= 256)
                        _projectIcons.Clear();
                    _projectIcons[key] = new CachedProjectIcon(icon, _time.GetUtcNow() + ttl);
                }
            }

            result = icon;
            completed = true;
        }
        catch (Exception ex)
        {
            failure = ex;
        }
        finally
        {
            lock (_gate)
            {
                if (_projectIconLoads.TryGetValue(key, out var cur) && ReferenceEquals(cur, tcs.Task))
                    _projectIconLoads.Remove(key);
            }

            if (completed)
                tcs.TrySetResult(result);
            else if (failure is OperationCanceledException oce)
                tcs.TrySetCanceled(oce.CancellationToken);
            else if (failure is not null)
                tcs.TrySetException(failure);
            else
                tcs.TrySetResult(null);
        }
    }

    // ------------------------------------------------------------------ stream buffer helpers

    private IReadOnlyList<NoeStreamEntry> GetStreamViewLocked()
    {
        if (_streamView is { } cached)
            return cached;

        if (_streamingIndex >= 0
            && _streamingIndex < _stream.Length
            && _streamingBuffer is not null
            && _streamingTemplate is not null)
        {
            _streamingMaterialized ??= _streamingTemplate with
            {
                ContentMarkdown = _streamingBuffer.ToString(),
                IsStreaming = true
            };
            var view = new StreamOverlayView(_stream, _streamingIndex, _streamingMaterialized);
            Volatile.Write(ref _streamView, view);
            return view;
        }

        Volatile.Write(ref _streamView, _stream);
        return _stream;
    }

    private void ClearStreamingStateLocked()
    {
        _streamingEntryId = null;
        _streamingIndex = -1;
        _streamingTemplate = null;
        _streamingMaterialized = null;
        _streamingBuffer = null;
    }

    private void CommitStreamingEntryLocked()
    {
        if (_streamingIndex >= 0
            && _streamingIndex < _stream.Length
            && _streamingBuffer is not null
            && _streamingTemplate is not null)
        {
            var committed = _streamingMaterialized ?? (_streamingTemplate with
            {
                ContentMarkdown = _streamingBuffer.ToString(),
                IsStreaming = true
            });
            if (!ReferenceEquals(_stream[_streamingIndex], committed))
            {
                var copy = (NoeStreamEntry[])_stream.Clone();
                copy[_streamingIndex] = committed;
                _stream = copy;
            }
        }

        ClearStreamingStateLocked();
        Volatile.Write(ref _streamView, _stream);
    }

    private void SetStreamLocked(NoeStreamEntry[] entries)
    {
        ClearStreamingStateLocked();
        _stream = entries;
        Volatile.Write(ref _streamView, entries);
    }

    private int FindEntryIndexLocked(string entryId)
    {
        for (int i = _stream.Length - 1; i >= 0; i--)
        {
            if (string.Equals(_stream[i].EntryId, entryId, StringComparison.Ordinal))
                return i;
        }

        return -1;
    }

    private bool HasEntry(string entryId)
    {
        lock (_gate)
            return FindEntryIndexLocked(entryId) >= 0;
    }

    private NoeStreamEntry[] Trim(NoeStreamEntry[] entries)
    {
        if (entries.Length <= _streamLimit)
            return entries;
        HasEarlierMessages = true;
        return entries[^_streamLimit..];
    }

    private sealed class StreamOverlayView(NoeStreamEntry[] backing, int overrideIndex, NoeStreamEntry overrideEntry) : IReadOnlyList<NoeStreamEntry>
    {
        public int Count => backing.Length;

        public NoeStreamEntry this[int index] => index == overrideIndex ? overrideEntry : backing[index];

        public IEnumerator<NoeStreamEntry> GetEnumerator()
        {
            for (int i = 0; i < backing.Length; i++)
                yield return i == overrideIndex ? overrideEntry : backing[i];
        }

        IEnumerator IEnumerable.GetEnumerator() => GetEnumerator();
    }

    // ------------------------------------------------------------------ disposal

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
        _focusGate.Dispose();
    }
}
