using Noe.Contracts.Events;
using Noe.Primitives;

namespace Noe.Contracts.Ui;

public enum PresenceState { Online, Away, Typing }

public enum TileHealth { Healthy, Warning, Critical, Info }

/// <summary>
/// Per-viewer identity and presentation context. Kept strictly separate from shared
/// viewer-independent fragment HTML so rendered output can be fanned out across viewers.
/// </summary>
public sealed record ViewerContext(
    UserId UserId,
    string DisplayName,
    string Handle,
    WorkspaceId WorkspaceId,
    WorkspaceRole Role,
    string? AvatarUrl = null,
    string Theme = "oled",
    bool StepUpActive = false);

public sealed record PresenceMember(
    UserId UserId,
    string DisplayName,
    string? AvatarUrl,
    PresenceState State,
    ProjectId? ProjectId = null,
    ThreadId? ThreadId = null,
    DateTimeOffset? TypingUntil = null,
    DateTimeOffset LastSeenAt = default);

public sealed record ShellProjection(
    WorkspaceId WorkspaceId,
    string WorkspaceName,
    long Revision,
    SidebarProjection Sidebar,
    int OpenNeedsYouCount,
    bool AuthorityHealthy,
    AuthorityMode AuthorityMode,
    IReadOnlyList<PresenceMember> OnlineMembers,
    string? BannerMessage = null);

public sealed record SidebarProjection(
    IReadOnlyList<ProjectBotSummary> Projects,
    IReadOnlyList<NeedsYouSummary> NeedsYou,
    int TotalWorkingThreads,
    int TotalFailedThreads,
    int ActiveSandboxCount,
    int SleepingSandboxCount,
    long Revision);

public sealed record ProjectBotSummary(
    ProjectId ProjectId,
    string Slug,
    string Name,
    string AccentColor,
    ThreadId BotThreadId,
    ThreadStatus Status,
    int ActiveSwarmCount,
    int OpenNeedsYouCount,
    int OpenPrCount,
    bool AutoMergeFrozen,
    long Revision,
    DateTimeOffset UpdatedAt);

public sealed record NeedsYouSummary(
    RequestId RequestId,
    ProjectId ProjectId,
    string ProjectSlug,
    ThreadId? ThreadId,
    NeedsYouKind Kind,
    NeedsYouState State,
    string Title,
    string Summary,
    bool Urgent,
    UserId? ClaimedByUserId,
    DateTimeOffset CreatedAt,
    DateTimeOffset? ExpiresAt = null,
    long Revision = 0,
    IReadOnlyList<string>? Options = null,
    string? SecretName = null);

public sealed record ChatPageProjection(
    ProjectId ProjectId,
    string ProjectSlug,
    ThreadId ThreadId,
    string Title,
    ThreadKind Kind,
    ThreadStatus Status,
    ThreadVisibility Visibility,
    OwnerEpoch OwnerEpoch,
    IReadOnlyList<MessageBlockProjection> Blocks,
    IReadOnlyList<CrewMemberSummary> Crew,
    IReadOnlyList<SwarmSummary> Swarms,
    PowSummary? LatestPow,
    SidePaneProjection? SidePane,
    long LastSeq,
    long Revision,
    bool HasMoreHistory);

public sealed record MessageBlockProjection(
    string BlockId,
    long Seq,
    string AuthorRole,
    string AuthorLabel,
    string ContentMarkdown,
    string? RenderedHtml,
    bool IsStreaming,
    bool IsAside,
    bool IsImmutable,
    DateTimeOffset CreatedAt,
    long Revision,
    string? AudioUrl = null,
    string? VoiceTier = null);

public sealed record CrewMemberSummary(
    ThreadId ThreadId,
    string Role,
    string DisplayLabel,
    string Model,
    ThreadStatus Status,
    int RunningSubagents,
    int CompletedSubagents,
    int FailedSubagents,
    DateTimeOffset UpdatedAt);

public sealed record SwarmSummary(
    string SwarmId,
    ThreadId ParentThreadId,
    string SpecialistRole,
    int Total,
    int Running,
    int Done,
    int Failed,
    long TokensUsed,
    decimal EstimatedCostUsd,
    DateTimeOffset UpdatedAt);

public sealed record PowSummary(
    PowId PowId,
    RoundKey RoundKey,
    int PrNumber,
    GitRevision HeadSha,
    VerificationState State,
    int PassedChecks,
    int TotalChecks,
    int OpenFindings,
    int CriticalFindings,
    bool ProtectedPathsTouched,
    bool MergeEligible,
    DateTimeOffset UpdatedAt);

public sealed record SidePaneProjection(
    string ActiveTab,
    string Title,
    PowSummary? Pow,
    IReadOnlyList<string> ChangedFiles,
    IReadOnlyList<CrewMemberSummary> Crew,
    long Revision);

public sealed record SandboxesPageProjection(
    IReadOnlyList<SandboxSummaryProjection> Sandboxes,
    decimal MonthlyEstimatedSpendUsd,
    decimal MonthlyBudgetUsd,
    int TotalActiveCount,
    int TotalSleepingCount,
    long Revision);

public sealed record SandboxSummaryProjection(
    SandboxId SandboxId,
    SandboxExternalId ExternalId,
    string Name,
    SandboxPoolType Pool,
    SandboxState State,
    GuestReadinessStage Readiness,
    int Vcpus,
    int MemoryGb,
    int DiskGb,
    string TrustGroup,
    int ActiveThreadCount,
    bool HasEvacuationBlock,
    DateTimeOffset? SleepScheduledAt,
    DateTimeOffset UpdatedAt);

public sealed record RecoverabilityTileProjection(
    string Key,
    string Title,
    string Value,
    string Detail,
    TileHealth Health,
    string? ActionLabel = null,
    string? ActionEndpoint = null,
    DateTimeOffset UpdatedAt = default);

public sealed record EventsPageProjection(
    ProjectId? ProjectId,
    IReadOnlyList<EventHandlerDescriptorSummary> Handlers,
    IReadOnlyList<RecentEventSummary> RecentEvents,
    int DeadLetterCount,
    int AutoDisabledCount,
    long Revision);

public sealed record EventHandlerDescriptorSummary(
    HandlerId HandlerId,
    HandlerVersionId VersionId,
    string Name,
    int Version,
    EventHandlerSource Source,
    EventHandlerStatus Status,
    bool TypeChecked,
    int ConsecutiveFailures,
    int RunsLastHour,
    DateTimeOffset UpdatedAt);

public sealed record RecentEventSummary(
    EventId EventId,
    string EventType,
    string Source,
    EventRouting Routing,
    string Summary,
    DateTimeOffset OccurredAt);

public sealed record SettingsPageProjection(
    WorkspaceId WorkspaceId,
    string WorkspaceName,
    AuthorityMode AuthorityMode,
    bool AutoMergeEnabled,
    bool AutoMergeFrozen,
    IReadOnlyList<string> DefaultProtectedPaths,
    string DefaultTheme,
    int ConnectedPeerCount,
    int ConfiguredProviderCount,
    int InstalledSkillCount,
    int ConfiguredMcpCount,
    long Revision);

public sealed record AnalyticsPageProjection(
    DateTimeOffset WindowStart,
    DateTimeOffset WindowEnd,
    int TotalRuns,
    int MergedPrCount,
    int AutoMergedPrCount,
    long TotalInputTokens,
    long TotalOutputTokens,
    decimal TotalEstimatedCostUsd,
    double MedianVerifyToMergeMinutes,
    IReadOnlyList<AnalyticsSeriesPoint> CostSeries,
    long Revision)
{
    public IReadOnlyList<AnalyticsModelUsage> ModelUsage { get; init; } = [];
}

public sealed record AnalyticsModelUsage(
    string Model, int UsageRecords, long InputTokens, long OutputTokens, long CachedInputTokens, decimal EstimatedCostUsd);

public sealed record AnalyticsSeriesPoint(string Label, decimal Value);

public sealed record AuditEntryProjection(
    string EntryId,
    WorkspaceId WorkspaceId,
    UserId? ActorUserId,
    string? RunAs,
    string Action,
    string TargetRef,
    string Outcome,
    AuthorityTerm AuthorityTerm,
    DateTimeOffset OccurredAt);

public sealed record ShareSnapshotProjection(
    ShareSnapshotId SnapshotId,
    WorkspaceId WorkspaceId,
    ProjectId ProjectId,
    ThreadId ThreadId,
    string Title,
    IReadOnlyList<MessageBlockProjection> Blocks,
    DateTimeOffset CreatedAt,
    DateTimeOffset? ExpiresAt,
    bool Revoked);

public sealed record CommandPaletteItem(
    string Id,
    string Label,
    string Category,
    string? Shortcut,
    string Href,
    string? CommandEndpoint = null,
    string? Icon = null);

/// <summary>Hierarchical node in the Project Bot -> Agents -> Child Threads tree.</summary>
public sealed record ProjectThreadTreeNode(
    ThreadId ThreadId,
    ThreadId? ParentThreadId,
    string Title,
    ThreadKind Kind,
    ThreadStatus Status,
    int Depth,
    string? WorkItemId,
    string? LiveStatusLine,
    IReadOnlyList<string> TargetRepoAliases,
    int MessageCount,
    DateTimeOffset UpdatedAt,
    IReadOnlyList<ProjectThreadTreeNode> Children);

/// <summary>Bot-rooted thread hierarchy for a single project (Bot -> Agents -> Child Threads).</summary>
public sealed record ProjectThreadTreeProjection(
    ProjectId ProjectId,
    string ProjectSlug,
    ThreadId BotThreadId,
    int AgentCount,
    int ActiveAgentCount,
    int TotalThreadCount,
    IReadOnlyList<ProjectThreadTreeNode> Roots);

/// <summary>Request to spawn an agent under the Project Bot or a child thread under an existing agent/thread.</summary>
public sealed record SpawnProjectThreadRequest(
    string Title,
    ThreadId? ParentThreadId = null,
    ThreadKind Kind = ThreadKind.Subagent,
    string? InitialPrompt = null);
