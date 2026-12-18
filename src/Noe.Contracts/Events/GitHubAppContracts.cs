using Noe.Primitives;

namespace Noe.Contracts.Events;

public enum GitHubMergeMethod { Merge, Squash, Rebase }

public enum GitHubCollaboratorPermission { None, Read, Triage, Write, Maintain, Admin }

public sealed record GitHubPullRequestState(
    string Repository,
    int PrNumber,
    string HeadSha,
    string BaseSha,
    string BaseRef,
    string State,
    bool IsDraft,
    bool? Mergeable = null,
    string? MergeStateStatus = null,
    string? MergeCommitSha = null);

public sealed record GitHubCheckRun(
    long Id,
    string Name,
    string HeadSha,
    string Status,
    string? Conclusion = null,
    string? ExternalId = null,
    string? DetailsUrl = null);

public sealed record GitHubCheckRunUpsert(
    string Repository,
    string Name,
    string HeadSha,
    string ExternalId,
    string Status,
    string? Conclusion = null,
    string? Title = null,
    string? Summary = null);

public sealed record GitHubMergeRequest(
    string Repository,
    int PrNumber,
    string ExpectedHeadSha,
    GitHubMergeMethod Method,
    string? CommitTitle = null,
    string? CommitMessage = null,
    EffectId? EffectId = null);

public sealed record GitHubMergeResult(
    bool Merged,
    string? MergeCommitSha = null,
    string? ErrorMessage = null,
    bool ShaMismatch = false,
    bool Conflict = false);

public sealed record GitHubBranchProtection(
    string Repository,
    string Branch,
    bool Protected,
    bool StrictUpToDate,
    bool UsesMergeQueue,
    IReadOnlyList<string> RequiredStatusChecks,
    int RequiredApprovingReviewCount);

public sealed record GitHubFailedDelivery(
    string DeliveryId,
    string EventName,
    int StatusCode,
    DateTimeOffset DeliveredAt,
    bool Redeliverable);
