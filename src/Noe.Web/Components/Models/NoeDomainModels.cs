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

public sealed record NoeCrewMember(
    string Id,
    string Label,
    NoeSpecialistRole Role,
    NoeBotStatus Status,
    int ActiveCount = 1,
    decimal? CostUsd = null,
    string? Detail = null);

public sealed record NoeSwarmAgentSummary(
    string Id,
    string Label,
    NoeBotStatus Status,
    string? Model = null,
    long Tokens = 0);

public sealed record NoeSwarmModel(
    string Id,
    string ThreadKey,
    string Title,
    int DoneCount,
    int RunningCount,
    int FailedCount,
    int QueuedCount = 0,
    long TotalTokens = 0,
    decimal CostUsd = 0m,
    string? ModelLabel = null,
    IReadOnlyList<NoeSwarmAgentSummary>? Agents = null,
    string? InspectFragUrl = null,
    bool LiveSignals = true);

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

public sealed record NoeNeedsYouModel(
    string Id,
    NoeNeedsYouKind Kind,
    NoeNeedsYouState State,
    string Title,
    string Summary,
    string? ProjectLabel = null,
    string? AccentHex = null,
    bool IsUrgent = false,
    string? ClaimantLabel = null,
    string? ClaimantInitials = null,
    string? ClaimantAvatarUrl = null,
    string? ClaimActionUrl = null,
    string? ReleaseActionUrl = null,
    string? AnswerActionUrl = null,
    string? DismissActionUrl = null,
    string? AnswerPlaceholder = null,
    string? SecretInputName = null,
    string? SecretHint = null,
    string? CreatedLabel = null,
    string? ContextHref = null,
    string? ContextFragUrl = null,
    bool TriageBar = false,
    int? TriageIndex = null,
    int? TriageTotal = null,
    string? TriageNextFragUrl = null,
    string? TriagePrevFragUrl = null);

public sealed record NoePresenceModel(
    IReadOnlyList<NoeAvatarItem> Viewers,
    string? Label = null,
    int MaxVisible = 4);

public sealed record NoeRecoverabilityTileModel(
    string Id,
    string Title,
    string Value,
    NoeRecoverabilityState State,
    string? Meta = null,
    IReadOnlyList<string>? BlockingReasons = null,
    string? ReconcileActionUrl = null,
    string? ReconcileLabel = null,
    string? ResolveActionUrl = null,
    string? ResolveLabel = null,
    string? DetailsHref = null,
    string? DetailsFragUrl = null,
    IReadOnlyList<double>? TrendPoints = null);
