using Noe.Contracts.Agents;
using Noe.Git.Worktrees;
using Noe.Primitives;

namespace Noe.Agents.Stacks;

/// <summary>
/// Validation, normalization, readiness, and path-resolution helpers for <see cref="TaskFolderService"/>.
/// </summary>
internal static class TaskFolderValidator
{
    public static NoeError? ValidateProvisionRequest(TaskFolderProvisionRequest request)
    {
        if (request is null)
            return new NoeError(NoeErrorCode.ValidationFailed, "Provision request is required.");
        if (string.IsNullOrEmpty(request.WorkItemId.Value))
            return new NoeError(NoeErrorCode.ValidationFailed, "WorkItemId is required.");
        if (string.IsNullOrEmpty(request.WorkspaceId.Value))
            return new NoeError(NoeErrorCode.ValidationFailed, "WorkspaceId is required.");
        if (string.IsNullOrEmpty(request.SandboxId.Value))
            return new NoeError(NoeErrorCode.ValidationFailed, "SandboxId is required.");
        if (string.IsNullOrEmpty(request.OwnerThreadId.Value))
            return new NoeError(NoeErrorCode.ValidationFailed, "OwnerThreadId is required.");
        if (request.LeaseMode is not (LeaseMode.Read or LeaseMode.Write))
            return new NoeError(NoeErrorCode.ValidationFailed, "Unknown lease mode.");
        if (request.Repositories is null || request.Repositories.Count == 0)
            return new NoeError(NoeErrorCode.ValidationFailed, "At least one repository is required.");

        try
        {
            WorktreePath.RequireSegment(request.WorkItemId.Value, nameof(request.WorkItemId));
        }
        catch (ArgumentException ex)
        {
            return new NoeError(NoeErrorCode.ValidationFailed, ex.Message);
        }

        var seenProjects = new HashSet<ProjectId>();
        var seenSlugs = new HashSet<string>(StringComparer.Ordinal);
        var seenOrders = new HashSet<int>();

        foreach (var repo in request.Repositories)
        {
            if (repo is null)
                return new NoeError(NoeErrorCode.ValidationFailed, "Repository specification cannot be null.");
            if (string.IsNullOrEmpty(repo.ProjectId.Value))
                return new NoeError(NoeErrorCode.ValidationFailed, "ProjectId is required.");
            if (!seenProjects.Add(repo.ProjectId))
                return new NoeError(NoeErrorCode.ValidationFailed, $"Duplicate ProjectId '{repo.ProjectId.Value}' in task folder.");
            if (string.IsNullOrWhiteSpace(repo.RepositoryId))
                return new NoeError(NoeErrorCode.ValidationFailed, "RepositoryId is required.");
            if (string.IsNullOrWhiteSpace(repo.LocalRepositoryPath))
                return new NoeError(NoeErrorCode.ValidationFailed, "LocalRepositoryPath is required.");
            if (string.IsNullOrWhiteSpace(repo.Revision))
                return new NoeError(NoeErrorCode.ValidationFailed, "Revision is required.");
            if (repo.MergeOrder <= 0)
                return new NoeError(NoeErrorCode.ValidationFailed, $"MergeOrder for '{repo.RepoSlug}' must be positive.");
            if (!seenOrders.Add(repo.MergeOrder))
                return new NoeError(NoeErrorCode.ValidationFailed, $"Duplicate MergeOrder {repo.MergeOrder} in task folder.");

            try
            {
                var slug = WorktreePath.RequireSegment(repo.RepoSlug, nameof(repo.RepoSlug));
                if (!seenSlugs.Add(slug))
                    return new NoeError(NoeErrorCode.ValidationFailed, $"Duplicate repository slug '{slug}'.");
            }
            catch (ArgumentException ex)
            {
                return new NoeError(NoeErrorCode.ValidationFailed, ex.Message);
            }
        }

        return null;
    }

    public static NoeResult<TaskFolderDescriptor> ValidateAndNormalizeDescriptor(TaskFolderDescriptor descriptor)
    {
        if (descriptor is null)
            return NoeResult<TaskFolderDescriptor>.Failure(NoeErrorCode.ValidationFailed, "TaskFolderDescriptor is required.");
        if (string.IsNullOrEmpty(descriptor.WorkItemId.Value))
            return NoeResult<TaskFolderDescriptor>.Failure(NoeErrorCode.ValidationFailed, "WorkItemId is required.");
        if (string.IsNullOrEmpty(descriptor.WorkspaceId.Value))
            return NoeResult<TaskFolderDescriptor>.Failure(NoeErrorCode.ValidationFailed, "WorkspaceId is required.");
        if (string.IsNullOrEmpty(descriptor.SandboxId.Value))
            return NoeResult<TaskFolderDescriptor>.Failure(NoeErrorCode.ValidationFailed, "SandboxId is required.");
        if (string.IsNullOrWhiteSpace(descriptor.FolderPath))
            return NoeResult<TaskFolderDescriptor>.Failure(NoeErrorCode.ValidationFailed, "FolderPath is required.");
        if (string.IsNullOrEmpty(descriptor.CombinedLeaseId.Value))
            return NoeResult<TaskFolderDescriptor>.Failure(NoeErrorCode.ValidationFailed, "CombinedLeaseId is required.");
        if (descriptor.Repositories is null || descriptor.Repositories.Count == 0)
            return NoeResult<TaskFolderDescriptor>.Failure(NoeErrorCode.ValidationFailed, "Task folder must contain at least one repository.");

        var seenProjects = new HashSet<ProjectId>();
        var seenSlugs = new HashSet<string>(StringComparer.Ordinal);
        var seenOrders = new HashSet<int>();
        var normalizedEntries = new List<TaskFolderRepoEntry>(descriptor.Repositories.Count);

        foreach (var entry in descriptor.Repositories)
        {
            var err = ValidateRepoEntry(entry);
            if (err is not null)
                return NoeResult<TaskFolderDescriptor>.Failure(err);
            if (entry.IsMerged)
                return NoeResult<TaskFolderDescriptor>.Failure(StoredTaskFolder.UnconfirmedMerge);

            if (!seenProjects.Add(entry.ProjectId))
                return NoeResult<TaskFolderDescriptor>.Failure(NoeErrorCode.ValidationFailed, $"Duplicate ProjectId '{entry.ProjectId.Value}' in task folder.");

            var slug = entry.RelativePath.Trim();
            if (!seenSlugs.Add(slug))
                return NoeResult<TaskFolderDescriptor>.Failure(NoeErrorCode.ValidationFailed, $"Duplicate repository slug '{slug}' in task folder.");
            if (!seenOrders.Add(entry.MergeOrder))
                return NoeResult<TaskFolderDescriptor>.Failure(NoeErrorCode.ValidationFailed, $"Duplicate MergeOrder {entry.MergeOrder} in task folder.");

            normalizedEntries.Add(entry with
            {
                RepositoryId = entry.RepositoryId.Trim(),
                RelativePath = slug,
                WorktreeId = entry.WorktreeId.Trim()
            });
        }

        var orderedEntries = normalizedEntries
            .OrderBy(r => r.MergeOrder)
            .ThenBy(r => r.RelativePath, StringComparer.Ordinal)
            .ToArray();

        return NoeResult<TaskFolderDescriptor>.Success(descriptor with
        {
            FolderPath = descriptor.FolderPath.Trim(),
            Repositories = Array.AsReadOnly(orderedEntries)
        });
    }

    public static NoeError? ValidateRepoEntry(TaskFolderRepoEntry entry)
    {
        if (entry is null)
            return new NoeError(NoeErrorCode.ValidationFailed, "Repository entry cannot be null.");
        if (string.IsNullOrEmpty(entry.ProjectId.Value))
            return new NoeError(NoeErrorCode.ValidationFailed, "ProjectId is required.");
        if (string.IsNullOrWhiteSpace(entry.RepositoryId))
            return new NoeError(NoeErrorCode.ValidationFailed, "RepositoryId is required.");
        if (string.IsNullOrWhiteSpace(entry.WorktreeId))
            return new NoeError(NoeErrorCode.ValidationFailed, "WorktreeId is required.");
        if (entry.MergeOrder <= 0)
            return new NoeError(NoeErrorCode.ValidationFailed, $"MergeOrder must be positive (got {entry.MergeOrder}).");
        if (entry.PrNumber is <= 0)
            return new NoeError(NoeErrorCode.ValidationFailed, $"PrNumber must be positive when specified (got {entry.PrNumber}).");

        try
        {
            WorktreePath.RequireSegment(entry.RelativePath, nameof(entry.RelativePath));
        }
        catch (ArgumentException ex)
        {
            return new NoeError(NoeErrorCode.ValidationFailed, ex.Message);
        }

        return null;
    }

    public static bool IsReadyForMerge(TaskFolderRepoEntry repo, out string? reason)
    {
        if (repo.VerificationState != VerificationState.Verified)
        {
            reason = $"Verification state is '{repo.VerificationState}' (must be Verified).";
            return false;
        }
        if (repo.PrNumber is not > 0)
        {
            reason = "No open PR number is recorded for this repository.";
            return false;
        }
        if (repo.HeadSha is null || string.IsNullOrEmpty(repo.HeadSha.Value.Value))
        {
            reason = "HeadSha is missing for this repository PR.";
            return false;
        }
        if (repo.BaseSha is null || string.IsNullOrEmpty(repo.BaseSha.Value.Value))
        {
            reason = "BaseSha is missing for this repository PR.";
            return false;
        }
        if (repo.ActiveRoundKey is null || string.IsNullOrEmpty(repo.ActiveRoundKey.Value.Value))
        {
            reason = "ActiveRoundKey is missing for this repository PR.";
            return false;
        }

        reason = null;
        return true;
    }

    public static string ResolveWorktreePath(TaskFolderDescriptor folder, TaskFolderRepoEntry repo)
    {
        if (Path.IsPathFullyQualified(repo.WorktreeId))
            return WorktreePath.Canonicalize(repo.WorktreeId);

        return WorktreePath.Canonicalize(Path.Combine(folder.FolderPath, repo.RelativePath));
    }

    public static string ResolveBaseBranch(TaskFolderMergeRequest request, ProjectId projectId)
    {
        if (request.BaseBranchesByProject is not null &&
            request.BaseBranchesByProject.TryGetValue(projectId, out var branch) &&
            !string.IsNullOrWhiteSpace(branch))
        {
            return branch.Trim();
        }

        return string.IsNullOrWhiteSpace(request.DefaultBaseBranch) ? "main" : request.DefaultBaseBranch.Trim();
    }

    public static IReadOnlyList<TaskFolderRepoEntry> OrderByMergeOrder(IReadOnlyList<TaskFolderRepoEntry> repos)
    {
        if (repos.Count <= 1)
            return repos;

        var sorted = true;
        for (var i = 1; i < repos.Count; i++)
        {
            if (repos[i].MergeOrder < repos[i - 1].MergeOrder)
            {
                sorted = false;
                break;
            }
        }

        if (sorted)
            return repos;

        var copy = new TaskFolderRepoEntry[repos.Count];
        for (var i = 0; i < repos.Count; i++)
            copy[i] = repos[i];
        Array.Sort(copy, static (a, b) => a.MergeOrder.CompareTo(b.MergeOrder));
        return copy;
    }
}
