using Noe.Contracts.Agents;
using Noe.Primitives;

namespace Noe.Agents.Drive;

/// <summary>
/// Options controlling Drive CAS behavior, owner approval gating (§8.4), and nested <c>AGENTS.md</c> loading.
/// </summary>
public sealed class DriveStoreOptions
{
    public const int DefaultMaxAgentsFileBytes = 64 * 1024;
    public const int DefaultMaxAgentsTotalBytes = 128 * 1024;

    /// <summary>
    /// When <c>true</c> (default), shared Drive learning proposals in workspaces with more than one member
    /// remain pending until a workspace owner approves them.
    /// </summary>
    public bool DriveLearningRequiresOwnerApproval { get; set; } = true;

    public int NestedAgentsMaxFileBytes { get; set; } = DefaultMaxAgentsFileBytes;
    public int NestedAgentsMaxTotalBytes { get; set; } = DefaultMaxAgentsTotalBytes;
    public bool IncludeAgentsOverride { get; set; } = true;
}

/// <summary>
/// Immutable revision record retained for every Drive write and conflict copy.
/// </summary>
public sealed record DriveRevisionRecord(
    ProjectId ProjectId,
    string Path,
    DriveDocumentKind Kind,
    long Version,
    Sha256Digest ContentDigest,
    string Content,
    long? BaseVersion,
    bool IsPrivate,
    UserId? OwnerUserId,
    UserId UpdatedByUserId,
    DateTimeOffset UpdatedAtUtc,
    RequestId RequestId);

/// <summary>
/// Visible conflict record emitted when a Drive CAS write loses to a concurrent update.
/// </summary>
public sealed record DriveConflictRecord(
    RequestId ConflictId,
    ProjectId ProjectId,
    string OriginalPath,
    string ConflictCopyPath,
    long ExpectedVersion,
    long WinningVersion,
    Sha256Digest WinningDigest,
    Sha256Digest LosingDigest,
    UserId ActorUserId,
    DateTimeOffset CreatedAtUtc,
    RequestId RequestId);

/// <summary>
/// Resolves workspace membership, roles, and local repository roots for a project.
/// </summary>
public interface IProjectWorkspaceContext
{
    ValueTask<int> GetMemberCountAsync(ProjectId projectId, CancellationToken ct);
    ValueTask<WorkspaceRole?> GetMemberRoleAsync(ProjectId projectId, UserId userId, CancellationToken ct);
    string? GetRepositoryRoot(ProjectId projectId);
}

/// <summary>
/// Thread-safe in-memory <see cref="IProjectWorkspaceContext"/> default for tests and standalone wiring.
/// </summary>
public sealed class InMemoryProjectWorkspaceContext : IProjectWorkspaceContext
{
    private readonly Lock _gate = new();
    private readonly Dictionary<ProjectId, string> _repoRoots = [];
    private readonly Dictionary<ProjectId, Dictionary<UserId, WorkspaceRole>> _members = [];

    public void SetRepositoryRoot(ProjectId projectId, string repositoryRoot)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(repositoryRoot);
        lock (_gate)
        {
            _repoRoots[projectId] = Path.GetFullPath(repositoryRoot);
        }
    }

    public void SetMemberRole(ProjectId projectId, UserId userId, WorkspaceRole role)
    {
        lock (_gate)
        {
            if (!_members.TryGetValue(projectId, out var roles))
            {
                roles = [];
                _members[projectId] = roles;
            }

            roles[userId] = role;
        }
    }

    public void RemoveMember(ProjectId projectId, UserId userId)
    {
        lock (_gate)
        {
            if (_members.TryGetValue(projectId, out var roles))
                roles.Remove(userId);
        }
    }

    public ValueTask<int> GetMemberCountAsync(ProjectId projectId, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        lock (_gate)
        {
            return ValueTask.FromResult(_members.TryGetValue(projectId, out var roles) ? roles.Count : 0);
        }
    }

    public ValueTask<WorkspaceRole?> GetMemberRoleAsync(ProjectId projectId, UserId userId, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        lock (_gate)
        {
            if (_members.TryGetValue(projectId, out var roles) && roles.TryGetValue(userId, out var role))
                return ValueTask.FromResult<WorkspaceRole?>(role);

            return ValueTask.FromResult<WorkspaceRole?>(null);
        }
    }

    public string? GetRepositoryRoot(ProjectId projectId)
    {
        lock (_gate)
        {
            return _repoRoots.GetValueOrDefault(projectId);
        }
    }
}
