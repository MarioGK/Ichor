using System.Text.Json.Serialization;
using Noe.Primitives;

namespace Noe.Contracts.Policy;

public enum RunAsPolicy { Actor, BotDefault, ExplicitGrant }

/// <summary>A null actor denotes system activity. BotDefault uses workspace credentials.</summary>
public sealed record ActorAttribution(
    UserId? ActorUserId,
    UserId? RunAsUserId,
    [property: JsonRequired] RunAsPolicy RunAsPolicy,
    AuthorityTerm AuthorityTerm,
    GrantId? GrantId = null);

public sealed record NeedsYouClaimResult(
    RequestId RequestId,
    NeedsYouState State,
    long Version,
    UserId? ClaimedBy,
    DateTimeOffset? ClaimedAt,
    DateTimeOffset? ClaimExpiresAt);

public enum LearningProposalState { Open, Approved, Rejected, Superseded }

public sealed record DriveLearningProposal(
    string ProposalId,
    ProjectId ProjectId,
    string Path,
    long BaseVersion,
    string Patch,
    UserId ProposedByUserId,
    ThreadId? SourceThreadId,
    LearningProposalState State,
    UserId? DecidedBy = null,
    DateTimeOffset? DecidedAt = null);

public sealed record AuditLogEntry(
    string AuditId,
    WorkspaceId WorkspaceId,
    ActorAttribution Attribution,
    string Action,
    ResourceRef Target,
    Sha256Digest DetailsDigest,
    DateTimeOffset At);
