using Microsoft.AspNetCore.Components;
using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Features.Projects;
using Noe.Web.Blazor.Adapters;
using Noe.Web.Blazor.State;
using Noe.Web.Projections;

namespace Noe.Web.Blazor.Components;

public partial class SidePane
{
    /// <summary>
    /// The pane's tools with their convention icons (checklist list-checks, files files, PR git-pull-request, agents
    /// cpu, terminal terminal, soul brain, routines calendar-clock). Other launchers (Panels menu, phone tools
    /// sheet, Demo panel) can read <see cref="TabIcon"/> so every entry point shows the same icon.
    /// </summary>
    internal static readonly (NoeSidePaneTab Tab, string Label, string ShortLabel, string Icon)[] Tabs =
    [
        (NoeSidePaneTab.Checklist, "Checklist", "Checklist", "list-checks"),
        (NoeSidePaneTab.Code, "Code / Drive", "Code", "file-code"),
        (NoeSidePaneTab.Diffs, "Diffs", "Diffs", "file-diff"),
        (NoeSidePaneTab.Workers, "Agents", "Agents", "cpu"),
        (NoeSidePaneTab.Terminal, "Terminal", "Terminal", "terminal"),
        (NoeSidePaneTab.Soul, "Soul & Rules", "Soul", "brain"),
        (NoeSidePaneTab.Routines, "Routines & Skills", "Routines", "calendar-clock")
    ];

    internal static string TabIcon(NoeSidePaneTab tab)
    {
        foreach (var entry in Tabs)
        {
            if (entry.Tab == tab)
                return entry.Icon;
        }

        return "panel-right";
    }

    /// <summary>File-type icon for drive rows, diff files and search hits.</summary>
    internal static string FileIcon(string path)
    {
        var slash = path.LastIndexOf('/');
        var name = slash >= 0 ? path[(slash + 1)..] : path;
        var dot = name.LastIndexOf('.');
        var ext = dot >= 0 ? name[(dot + 1)..].ToLowerInvariant() : string.Empty;
        return ext switch
        {
            "" => "file",
            "md" or "mdx" or "txt" or "rst" or "adoc" => "file-text",
            "json" or "jsonc" or "json5" => "file-json",
            "yaml" or "yml" or "toml" or "ini" or "env" or "editorconfig" or "config" or "props" or "targets" or "csproj" or "fsproj" or "sln" or "slnx" => "file-cog",
            "png" or "jpg" or "jpeg" or "gif" or "svg" or "webp" or "ico" or "avif" => "file-image",
            "sh" or "bash" or "zsh" or "fish" or "ps1" or "cmd" or "bat" => "file-terminal",
            "lock" => "file-lock",
            "csv" or "tsv" or "xlsx" => "file-spreadsheet",
            "zip" or "gz" or "tgz" or "tar" or "7z" => "file-archive",
            "pem" or "key" or "crt" => "file-key",
            _ => "file-code"
        };
    }

    /// <summary>Severity icon: critical octagon-alert, high circle-alert, medium triangle-alert, low / info info.</summary>
    internal static string SeverityIcon(string severity) => severity.ToLowerInvariant() switch
    {
        "critical" => "octagon-alert",
        "high" => "circle-alert",
        "medium" => "triangle-alert",
        _ => "info"
    };

    private static readonly IReadOnlySet<NoeStateArea> Areas = new HashSet<NoeStateArea>
    {
        NoeStateArea.Editor,
        NoeStateArea.Navigation
    };

    private SeededSidePaneDetail? _detail;
    private long _fileLoad;
    private bool _disposed;
    private ThreadId? _detailFor;
    private IReadOnlyList<string>? _files;
    private string? _filesProblem;
    private bool _expanded;
    private bool _full;
    private bool _terminalMounted;
    private bool _terminalWarmed;
    private bool _refreshingFiles;
    private bool _loadingFiles;
    /// <summary>Project whose first file was opened automatically; closing every tab afterwards leaves the editor empty.</summary>
    private string? _firstFileFor;

    [Parameter] public NoeSidePaneTab? InitialTab { get; set; }
    [Parameter] public int ThreadCount { get; set; }
    [Parameter] public string? SelectedWorkerThreadId { get; set; }
    [Parameter] public bool ForceOpen { get; set; }

    protected override IReadOnlySet<NoeStateArea>? ObservedAreas => Areas;

    private NoeSidePaneTab Tab => State.IsSidePaneOpen || InitialTab is null ? State.SidePaneTab : InitialTab.Value;
    private bool Open => ForceOpen || State.IsSidePaneOpen;
    private SeededSidePaneDetail? Detail => _detail;

    private IReadOnlyList<string> Files => _files
        ?? State.ChangedFiles.Concat(_detail?.DriveDocs.Select(static d => d.Path) ?? []).Distinct(StringComparer.Ordinal).Order(StringComparer.Ordinal).ToArray();

    /// <summary>The code editor's file. Instructions opened from a chat belong to the Soul tool.</summary>
    private NoeEditorDocument? CodeDocument => State.ActiveDocument is { Origin: not "soul" } doc ? doc : State.OpenDocuments.LastOrDefault();

    private static string? ReadOnlyNote(NoeEditorDocument doc) =>
        doc.SourceLines is not null ? "Changed lines only" : IsBotFile(doc.Path) ? "Written by the bot" : null;

    private static bool IsBotFile(string path) =>
        path.StartsWith(LiveProjectFileService.BotFilesAlias + "/", StringComparison.Ordinal);

    private static string TabKey(NoeSidePaneTab tab) => tab.ToString().ToLowerInvariant();

    private void ToggleExpanded() => _expanded = !_expanded;

    private Task OpenTabAsync(string path) =>
        State.OpenDocuments.FirstOrDefault(d => d.Path == path) is { Origin: "chat" } snippet ? Show(snippet) : OpenFileAsync(path);

    private Task CloseFileAsync(string path) =>
        State.CloseDocument(path) is { Origin: "drive" } next ? OpenFileAsync(next.Path) : Task.CompletedTask;

    private Task Show(NoeEditorDocument doc)
    {
        State.OpenInEditor(doc);
        return Task.CompletedTask;
    }

    private void SelectTab(string key)
    {
        if (Enum.TryParse<NoeSidePaneTab>(key, ignoreCase: true, out var tab))
        {
            if (tab == NoeSidePaneTab.Terminal)
                _terminalMounted = true;
            State.OpenSidePane(tab);
        }
    }

    private Task OnTabPrewarmAsync(NoeSidePaneTab tab)
    {
        if (tab != NoeSidePaneTab.Terminal || _terminalWarmed || _disposed)
            return Task.CompletedTask;
        _terminalWarmed = true;
        return InvokeModuleVoidAsync("/js/noe-terminal.js", "warm");
    }

    private void ClosePane()
    {
        FocusBotRoot();
        State.CloseSidePane();
    }

    private void FocusBotRoot()
    {
        if (SelectedWorkerThreadId is not null && Nav is { } nav && State.FocusedProject is { } project)
            nav.NavigateTo($"/p/{project.Slug}");
    }

    protected override async Task OnParametersSetAsync()
    {
        await LoadDetailAsync();
        if (Tab == NoeSidePaneTab.Terminal)
            _terminalMounted = true;

        await EnsureInitialCodeFileAsync();
    }

    protected override async Task OnStateChangedAsync(NoeStateChange change)
    {
        if (change.Area == NoeStateArea.Navigation)
            await LoadDetailAsync();

        if (change.Area is NoeStateArea.Navigation or NoeStateArea.Editor)
            await EnsureInitialCodeFileAsync();
    }

    private async Task EnsureInitialCodeFileAsync()
    {
        if (!_disposed && Tab == NoeSidePaneTab.Code && _firstFileFor != State.ProjectScope && CodeDocument is null && Files is { Count: > 0 } files)
        {
            _firstFileFor = State.ProjectScope;
            // Prefer a changed source file over the alphabetically first project note.
            var changed = State.ChangedFiles.FirstOrDefault(f => files.Contains(f) && IsSource(f));
            await OpenFileAsync(changed ?? files.FirstOrDefault(IsSource) ?? files[0]);
        }

        static bool IsSource(string path) => NoeLanguages.FromPath(path) is not ("markdown" or "plaintext");
    }

    private async Task LoadDetailAsync()
    {
        if (State.FocusedProject is not { } project || _detailFor == project.BotThreadId)
            return;

        _detailFor = project.BotThreadId;
        _terminalMounted = Tab == NoeSidePaneTab.Terminal;
        (_files, _filesProblem) = (null, null);
        // Both ask the project's server, which may take a while to answer.
        await Task.WhenAll(LoadPaneAsync(project), LoadFilesAsync(project));
    }

    private async Task LoadPaneAsync(ProjectBotSummary project)
    {
        if (Optional<INoeRichProjectionReader>() is { } rich)
        {
            try
            {
                // The live reader loads whole documents, so keep it off the circuit's dispatcher.
                var detail = await Task.Run(() => rich.GetSidePaneDetailAsync(project.BotThreadId));
                if (_disposed || _detailFor != project.BotThreadId)
                    return;
                _detail = detail;
            }
            catch (Exception ex) when (ex is InvalidOperationException or KeyNotFoundException or IOException or System.Data.Common.DbException)
            {
                if (_disposed || _detailFor != project.BotThreadId)
                    return;
                _detail = null;
            }
            StateHasChanged();
        }
    }

    private async Task LoadFilesAsync(ProjectBotSummary project)
    {
        if (State.Viewer is { } viewer && Optional<INoeProjectFileService>() is { } files)
        {
            _loadingFiles = true;
            try
            {
                var paths = await files.ListFilesAsync(viewer, project.ProjectId);
                if (!_disposed && _detailFor == project.BotThreadId)
                    (_files, _filesProblem) = (paths.Paths, paths.Problem);
            }
            catch (Exception ex) when (ex is InvalidOperationException or IOException or UnauthorizedAccessException or System.Data.Common.DbException)
            {
                if (_detailFor == project.BotThreadId)
                    (_files, _filesProblem) = (null, null);
            }
            if (_disposed || _detailFor != project.BotThreadId)
                return;
            _loadingFiles = false;
            StateHasChanged();
        }
    }

    private async Task RefreshFilesAsync()
    {
        if (_refreshingFiles)
            return;
        _refreshingFiles = true;
        try
        {
            _detailFor = null;
            await LoadDetailAsync();
        }
        finally
        {
            _refreshingFiles = false;
        }
    }

    private async Task OpenFileAsync(string path, int? line = null)
    {
        var load = ++_fileLoad;
        var scope = State.ProjectScope;
        string? content = null;
        if (State.Viewer is { } viewer && State.FocusedProject is { } project && Optional<INoeProjectFileService>() is { } files)
        {
            try { content = await files.ReadFileAsync(viewer, project.ProjectId, path); }
            catch (ProjectUnavailableException ex)
            {
                // An empty editor would look like an empty file, and saving it would replace the real one.
                if (!_disposed && load == _fileLoad) State.ShowToast("warning", "File unavailable", ex.Message);
                return;
            }
        }
        if (_disposed || load != _fileLoad || scope != State.ProjectScope)
            return;
        if (content is null && IsBotFile(path))
        {
            State.ShowToast("warning", "Bot file unavailable", "Refresh the file list and try again.");
            return;
        }
        content ??= _detail?.DriveDocs.FirstOrDefault(d => d.Path == path)?.PreviewMarkdown;
        if (content is null && _detail?.DiffFiles.FirstOrDefault(d => d.Path == path) is { } diff)
        {
            // A diff is an excerpt, never a safe replacement for the full file.
            var lines = diff.Hunks.SelectMany(hunk => hunk.Lines.Where(l => l.Kind != '-')
                .Select(l => l.NewLine).Prepend(null)).Skip(1).ToArray();
            State.OpenInEditor(new NoeEditorDocument(path, NoeLanguages.FromPath(path),
                NoeDiffText.Reconstruct(diff).Modified.TrimEnd('\n'), "diff", lines));
            return;
        }
        content ??= string.Empty;
        State.OpenInEditor(new NoeEditorDocument(path, NoeLanguages.FromPath(path), content, "drive", Line: line));
    }

    private void CreateFile(string path)
    {
        if (IsBotFile(path))
            return;
        ++_fileLoad;
        _files = [.. Files.Append(path).Distinct(StringComparer.Ordinal).Order(StringComparer.Ordinal)];
        State.OpenInEditor(new NoeEditorDocument(path, NoeLanguages.FromPath(path), string.Empty, "drive"));
    }

    private async Task<bool> SaveFileAsync(string content)
    {
        if (_disposed || CodeDocument is not { } doc || ReadOnlyNote(doc) is not null)
            return false;
        if (State.Viewer is not { } viewer || State.FocusedProject is not { } project || Optional<INoeProjectFileService>() is not { } files)
        {
            State.ShowToast("warning", "File not saved", "File storage isn't enabled on this host.");
            return false;
        }

        bool ok;
        try { ok = await files.WriteFileAsync(viewer, project.ProjectId, doc.Path, content); }
        catch (ProjectUnavailableException ex)
        {
            State.ShowToast("error", "File not saved", ex.Message);
            return false;
        }
        if (_disposed || !ReferenceEquals(CodeDocument, doc))
            return false;
        State.ShowToast(ok ? "success" : "error", ok ? "Saved" : "Save failed", doc.Path);
        if (ok)
            State.OpenInEditor(doc with { Content = content, Line = null });
        return ok;
    }

    protected override ValueTask DisposeCoreAsync()
    {
        _disposed = true;
        return ValueTask.CompletedTask;
    }
}
