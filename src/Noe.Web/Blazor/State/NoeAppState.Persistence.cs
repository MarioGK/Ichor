using System.Text.Json;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using Noe.Contracts.Ui;
using Noe.Identity.Shares;
using Noe.Web.Blazor.State.Persistence;

namespace Noe.Web.Blazor.State;

/// <summary>
/// Durable UI state for fast hydration after circuit loss, refresh and server restart. State is keyed by
/// (workspace, user, project); it is restored only for a project the authoritative sidebar already resolved, and
/// writes are coalesced so typing never writes per keystroke. A write merges with the stored row and replaces only
/// the fields this circuit changed, so a second tab (or the prerender pass) never erases another tab's draft.
/// </summary>
public sealed partial class NoeAppState
{
    private const int MaxDraftChars = 32 * 1024;
    private const int MaxCachedEntryChars = 16 * 1024;

    // One write at a time, captured and stored in order, so an older draft can never land after a newer one.
    private readonly SemaphoreSlim _uiWriteGate = new(1, 1);
    private readonly Lock _uiTimerGate = new();
    private INoeUiStateStore? _uiStore;
    private bool _uiStoreResolved;
    private NoeUiStateOptions? _uiOptions;
    private ITimer? _uiSaveTimer; // guarded by _uiTimerGate; non-null while a save is scheduled
    private static readonly TimeSpan UiStoreRetryDelay = TimeSpan.FromSeconds(15);
    private long _uiStoreRetryAt; // UTC ticks; 0 while the store works

    // Guarded by _gate.
    private string? _draft;
    private string? _draftScope;
    private bool _draftTouched;
    private bool _paneTouched;
    private bool _transcriptTouched;
    private bool _focusTouched;

    /// <summary>True while the transcript shows the cached copy and the authoritative load has not completed.</summary>
    public bool IsTranscriptFromCache { get; private set; }

    /// <summary>The project this user last focused in the current workspace (restored from durable state).</summary>
    public string? LastProjectSlug { get; private set; }

    private NoeUiStateOptions UiOptions =>
        _uiOptions ??= Svc<IOptions<NoeUiStateOptions>>()?.Value ?? new NoeUiStateOptions();

    private INoeUiStateStore? UiStore
    {
        get
        {
            if (_time.GetUtcNow().UtcTicks < Volatile.Read(ref _uiStoreRetryAt))
                return null;
            if (!_uiStoreResolved)
            {
                _uiStore = UiOptions.Enabled ? SafeResolve<INoeUiStateStore>() : null;
                _uiStoreResolved = true;
            }

            return _uiStore;
        }
    }

    private T? SafeResolve<T>() where T : class
    {
        try
        {
            return _services.GetService<T>();
        }
        catch (Exception ex) when (ex is InvalidOperationException or ObjectDisposedException)
        {
            _logger.LogDebug(ex, "Optional {Service} unavailable.", typeof(T).Name);
            return null;
        }
    }

    // ------------------------------------------------------------------ public API (composer)

    /// <summary>The current draft for <paramref name="scope"/> (a <see cref="ProjectScope"/> value), restored or typed.</summary>
    public string? DraftFor(string? scope)
    {
        lock (_gate)
            return scope is not null && FocusedProject is not null && scope == ProjectScope && _draftScope == scope ? _draft : null;
    }

    /// <summary>
    /// Records the composer draft for the focused project. Cheap per keystroke: no re-render, and the durable write is
    /// coalesced. Ignored when <paramref name="scope"/> is no longer the focused project.
    /// </summary>
    public void UpdateDraft(string? scope, string? text)
    {
        if (_disposed || scope is null)
            return;

        var value = string.IsNullOrEmpty(text) ? null : text;
        lock (_gate)
        {
            if (FocusedProject is null || scope != ProjectScope)
                return;
            if (_draftScope == scope && string.Equals(_draft, value, StringComparison.Ordinal))
                return;
            _draft = value;
            _draftScope = scope;
            _draftTouched = true;
        }

        ScheduleUiSave();
    }

    /// <summary>Writes pending UI state now (a sent message, shutdown). Safe to call at any time.</summary>
    public Task FlushUiStateAsync() => WriteUiStateAsync();

    // ------------------------------------------------------------------ restore

    private void RestoreWorkspaceUiState(ViewerContext viewer)
    {
        if (UiStore is not { } store)
            return;

        try
        {
            if (store.Load(NoeUiStateKey.ForWorkspace(viewer.WorkspaceId.Value, viewer.UserId.Value)) is { } json
                && JsonSerializer.Deserialize(json, NoeUiStateJson.Default.NoeUiWorkspaceState) is { } state)
            {
                LastProjectSlug = state.LastProjectSlug;
            }
        }
        catch (Exception ex) when (IsStoreFailure(ex))
        {
            _logger.LogDebug(ex, "Restoring workspace UI state failed.");
        }
    }

    /// <summary>Called right after <paramref name="project"/> became focused (and was authorized by the sidebar).</summary>
    private bool RestoreProjectUiState(ViewerContext viewer, ProjectBotSummary project, long generation)
    {
        if (UiStore is not { } store)
            return false;

        NoeUiProjectState? state;
        var key = NoeUiStateKey.ForProject(viewer.WorkspaceId.Value, viewer.UserId.Value, project.ProjectId.Value);
        try
        {
            state = store.Load(key) is { } json ? JsonSerializer.Deserialize(json, NoeUiStateJson.Default.NoeUiProjectState) : null;
        }
        catch (Exception ex) when (IsStoreFailure(ex))
        {
            _logger.LogDebug(ex, "Restoring UI state for {Project} failed.", project.Slug);
            return false;
        }

        bool hydrated = false;
        bool focusChanged;
        lock (_gate)
        {
            if (generation != _loadGeneration || _disposed || FocusedProject != project || Viewer != viewer)
                return false;

            focusChanged = !string.Equals(LastProjectSlug, project.Slug, StringComparison.Ordinal);
            _focusTouched |= focusChanged;
            LastProjectSlug = project.Slug;
            hydrated = state is not null && ApplyRestoredProjectState(state);
        }

        if (focusChanged)
            ScheduleUiSave();
        return hydrated;
    }

    /// <summary>Applies a stored snapshot to the freshly focused project (call under <see cref="_gate"/>).</summary>
    private bool ApplyRestoredProjectState(NoeUiProjectState state)
    {
        if (state.Draft is { Length: > 0 and <= MaxDraftChars } draft)
        {
            _draft = draft;
            _draftScope = ProjectScope;
        }

        if (state.PaneOpen && Enum.TryParse<NoeSidePaneTab>(state.PaneTab, ignoreCase: false, out var tab)
            && Enum.IsDefined(tab) && tab != NoeSidePaneTab.Terminal && !IsSidePaneOpen)
        {
            SidePaneTab = tab;
            IsSidePaneOpen = true;
        }

        bool hydrated = false;
        if (_stream.Length == 0 && state.Transcript is { Count: > 0 } cached)
        {
            SetStreamLocked([.. cached
                .Where(static e => !string.IsNullOrEmpty(e.Id) && !string.IsNullOrEmpty(e.Md))
                .DistinctBy(static e => e.Id)
                .OrderBy(static e => e.At)
                .TakeLast(Math.Clamp(UiOptions.TranscriptEntries, 0, MaxStreamEntries))
                .Select(static e => new NoeStreamEntry(e.Id, NoeStreamEntryKind.Message, e.At, e.Role ?? "bot", e.Label ?? "Project Bot",
                    e.Md, IsStreaming: false, IsAside: e.Aside, VoiceTier: e.Voice))]);
            hydrated = IsTranscriptFromCache = _stream.Length > 0;
        }

        return hydrated;
    }

    // ------------------------------------------------------------------ save

    private void ScheduleUiSave()
    {
        if (_disposed || UiStore is null)
            return;

        var delay = UiOptions.WriteDelay;
        if (delay <= TimeSpan.Zero)
        {
            _ = WriteUiStateAsync();
            return;
        }

        lock (_uiTimerGate)
            _uiSaveTimer ??= _time.CreateTimer(static s => _ = ((NoeAppState)s!).WriteUiStateAsync(), this, delay, Timeout.InfiniteTimeSpan);
    }

    /// <summary>Marks the transcript cache for refresh at the next coalesced write.</summary>
    private void TouchTranscriptCache()
    {
        lock (_gate)
            _transcriptTouched = true;
        ScheduleUiSave();
    }

    private void TouchPane()
    {
        lock (_gate)
            _paneTouched = true;
        ScheduleUiSave();
    }

    private sealed record UiWrite(
        NoeUiStateKey Key,
        string? Draft,
        bool DraftTouched,
        bool PaneOpen,
        string PaneTab,
        bool PaneTouched,
        NoeUiCachedEntry[]? Transcript,
        NoeUiStateKey WorkspaceKey,
        string? LastProjectSlug);

    /// <summary>Captures what this circuit changed and clears the touched flags (call under <see cref="_gate"/>).</summary>
    private UiWrite? CaptureUiWrite()
    {
        if (Viewer is not { } viewer || FocusedProject is not { } project)
            return null;

        bool focusTouched = _focusTouched;
        if (!_draftTouched && !_paneTouched && !_transcriptTouched && !focusTouched)
            return null;

        NoeUiCachedEntry[]? transcript = null;
        if (_transcriptTouched)
        {
            var take = Math.Clamp(UiOptions.TranscriptEntries, 0, MaxStreamEntries);
            transcript = [.. _stream
                .Where((e, i) => i != _streamingIndex && e.Kind == NoeStreamEntryKind.Message && !e.IsStreaming && e.ContentMarkdown.Length > 0)
                .TakeLast(take)
                .Select(static e => new NoeUiCachedEntry(e.EntryId, e.At, e.AuthorRole, e.AuthorLabel,
                    e.ContentMarkdown.Length > MaxCachedEntryChars ? e.ContentMarkdown[..MaxCachedEntryChars] + "…" : e.ContentMarkdown,
                    e.IsAside, e.VoiceTier))];
        }

        var write = new UiWrite(
            NoeUiStateKey.ForProject(viewer.WorkspaceId.Value, viewer.UserId.Value, project.ProjectId.Value),
            _draftScope == ProjectScope ? _draft : null,
            _draftTouched,
            IsSidePaneOpen,
            SidePaneTab.ToString(),
            _paneTouched,
            transcript,
            NoeUiStateKey.ForWorkspace(viewer.WorkspaceId.Value, viewer.UserId.Value),
            focusTouched ? project.Slug : null);
        _draftTouched = _paneTouched = _transcriptTouched = _focusTouched = false;
        return write;
    }

    private async Task WriteUiStateAsync()
    {
        await _uiWriteGate.WaitAsync().ConfigureAwait(false);
        try
        {
            // Before the capture: a change made after it schedules its own save.
            lock (_uiTimerGate)
            {
                _uiSaveTimer?.Dispose();
                _uiSaveTimer = null;
            }

            await WriteUiStateCoreAsync().ConfigureAwait(false);
        }
        finally
        {
            _uiWriteGate.Release();
        }
    }

    /// <summary>Captures and stores pending UI state (call while holding <see cref="_uiWriteGate"/>).</summary>
    private async Task WriteUiStateCoreAsync()
    {
        if (UiStore is not { } store)
            return;

        UiWrite? write;
        lock (_gate)
            write = CaptureUiWrite();
        if (write is null)
            return;

        try
        {
            var redactor = SafeResolve<ISecretRedactor>() is { IsConfigured: true } r ? r : null;
            var draft = write.Draft;
            if (draft is not null && (draft.Length > MaxDraftChars || NoeUiSecretFilter.ContainsSecret(draft)
                || (redactor is not null && !string.Equals(await redactor.RedactAsync(draft, CancellationToken.None).ConfigureAwait(false), draft, StringComparison.Ordinal))))
            {
                draft = null;
            }

            NoeUiCachedEntry[]? transcript = null;
            if (write.Transcript is { } entries)
            {
                var list = new List<NoeUiCachedEntry>(entries.Length);
                foreach (var entry in entries)
                {
                    var md = NoeUiSecretFilter.Redact(entry.Md);
                    if (md is not null && redactor is not null)
                        md = await redactor.RedactAsync(md, CancellationToken.None).ConfigureAwait(false);
                    if (!string.IsNullOrEmpty(md))
                        list.Add(entry with { Md = md });
                }

                transcript = [.. list];
            }

            var existingJson = store.Load(write.Key);
            NoeUiProjectState? stored = null;
            try
            {
                stored = existingJson is null ? null : JsonSerializer.Deserialize(existingJson, NoeUiStateJson.Default.NoeUiProjectState);
            }
            catch (JsonException)
            {
                // A corrupt row is replaced by this write.
            }

            stored ??= new NoeUiProjectState();
            var merged = stored with
            {
                Draft = write.DraftTouched ? draft : stored.Draft,
                PaneOpen = write.PaneTouched ? write.PaneOpen : stored.PaneOpen,
                PaneTab = write.PaneTouched ? write.PaneTab : stored.PaneTab,
                Transcript = transcript ?? stored.Transcript
            };

            if (merged.Draft is null && !merged.PaneOpen && merged.Transcript is not { Count: > 0 })
            {
                if (existingJson is not null)
                    store.Delete(write.Key);
            }
            else
            {
                var json = JsonSerializer.Serialize(merged, NoeUiStateJson.Default.NoeUiProjectState);
                if (!string.Equals(existingJson, json, StringComparison.Ordinal))
                    store.Save(write.Key, json);
            }

            if (write.LastProjectSlug is { } slug)
            {
                store.Save(write.WorkspaceKey, JsonSerializer.Serialize(new NoeUiWorkspaceState(slug), NoeUiStateJson.Default.NoeUiWorkspaceState));
            }
        }
        catch (Exception ex) when (IsStoreFailure(ex) || ex is OperationCanceledException)
        {
            // A busy database must not stop drafts from being saved for the rest of the session.
            _logger.LogWarning(ex, "Persisting UI state failed; pausing durable UI state for {Delay}.", UiStoreRetryDelay);
            Volatile.Write(ref _uiStoreRetryAt, (_time.GetUtcNow() + UiStoreRetryDelay).UtcTicks);
        }
    }

    private static bool IsStoreFailure(Exception ex) =>
        ex is JsonException or IOException or UnauthorizedAccessException or InvalidOperationException
            or ObjectDisposedException or NotSupportedException or Microsoft.Data.Sqlite.SqliteException;

    private void ResetUiTracking()
    {
        _draft = null;
        _draftScope = null;
        _draftTouched = _paneTouched = _transcriptTouched = _focusTouched = false;
        IsTranscriptFromCache = false;
    }
}
