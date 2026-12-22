namespace Noe.Web.Components.Models;

public sealed record NoeMessageModel(
    string Id,
    string BlockId,
    NoeMessageKind Kind,
    string AuthorLabel,
    string? AuthorInitials = null,
    string? AuthorAvatarUrl = null,
    string? AuthorAccentHex = null,
    string? RunAs = null,
    string? TimestampLabel = null,
    DateTimeOffset? Timestamp = null,
    string? BodyText = null,
    string? Markdown = null,
    bool IsStreaming = false,
    string? TailText = null,
    string? DeliveryState = null,
    NoeSpecialistRole? Specialist = null,
    string? ReplyHref = null,
    string? ReplyFragUrl = null,
    int ReplyCount = 0,
    bool ShowActions = true);

public sealed record NoeSwarmAgentSummary(
    string Id,
    string Label,
    NoeBotStatus Status,
    string? Model = null,
    long Tokens = 0);

public sealed record NoeCheckResult(
    string Name,
    NoeCheckOutcome Outcome,
    TimeSpan? Duration = null,
    string? Digest = null,
    string? DetailsUrl = null);

public sealed record NoePowModel(
    string RoundId,
    string Title,
    NoeVerificationState State,
    string HeadSha,
    string BaseSha,
    IReadOnlyList<NoeCheckResult> Facts,
    IReadOnlyList<string>? Claims = null,
    int FilesChanged = 0,
    int Additions = 0,
    int Deletions = 0,
    string? EnvironmentDigest = null,
    string? DiffFragUrl = null,
    string? PrUrl = null,
    string? MergeActionUrl = null,
    string? VerifiedAtLabel = null);
