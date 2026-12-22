using Noe.Contracts.Ui;

namespace Noe.Web.Blazor.State;

public sealed partial class NoeAppState
{
    // ------------------------------------------------------------------ focus & project lifecycle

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
        BotActivity = null;
        ActiveDocument = null;
        OpenDocuments = [];
        IsSidePaneOpen = false;
        SidePaneTab = NoeSidePaneTab.Checklist;
        SetStreamLocked([]);
        _streamLimit = MaxStreamEntries;
        HasEarlierMessages = false;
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

    // ------------------------------------------------------------------ UI chrome

    public void ToggleNav(bool? open = null)
    {
        if (open == IsNavOpen)
            return;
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
}
