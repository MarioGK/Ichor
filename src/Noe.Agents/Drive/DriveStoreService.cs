using Noe.Abstractions.Agents;
using Noe.Contracts.Agents;
using Noe.Primitives;

namespace Noe.Agents.Drive;

/// <summary>
/// Thread-safe version-CAS Drive store (<c>R-CAS</c>) with immutable revision history, visible conflict copies
/// (never silent overwrites), strict per-user private note isolation, owner-gated Drive learning proposals (§8.4),
/// and nested sticky <c>AGENTS.md</c> loading.
/// </summary>
public sealed class DriveStoreService : IDriveStore
{
    private readonly DriveStoreOptions _options;
    private readonly IProjectWorkspaceContext _workspaceContext;
    private readonly NestedAgentsLoader _agentsLoader;
    private readonly TimeProvider _timeProvider;

    private readonly Lock _gate = new();
    private readonly Dictionary<DocumentKey, DriveDocument> _documents = [];
    private readonly Dictionary<DocumentKey, List<DriveRevisionRecord>> _revisions = [];
    private readonly Dictionary<ProjectId, List<DriveConflictRecord>> _conflicts = [];
    private readonly Dictionary<RequestId, DriveLearningProposal> _proposals = [];

    public DriveStoreService(
        DriveStoreOptions? options = null,
        IProjectWorkspaceContext? workspaceContext = null,
        NestedAgentsLoader? agentsLoader = null,
        TimeProvider? timeProvider = null)
    {
        _options = options ?? new DriveStoreOptions();
        _workspaceContext = workspaceContext ?? new InMemoryProjectWorkspaceContext();
        _agentsLoader = agentsLoader ?? new NestedAgentsLoader(
            _options.NestedAgentsMaxFileBytes,
            _options.NestedAgentsMaxTotalBytes,
            _options.IncludeAgentsOverride);
        _timeProvider = timeProvider ?? TimeProvider.System;
    }

    public Task<DriveDocument?> ReadAsync(ProjectId projectId, string path, UserId? viewerUserId, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        if (!DrivePathValidator.TryValidate(path, out var normalized, out _))
            return Task.FromResult<DriveDocument?>(null);

        lock (_gate)
        {
            // Private documents owned by the viewer take precedence only for that owner.
            if (viewerUserId is { } viewer &&
                _documents.TryGetValue(DocumentKey.Private(projectId, normalized, viewer), out var privateDoc))
            {
                return Task.FromResult<DriveDocument?>(privateDoc);
            }

            if (_documents.TryGetValue(DocumentKey.Shared(projectId, normalized), out var sharedDoc))
                return Task.FromResult<DriveDocument?>(sharedDoc);

            return Task.FromResult<DriveDocument?>(null);
        }
    }

    public Task<IReadOnlyList<DriveDocument>> ListAsync(
        ProjectId projectId,
        string? pathPrefix,
        UserId? viewerUserId,
        CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        var prefix = string.IsNullOrEmpty(pathPrefix) ? null : pathPrefix;

        lock (_gate)
        {
            IReadOnlyList<DriveDocument> docs = _documents.Values
                .Where(d => d.ProjectId == projectId)
                .Where(d => !d.IsPrivate || (viewerUserId is { } viewer && d.OwnerUserId == viewer))
                .Where(d => prefix is null || d.Path.StartsWith(prefix, StringComparison.Ordinal))
                .OrderBy(d => d.Path, StringComparer.Ordinal)
                .ThenBy(d => d.IsPrivate ? 1 : 0)
                .ToArray();

            return Task.FromResult(docs);
        }
    }

    public Task<NoeResult<DriveWriteOutcome>> WriteAsync(DriveWriteRequest request, CancellationToken ct) =>
        Task.FromResult(Write(request, ct));

    private NoeResult<DriveWriteOutcome> Write(DriveWriteRequest request, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        ArgumentNullException.ThrowIfNull(request);

        if (!DrivePathValidator.TryValidate(request.Path, out var normalized, out var pathError))
            return NoeResult<DriveWriteOutcome>.Failure(pathError!);

        if (request.IsPrivate)
        {
            if (request.OwnerUserId is null)
            {
                return NoeResult<DriveWriteOutcome>.Failure(
                    NoeErrorCode.ValidationFailed,
                    "Private Drive documents must specify OwnerUserId.");
            }

            if (request.OwnerUserId.Value != request.ActorUserId)
            {
                return NoeResult<DriveWriteOutcome>.Failure(
                    NoeErrorCode.PolicyDenied,
                    "Private Drive notes can only be written by their owner.");
            }
        }

        var key = request.IsPrivate
            ? DocumentKey.Private(request.ProjectId, normalized, request.OwnerUserId!.Value)
            : DocumentKey.Shared(request.ProjectId, normalized);

        var now = _timeProvider.GetUtcNow();
        var contentDigest = Sha256Digest.Compute(request.Content);

        lock (_gate)
        {
            _documents.TryGetValue(key, out var existing);

            // Prevent overwriting a private document belonging to a different user even under any unexpected path.
            if (existing is not null && existing.IsPrivate && existing.OwnerUserId != request.ActorUserId)
            {
                return NoeResult<DriveWriteOutcome>.Failure(
                    NoeErrorCode.PolicyDenied,
                    "Cannot modify another user's private Drive document.");
            }

            var currentVersion = existing?.Version ?? 0;
            var matches = request.ExpectedVersion == currentVersion;

            if (matches)
            {
                var nextVersion = checked(currentVersion + 1);
                var updated = new DriveDocument(
                    request.ProjectId,
                    normalized,
                    request.Kind,
                    nextVersion,
                    contentDigest,
                    request.Content,
                    request.IsPrivate,
                    request.OwnerUserId,
                    request.ActorUserId,
                    now);

                _documents[key] = updated;
                AppendRevision(key, updated, currentVersion == 0 ? null : currentVersion, request.RequestId);

                return NoeResult<DriveWriteOutcome>.Success(DriveWriteOutcome.Applied(updated));
            }

            // Version mismatch: never silently overwrite or lose data.
            if (!request.CreateConflictCopyOnMismatch)
            {
                return NoeResult<DriveWriteOutcome>.Failure(
                    NoeErrorCode.Conflict,
                    $"Drive CAS mismatch for '{normalized}': expected version {request.ExpectedVersion}, current version is {currentVersion}.");
            }

            var conflictPath = AllocateUniqueConflictPath(request, normalized, now);
            if (!DrivePathValidator.TryValidate(conflictPath, out _, out var conflictError))
                return NoeResult<DriveWriteOutcome>.Failure(conflictError!);

            var conflictKey = request.IsPrivate
                ? DocumentKey.Private(request.ProjectId, conflictPath, request.OwnerUserId!.Value)
                : DocumentKey.Shared(request.ProjectId, conflictPath);

            var winningDigest = existing?.ContentDigest ?? Sha256Digest.Compute(string.Empty);
            var conflictDoc = new DriveDocument(
                request.ProjectId,
                conflictPath,
                request.Kind,
                version: 1,
                contentDigest,
                request.Content,
                request.IsPrivate,
                request.OwnerUserId,
                request.ActorUserId,
                now,
                conflictOfPath: normalized,
                baseVersion: request.ExpectedVersion);

            _documents[conflictKey] = conflictDoc;
            AppendRevision(conflictKey, conflictDoc, request.ExpectedVersion, request.RequestId);

            if (!_conflicts.TryGetValue(request.ProjectId, out var conflictList))
            {
                conflictList = [];
                _conflicts[request.ProjectId] = conflictList;
            }

            conflictList.Add(new DriveConflictRecord(
                RequestId.New(),
                request.ProjectId,
                normalized,
                conflictPath,
                request.ExpectedVersion,
                currentVersion,
                winningDigest,
                contentDigest,
                request.ActorUserId,
                now,
                request.RequestId));

            return NoeResult<DriveWriteOutcome>.Success(
                DriveWriteOutcome.ConflictCopy(conflictDoc, currentVersion, winningDigest));
        }
    }

    public Task<IReadOnlyList<DriveDocument>> GetRevisionsAsync(
        ProjectId projectId,
        string path,
        UserId? viewerUserId,
        CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        if (!DrivePathValidator.TryValidate(path, out var normalized, out _))
            return Task.FromResult<IReadOnlyList<DriveDocument>>([]);

        lock (_gate)
        {
            List<DriveRevisionRecord>? history = null;
            if (viewerUserId is { } viewer &&
                _revisions.TryGetValue(DocumentKey.Private(projectId, normalized, viewer), out var privateHistory))
            {
                history = privateHistory;
            }
            else if (_revisions.TryGetValue(DocumentKey.Shared(projectId, normalized), out var sharedHistory))
            {
                history = sharedHistory;
            }

            if (history is null || history.Count == 0)
                return Task.FromResult<IReadOnlyList<DriveDocument>>([]);

            IReadOnlyList<DriveDocument> docs = history
                .Select(r => new DriveDocument(
                    r.ProjectId,
                    r.Path,
                    r.Kind,
                    r.Version,
                    r.ContentDigest,
                    r.Content,
                    r.IsPrivate,
                    r.OwnerUserId,
                    r.UpdatedByUserId,
                    r.UpdatedAtUtc,
                    baseVersion: r.BaseVersion))
                .ToArray();

            return Task.FromResult(docs);
        }
    }

    /// <summary>
    /// Returns full immutable <see cref="DriveRevisionRecord"/> entries for a document.
    /// </summary>
    public Task<IReadOnlyList<DriveRevisionRecord>> GetRevisionHistoryAsync(
        ProjectId projectId,
        string path,
        UserId? viewerUserId,
        CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        if (!DrivePathValidator.TryValidate(path, out var normalized, out _))
            return Task.FromResult<IReadOnlyList<DriveRevisionRecord>>([]);

        lock (_gate)
        {
            if (viewerUserId is { } viewer &&
                _revisions.TryGetValue(DocumentKey.Private(projectId, normalized, viewer), out var privateHistory))
            {
                return Task.FromResult<IReadOnlyList<DriveRevisionRecord>>(privateHistory.ToArray());
            }

            if (_revisions.TryGetValue(DocumentKey.Shared(projectId, normalized), out var sharedHistory))
                return Task.FromResult<IReadOnlyList<DriveRevisionRecord>>(sharedHistory.ToArray());

            return Task.FromResult<IReadOnlyList<DriveRevisionRecord>>([]);
        }
    }

    public Task<IReadOnlyList<DriveConflictRecord>> GetConflictsAsync(
        ProjectId projectId,
        string? originalPath = null,
        CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        lock (_gate)
        {
            if (!_conflicts.TryGetValue(projectId, out var list) || list.Count == 0)
                return Task.FromResult<IReadOnlyList<DriveConflictRecord>>([]);

            IReadOnlyList<DriveConflictRecord> result = originalPath is null
                ? list.ToArray()
                : list.Where(c => string.Equals(c.OriginalPath, originalPath, StringComparison.Ordinal)).ToArray();
            return Task.FromResult(result);
        }
    }

    public Task<IReadOnlyList<NestedAgentsDocument>> LoadNestedAgentsAsync(
        ProjectId projectId,
        string touchedFilePath,
        CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        var repoRoot = _workspaceContext.GetRepositoryRoot(projectId);
        if (string.IsNullOrWhiteSpace(repoRoot))
            return Task.FromResult<IReadOnlyList<NestedAgentsDocument>>([]);

        return Task.FromResult(_agentsLoader.Load(repoRoot, touchedFilePath));
    }

    public async Task<NoeResult<DriveLearningProposal>> ProposeLearningAsync(
        DriveLearningProposal proposal,
        CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        ArgumentNullException.ThrowIfNull(proposal);

        if (!DrivePathValidator.TryValidate(proposal.TargetPath, out var normalized, out var pathError))
            return NoeResult<DriveLearningProposal>.Failure(pathError!);

        var memberCount = await _workspaceContext.GetMemberCountAsync(proposal.ProjectId, ct);
        var proposerRole = await _workspaceContext.GetMemberRoleAsync(proposal.ProjectId, proposal.ProposedByUserId, ct);

        var requiresApproval = memberCount > 1
            && _options.DriveLearningRequiresOwnerApproval
            && proposerRole != WorkspaceRole.Owner;

        var now = _timeProvider.GetUtcNow();
        var stored = proposal with
        {
            TargetPath = normalized,
            Kind = NeedsYouKind.LearningProposal,
            State = NeedsYouState.Open,
            CreatedAtUtc = proposal.CreatedAtUtc == default ? now : proposal.CreatedAtUtc.ToUniversalTime(),
            DecidedByUserId = null,
            DecidedAtUtc = null,
        };

        if (requiresApproval)
        {
            lock (_gate)
            {
                if (!_proposals.TryAdd(stored.ProposalId, stored))
                {
                    return NoeResult<DriveLearningProposal>.Failure(
                        NoeErrorCode.IdempotencyConflict,
                        $"Learning proposal '{stored.ProposalId.Value}' already exists.");
                }
            }

            return NoeResult<DriveLearningProposal>.Success(stored);
        }

        // Single-member workspace, approval gate disabled, or owner edit:
        // reserve proposal ID and apply atomically under _gate so retries return IdempotencyConflict.
        lock (_gate)
        {
            if (!_proposals.TryAdd(stored.ProposalId, stored))
            {
                return NoeResult<DriveLearningProposal>.Failure(
                    NoeErrorCode.IdempotencyConflict,
                    $"Learning proposal '{stored.ProposalId.Value}' already exists.");
            }

            NoeResult<DriveWriteOutcome> writeResult;
            try
            {
                writeResult = Write(
                    new DriveWriteRequest(
                        stored.ProjectId,
                        stored.TargetPath,
                        stored.TargetKind,
                        stored.BaseVersion,
                        stored.ProposedContent,
                        isPrivate: false,
                        ownerUserId: null,
                        stored.ProposedByUserId,
                        stored.ProposalId,
                        createConflictCopyOnMismatch: true),
                    ct);
            }
            catch
            {
                _proposals.Remove(stored.ProposalId);
                throw;
            }

            if (!writeResult.IsSuccess)
            {
                _proposals.Remove(stored.ProposalId);
                return NoeResult<DriveLearningProposal>.Failure(writeResult.Error);
            }

            var applied = stored with
            {
                State = NeedsYouState.Answered,
                DecidedByUserId = stored.ProposedByUserId,
                DecidedAtUtc = now,
            };

            _proposals[applied.ProposalId] = applied;
            return NoeResult<DriveLearningProposal>.Success(applied);
        }
    }

    public Task<NoeResult<DriveWriteOutcome>> ApproveLearningProposalAsync(
        RequestId proposalId,
        UserId approverUserId,
        CancellationToken ct = default) =>
        DecideLearningProposalAsync(proposalId, approved: true, approverUserId, ct);

    public async Task<NoeResult<DriveWriteOutcome>> DecideLearningProposalAsync(
        RequestId proposalId,
        bool approved,
        UserId approverUserId,
        CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();

        DriveLearningProposal? proposal;
        lock (_gate)
        {
            _proposals.TryGetValue(proposalId, out proposal);
        }

        if (proposal is null)
            return NoeResult<DriveWriteOutcome>.Failure(NoeErrorCode.NotFound, $"Learning proposal '{proposalId.Value}' not found.");

        if (proposal.State != NeedsYouState.Open)
        {
            return NoeResult<DriveWriteOutcome>.Failure(
                NoeErrorCode.Conflict,
                $"Learning proposal '{proposalId.Value}' is already in state '{proposal.State}'.");
        }

        var memberCount = await _workspaceContext.GetMemberCountAsync(proposal.ProjectId, ct);
        var approverRole = await _workspaceContext.GetMemberRoleAsync(proposal.ProjectId, approverUserId, ct);

        if (memberCount > 1 && _options.DriveLearningRequiresOwnerApproval && approverRole != WorkspaceRole.Owner)
        {
            return NoeResult<DriveWriteOutcome>.Failure(
                NoeErrorCode.PolicyDenied,
                "Only a workspace owner may approve or reject Drive learning proposals.");
        }

        var now = _timeProvider.GetUtcNow();

        if (!approved)
        {
            lock (_gate)
            {
                if (_proposals.TryGetValue(proposalId, out var current) && current.State != NeedsYouState.Open)
                {
                    return NoeResult<DriveWriteOutcome>.Failure(
                        NoeErrorCode.Conflict,
                        $"Learning proposal '{proposalId.Value}' is already in state '{current.State}'.");
                }

                _proposals[proposalId] = proposal with
                {
                    State = NeedsYouState.Dismissed,
                    DecidedByUserId = approverUserId,
                    DecidedAtUtc = now,
                };

                var existing = _documents.GetValueOrDefault(DocumentKey.Shared(proposal.ProjectId, proposal.TargetPath))
                    ?? new DriveDocument(
                        proposal.ProjectId,
                        proposal.TargetPath,
                        proposal.TargetKind,
                        version: 0,
                        Sha256Digest.Compute(string.Empty),
                        content: string.Empty,
                        isPrivate: false,
                        ownerUserId: null,
                        approverUserId,
                        now);

                return NoeResult<DriveWriteOutcome>.Success(DriveWriteOutcome.Applied(existing));
            }
        }

        // Write and decide under the same reentrant lock. A failed or cancelled write leaves the
        // proposal open, and concurrent approvers cannot see an answer before its document exists.
        lock (_gate)
        {
            if (!_proposals.TryGetValue(proposalId, out var current) || current.State != NeedsYouState.Open)
            {
                return NoeResult<DriveWriteOutcome>.Failure(
                    NoeErrorCode.Conflict,
                    $"Learning proposal '{proposalId.Value}' is already decided.");
            }

            var result = Write(new DriveWriteRequest(
                current.ProjectId, current.TargetPath, current.TargetKind, current.BaseVersion,
                current.ProposedContent, isPrivate: false, ownerUserId: null, approverUserId,
                current.ProposalId, createConflictCopyOnMismatch: true), ct);
            if (result.IsSuccess)
            {
                _proposals[proposalId] = current with
                {
                    State = NeedsYouState.Answered,
                    DecidedByUserId = approverUserId,
                    DecidedAtUtc = now,
                };
            }

            return result;
        }
    }

    public Task<DriveLearningProposal?> GetLearningProposalAsync(RequestId proposalId, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        lock (_gate)
        {
            return Task.FromResult(_proposals.GetValueOrDefault(proposalId));
        }
    }

    public Task<IReadOnlyList<DriveLearningProposal>> ListLearningProposalsAsync(
        ProjectId projectId,
        NeedsYouState? state = null,
        CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        lock (_gate)
        {
            IReadOnlyList<DriveLearningProposal> items = _proposals.Values
                .Where(p => p.ProjectId == projectId && (state is null || p.State == state.Value))
                .OrderBy(p => p.CreatedAtUtc)
                .ThenBy(p => p.ProposalId.Value, StringComparer.Ordinal)
                .ToArray();
            return Task.FromResult(items);
        }
    }

    private void AppendRevision(DocumentKey key, DriveDocument document, long? baseVersion, RequestId requestId)
    {
        if (!_revisions.TryGetValue(key, out var list))
        {
            list = [];
            _revisions[key] = list;
        }

        list.Add(new DriveRevisionRecord(
            document.ProjectId,
            document.Path,
            document.Kind,
            document.Version,
            document.ContentDigest,
            document.Content,
            baseVersion,
            document.IsPrivate,
            document.OwnerUserId,
            document.UpdatedByUserId,
            document.UpdatedAtUtc,
            requestId));
    }

    private string AllocateUniqueConflictPath(DriveWriteRequest request, string normalizedPath, DateTimeOffset now)
    {
        var disambiguator = 0;
        while (true)
        {
            var candidate = DrivePathValidator.BuildConflictCopyPath(
                normalizedPath,
                request.ActorUserId,
                request.ExpectedVersion,
                now,
                disambiguator);

            var key = request.IsPrivate
                ? DocumentKey.Private(request.ProjectId, candidate, request.OwnerUserId!.Value)
                : DocumentKey.Shared(request.ProjectId, candidate);

            if (!_documents.ContainsKey(key))
                return candidate;

            disambiguator++;
        }
    }

    private readonly record struct DocumentKey(ProjectId ProjectId, string Path, UserId? OwnerUserId)
    {
        public static DocumentKey Shared(ProjectId projectId, string path) => new(projectId, path, null);
        public static DocumentKey Private(ProjectId projectId, string path, UserId ownerUserId) => new(projectId, path, ownerUserId);
    }
}
