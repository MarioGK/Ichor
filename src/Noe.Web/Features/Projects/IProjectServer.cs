using Noe.Primitives;
using Noe.Web.Blazor.State;

namespace Noe.Web.Features.Projects;

public enum ProjectOperation
{
    ListFiles, ReadFile, WriteFile, Search, Icon, Repositories, Status, FileDiff, Branches, Worktrees, Git, Changes, Origin, SkillDigest, Policy,
}

/// <summary>One action of a person on the files of a project. Whoever sends it has checked that the person may do it.</summary>
/// <param name="Path">A file as <c>alias/path</c>, a changed file, a repository, or a folder.</param>
/// <param name="Text">The new content, the words to search, or a commit.</param>
public sealed record ProjectCall(ProjectOperation Operation, string? Path = null, string? Text = null)
{
    public NoeGitTarget? Target { get; init; }

    public NoeGitActionRequest? Action { get; init; }

    /// <summary>A project that publishes itself has one worktree for each thread. Others ignore it.</summary>
    public ThreadId? Thread { get; init; }

    public bool Writes => Operation is ProjectOperation.WriteFile or ProjectOperation.Git;
}

/// <summary>
/// Runs actions on the server that has the project's files. This host has no project files: it signs people in, checks what
/// they may do and keeps the history.
/// </summary>
public interface IProjectServer
{
    /// <summary>Null when the server found nothing, for example a file that does not exist.</summary>
    /// <exception cref="ProjectUnavailableException">No server can do it now. The message is written for the person.</exception>
    Task<T?> CallAsync<T>(WorkspaceId workspace, ProjectId project, ProjectCall call, CancellationToken ct);

    /// <summary>The project has files, or repositories that a server can bring.</summary>
    bool HasFiles(WorkspaceId workspace, ProjectId project);
}

public sealed class ProjectUnavailableException(string message, Exception? inner = null) : InvalidOperationException(message, inner);
