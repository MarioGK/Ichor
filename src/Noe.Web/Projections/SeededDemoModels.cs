using Noe.Contracts.Events;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Components.Models;

namespace Noe.Web.Projections;

public static class SeededIds
{
    public static WorkspaceId Workspace { get; } = new("ws-karaziaki-lab");

    public static UserId UserMario { get; } = new("usr-mario");
    public static UserId UserElena { get; } = new("usr-elena");
    public static UserId UserKai { get; } = new("usr-kai");

    public static ProjectId ProjectNoe { get; } = new("prj-noe");
    public static ProjectId ProjectTerrascale { get; } = new("prj-terrascale-core");
    public static ProjectId ProjectEdgeProxy { get; } = new("prj-edge-proxy");

    public static ThreadId ThreadNoeBot { get; } = new("thr-noe-bot");
    public static ThreadId ThreadNoeSettled { get; } = new("thr-noe-settled-01");
    public static ThreadId ThreadTerrascaleBot { get; } = new("thr-terrascale-bot");
    public static ThreadId ThreadEdgeProxyBot { get; } = new("thr-edge-proxy-bot");

    public static RequestId NeedsYouOpenDecision { get; } = new("req-noe-auth-freeze");
    public static RequestId NeedsYouClaimedElena { get; } = new("req-noe-protected-path");
    public static RequestId NeedsYouTerrascaleApproval { get; } = new("req-terra-schema-gate");

    public static SandboxId SandboxUs01 { get; } = new("sbx-us-01");
    public static SandboxId SandboxEuVm02 { get; } = new("sbx-eu-vm-02");
    public static SandboxId SandboxPub03 { get; } = new("sbx-pub-03");

    public static FindingId FindingOpen { get; } = new("fnd-sse-flush-timeout");
    public static FindingId FindingResolved { get; } = new("fnd-cursor-null-guard");

    public static ShareSnapshotId DemoShareSnapshot { get; } = new("shr-noe-demo-snapshot");
}

public interface ISeededDemoMutator
{
    long CurrentRevision { get; }

    MessageBlockProjection AppendMessage(
        ProjectId projectId,
        ThreadId threadId,
        string authorRole,
        string authorLabel,
        string contentMarkdown,
        bool isAside = false,
        string? runAs = null);

    bool TryClaimNeedsYou(
        RequestId requestId,
        UserId claimant,
        out NeedsYouSummary? updated,
        out string? error);

    bool TryReleaseNeedsYou(
        RequestId requestId,
        UserId actor,
        out NeedsYouSummary? updated,
        out string? error);

    bool TryAnswerNeedsYou(
        RequestId requestId,
        UserId actor,
        string answerText,
        out NeedsYouSummary? updated,
        out string? error);

    /// <summary>
    /// Moves an open (or the actor's claimed) request to <see cref="NeedsYouState.Dismissed"/> without recording any
    /// answer text; resolved requests and requests claimed by someone else are refused.
    /// </summary>
    bool DismissNeedsYou(
        RequestId requestId,
        UserId actor,
        out NeedsYouSummary? updated,
        out string? error);

    bool TryTriageFinding(
        FindingId findingId,
        FindingTriage triage,
        UserId actor,
        out SeededReviewFinding? updated);

    bool TryToggleSandboxSleep(
        SandboxId sandboxId,
        out SandboxSummaryProjection? updated);

    SeededShareLinkMetadata CreateShareLink(
        ProjectId projectId,
        ThreadId threadId,
        string title,
        UserId createdBy,
        TimeSpan? ttl = null);

    bool RevokeShareLink(ShareSnapshotId snapshotId);

    string SetDefaultTheme(string theme);

    bool ReconcileTile(string tileKey, out RecoverabilityTileProjection? updated);
}

public sealed record SeededMessageMeta(
    string BlockId,
    string? RunAs = null,
    NoeSpecialistRole? Specialist = null,
    string? DeliveryState = null,
    int ReplyCount = 0,
    string? AuthorInitials = null);

public sealed record SeededSwarmDetail(
    string SwarmId,
    string Title,
    int QueuedCount,
    string ModelLabel,
    IReadOnlyList<NoeSwarmAgentSummary> Agents);

public sealed record SeededPowDetail(
    PowId PowId,
    string Title,
    string BaseSha,
    int FilesChanged,
    int Additions,
    int Deletions,
    string EnvironmentDigest,
    string PrUrl,
    string StackLabel,
    int StackIndex,
    int StackTotal,
    IReadOnlyList<NoeCheckResult> Facts,
    IReadOnlyList<string> Claims);

public sealed record SeededNeedsYouMeta(
    RequestId RequestId,
    string? ClaimantLabel,
    string? ClaimantInitials,
    string? AnswerText = null);

public sealed record SeededWakeMeta(
    string SandboxName,
    string StageLabel,
    int MedianWakeSeconds,
    int ElapsedSeconds,
    bool IsWaking,
    SandboxId? SandboxId = null);

public sealed record SeededThreadNavProjection(
    ProjectId ProjectId,
    ThreadId ThreadId,
    string Title,
    ThreadStatus Status,
    ThreadVisibility Visibility,
    int UnreadCount,
    bool NeedsYou,
    string Group);

public sealed record SeededChatEnrichment(
    ThreadId ThreadId,
    string AccentHex,
    string? StackLabel,
    int StackIndex,
    int StackTotal,
    string? TypingLabel,
    SeededWakeMeta? Wake,
    IReadOnlyDictionary<string, SeededMessageMeta> MessageMeta,
    IReadOnlyDictionary<string, SeededSwarmDetail> SwarmDetails,
    SeededPowDetail? PowDetail,
    IReadOnlyList<NeedsYouSummary> NeedsYouItems);

public sealed record SeededReviewFinding(
    FindingId FindingId,
    string FilePath,
    int LineNumber,
    FindingSeverity Severity,
    FindingTriage Triage,
    string Title,
    string Body,
    string AuthorLabel,
    DateTimeOffset UpdatedAt);

public sealed record SeededDiffLine(
    char Kind,
    int? OldLine,
    int? NewLine,
    string Text);

public sealed record SeededDiffHunk(
    string Header,
    IReadOnlyList<SeededDiffLine> Lines);

public sealed record SeededDiffFile(
    string Path,
    int Additions,
    int Deletions,
    IReadOnlyList<SeededDiffHunk> Hunks,
    IReadOnlyList<SeededReviewFinding> Findings);

public sealed record SeededDriveDocument(
    string Path,
    string Title,
    int Version,
    Sha256Digest Digest,
    string LastEditor,
    bool HasConflictCopy,
    DateTimeOffset UpdatedAt,
    string PreviewMarkdown);

public sealed record SeededPullRequestItem(
    int Number,
    string Title,
    string Branch,
    string BaseBranch,
    int StackIndex,
    int StackTotal,
    VerificationState Verification,
    int OpenFindings,
    bool MergeEligible,
    string StatusLabel,
    string Url);

public sealed record SeededLibraryPage(
    string PageId,
    string Title,
    string AuthorLabel,
    DateTimeOffset UpdatedAt,
    string Summary);

public sealed record SeededTerminalSession(
    string PtyId,
    SandboxId SandboxId,
    string SandboxName,
    string Shell,
    string WorkingDirectory,
    bool ReadOnly,
    string LeaseHolder);

public sealed record SeededPreviewEnvironment(
    string PreviewId,
    string Label,
    string Url,
    string Status,
    string CommitShortSha);

public sealed record SeededSubagentDetail(
    string SubagentId,
    string Label,
    NoeSpecialistRole Role,
    string Model,
    ThreadStatus Status,
    long Tokens,
    decimal CostUsd,
    string CurrentTask);

public sealed record SeededThreadLogEntry(
    long Seq,
    string Kind,
    string Summary,
    DateTimeOffset OccurredAt);

public sealed record SeededSidePaneDetail(
    ThreadId ThreadId,
    IReadOnlyList<SeededThreadLogEntry> Logs,
    IReadOnlyList<SeededSubagentDetail> Subagents,
    IReadOnlyList<SeededDiffFile> DiffFiles,
    SeededTerminalSession? Terminal,
    IReadOnlyList<SeededDriveDocument> DriveDocs,
    IReadOnlyList<SeededLibraryPage> LibraryPages,
    IReadOnlyList<SeededPullRequestItem> PullRequests,
    IReadOnlyList<SeededPreviewEnvironment> Previews);

public sealed record SeededMeshPeer(
    PeerId PeerId,
    string Name,
    NodeRole Role,
    AuthorityMode AuthorityMode,
    bool IsOnline,
    string MeshAddress,
    string SyncAgeLabel,
    bool IsAuthority,
    string Version);

public sealed record SeededSandboxCostBreakdown(
    decimal ComputeUsd,
    decimal DiskUsd,
    decimal SnapshotUsd,
    decimal DiskAndSnapshotRatePerGbMonth,
    int TotalDiskGb,
    decimal MonthlyBudgetUsd);

public sealed record SeededWebhookDelivery(
    WebhookId WebhookId,
    string Provider,
    string DeliveryId,
    string EventName,
    int StatusCode,
    bool SignatureVerified,
    long ContentLengthBytes,
    string Summary,
    DateTimeOffset ReceivedAt);

public sealed record SeededEventHandlerDetail(
    HandlerId HandlerId,
    HandlerVersionId VersionId,
    string FileName,
    string Name,
    int Version,
    EventHandlerSource Source,
    EventHandlerStatus Status,
    IReadOnlyList<string> Capabilities,
    IReadOnlyList<EventFilter> Filters,
    int RunsLastHour,
    int ConsecutiveFailures,
    string Description);

public sealed record SeededDebuggerFilterTrace(
    string Pointer,
    string ActualValue,
    bool Matched);

public sealed record SeededDebuggerCallTrace(
    string StepKey,
    string ItemKey,
    CallIdentity CallIdentity,
    Sha256Digest StoredValidationDigest,
    string ValidationStatus,
    string Operation,
    string ResultSummary);

public sealed record SeededEventReplayTrace(
    HandlerRunId RunId,
    string HandlerName,
    int HandlerVersion,
    string DeliveryId,
    bool DryRun,
    EventRouting Routing,
    string CoalesceBucket,
    IReadOnlyList<SeededDebuggerFilterTrace> FilterTrace,
    IReadOnlyList<SeededDebuggerCallTrace> Calls,
    IReadOnlyList<string> Diagnostics);

public sealed record SeededSecretMetadata(
    SecretId SecretId,
    string Name,
    SecretScope Scope,
    VaultKeyId KeyId,
    int Version,
    int RotatedDaysAgo,
    string LastUsedBy);

public sealed record SeededMcpServerItem(
    McpServerId ServerId,
    string Name,
    string Transport,
    int ToolCount,
    bool Enabled,
    IReadOnlyDictionary<string, bool> HarnessCompatibility);

public sealed record SeededSkillItem(
    SkillId SkillId,
    string Name,
    string Origin,
    string ShortDigest,
    string Version,
    IReadOnlyList<string> Permissions,
    bool BuiltInOverride);

public sealed record SeededWorkspaceMember(
    UserId UserId,
    string DisplayName,
    string Handle,
    WorkspaceRole Role,
    PresenceState Presence,
    DateTimeOffset LastActiveAt);

public sealed record SeededWorkspaceInvite(
    string InviteId,
    string HandleOrEmail,
    WorkspaceRole Role,
    string CreatedBy,
    DateTimeOffset ExpiresAt);

public sealed record SeededShareLinkMetadata(
    ShareSnapshotId SnapshotId,
    string Title,
    ProjectId ProjectId,
    ThreadId ThreadId,
    string HmacPrefix,
    string PublicPath,
    string CreatedBy,
    DateTimeOffset CreatedAt,
    DateTimeOffset? ExpiresAt,
    bool Revoked);

public sealed record SeededWorkspaceDetail(
    IReadOnlyList<SeededSecretMetadata> Secrets,
    IReadOnlyList<SeededMcpServerItem> McpServers,
    IReadOnlyList<SeededSkillItem> Skills,
    IReadOnlyList<SeededWorkspaceMember> Members,
    IReadOnlyList<SeededWorkspaceInvite> Invites,
    IReadOnlyList<SeededShareLinkMetadata> ShareLinks,
    IReadOnlyList<string> PolicyRules);

public sealed record SeededModelCostBreakdown(
    string Model,
    long InputTokens,
    long CachedInputTokens,
    long OutputTokens,
    double CacheHitPercent,
    decimal EstimatedCostUsd);

public sealed record SeededAnalyticsDetail(
    IReadOnlyList<SeededModelCostBreakdown> ByModel,
    IReadOnlyList<AnalyticsSeriesPoint> CacheHitSeries,
    IReadOnlyList<AnalyticsSeriesPoint> TokenSeries,
    decimal CostPerMergedPrUsd,
    double SwaPrimingSavingsPercent);
