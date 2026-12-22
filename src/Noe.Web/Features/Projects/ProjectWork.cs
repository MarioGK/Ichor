using Noe.Web.Blazor.State;

namespace Noe.Web.Features.Projects;

/// <param name="Alias">The first part of every path in the repository.</param>
public sealed record ProjectFolder(string Alias, string Path, string DefaultBranch = "main", bool IsPrimary = false);

/// <summary>A repository that a server has.</summary>
public sealed record ProjectRepository(string Alias, string DefaultBranch, bool IsPrimary);

/// <summary>
/// What a person does with project files in the Files, Git and Search panels. It runs where the files are, on a server.
/// People can only name repositories by their alias, files by a checked path and worktrees by an id that Git reported.
/// </summary>
/// <param name="worktrees">The Git panel creates its worktrees here.</param>
public sealed partial class ProjectWork(IEnumerable<ProjectFolder> folders, string? worktrees = null)
{
    private readonly ProjectFolder[] _folders = [.. folders.Select(f => f with { Path = Real(f.Path) })];
    private readonly string? _worktrees = worktrees is null ? null : Real(worktrees);

    /// <param name="directory">The files of the thread, for its changes. The primary repository when null.</param>
    public async Task<object?> RunAsync(ProjectCall call, string? directory, CancellationToken ct) => call switch
    {
        { Operation: ProjectOperation.ListFiles } => ListFiles(ct),
        { Operation: ProjectOperation.ReadFile, Path: { } path } => await ReadFileAsync(path, ct),
        { Operation: ProjectOperation.WriteFile, Path: { } path, Text: { } text } => await WriteFileAsync(path, text, ct),
        { Operation: ProjectOperation.Search, Text: { } text } => await SearchAsync(text, ct),
        { Operation: ProjectOperation.Icon } => ReadIcon(ct),
        { Operation: ProjectOperation.Repositories } => await RepositoriesAsync(ct),
        { Operation: ProjectOperation.Status, Target: { } target } => await StatusAsync(target, ct),
        { Operation: ProjectOperation.FileDiff, Target: { } target, Path: { } path } => await FileDiffAsync(target, path, ct),
        { Operation: ProjectOperation.Branches, Target: { } target } => await BranchesAsync(target, ct),
        { Operation: ProjectOperation.Worktrees, Path: { } alias } => await WorktreesAsync(alias, ct),
        { Operation: ProjectOperation.Git, Action: { } action } => await GitAsync(action, ct),
        { Operation: ProjectOperation.Changes } => (directory ?? _folders.FirstOrDefault()?.Path) is { } changed ? await ChangesAsync(changed, ct) : null,
        { Operation: ProjectOperation.Origin, Path: { } alias } => await OriginAsync(alias, ct),
        { Operation: ProjectOperation.SkillDigest, Path: { } path } => _folders.FirstOrDefault() is { } first ? await SkillDigestAsync(first.Path, path, ct) : null,
        { Operation: ProjectOperation.Policy, Text: { } commit } => _folders.FirstOrDefault() is { } first ? await PolicyAsync(first.Path, commit, ct) : null,
        _ => throw new ArgumentException($"The action {call.Operation} is not complete.", nameof(call)),
    };

    /// <summary>Git reports paths without symbolic links, so the folders have to be known the same way. The folder may not exist yet.</summary>
    private static string Real(string path)
    {
        path = Path.TrimEndingDirectorySeparator(Path.GetFullPath(path));
        var real = Path.GetPathRoot(path)!;
        foreach (var part in path[real.Length..].Split(Path.DirectorySeparatorChar, StringSplitOptions.RemoveEmptyEntries))
        {
            real = Path.Combine(real, part);
            if (Directory.Exists(real) && Directory.ResolveLinkTarget(real, returnFinalTarget: true) is { } target) real = target.FullName;
        }
        return real;
    }

    private static string? Root(string path) => Directory.Exists(path) ? path : null;
}
