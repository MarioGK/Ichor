using System.Text.Json.Serialization;
using Noe.Contracts.Sandboxes;
using Noe.Primitives;

namespace Noe.Host.Cli.Domain;

/// <summary>Stable process exit codes for Noe domain CLI commands.</summary>
public static class DomainCliExitCodes
{
    public const int Success = 0;
    public const int Failure = 1;
    public const int InvalidArguments = 2;
}

/// <summary>Outcome category mapped to CLI exit codes.</summary>
public enum DomainCliOutcome
{
    Success,
    OperationalFailure,
    InvalidArguments,
    PolicyRejected,
    NotConfigured,
}

public sealed record DomainCliError(string Code, string Message, DomainCliOutcome Outcome)
{
    public int ExitCode => Outcome switch
    {
        DomainCliOutcome.Success => DomainCliExitCodes.Success,
        DomainCliOutcome.OperationalFailure => DomainCliExitCodes.Failure,
        DomainCliOutcome.InvalidArguments => DomainCliExitCodes.InvalidArguments,
        DomainCliOutcome.PolicyRejected => DomainCliExitCodes.InvalidArguments,
        DomainCliOutcome.NotConfigured => DomainCliExitCodes.InvalidArguments,
        _ => DomainCliExitCodes.Failure,
    };
}

public sealed class DomainCliResult<T>
{
    private readonly T? _value;

    private DomainCliResult(T value) => _value = value;

    private DomainCliResult(DomainCliError error) => Error = error;

    public bool IsSuccess => Error is null;

    public DomainCliError? Error { get; }

    public T Value => IsSuccess ? _value! : throw new InvalidOperationException(Error!.Message);

    public int ExitCode => Error?.ExitCode ?? DomainCliExitCodes.Success;

    public static DomainCliResult<T> Ok(T value) => new(value);

    public static DomainCliResult<T> Fail(string code, string message) =>
        new(new DomainCliError(code, message, DomainCliOutcome.OperationalFailure));

    public static DomainCliResult<T> Invalid(string code, string message) =>
        new(new DomainCliError(code, message, DomainCliOutcome.InvalidArguments));

    public static DomainCliResult<T> PolicyDenied(string code, string message) =>
        new(new DomainCliError(code, message, DomainCliOutcome.PolicyRejected));

    public static DomainCliResult<T> NotConfigured(string serviceName) =>
        new(new DomainCliError(
            "service.not_configured",
            $"Runtime service '{serviceName}' is not mounted in this host context.",
            DomainCliOutcome.NotConfigured));
}

public sealed record DomainCliErrorPayload(string Error, string Message, int ExitCode);

// ---------------------------------------------------------------------------
// 1. project
// ---------------------------------------------------------------------------

public sealed record ProjectSummary(
    string ProjectId,
    string Slug,
    string Name,
    string Repository,
    string WorkspaceId,
    string DefaultBranch,
    string Accent,
    bool Archived,
    DateTimeOffset CreatedAtUtc);

public sealed record ProjectAddRequest(
    string Repo,
    string Slug,
    string? Name,
    string? Accent,
    string? Workspace = null);

public sealed record ProjectArchiveResult(
    string Slug,
    bool Archived,
    string Message);

// ---------------------------------------------------------------------------
// 2. secret (metadata ONLY — never secret values!)
// ---------------------------------------------------------------------------

public sealed record SecretMetadataView(
    string SecretId,
    string Name,
    string Scope,
    string? ScopeId,
    long Version,
    string KeyId,
    DateTimeOffset UpdatedAtUtc);

public sealed record SecretWriteConfirmation(
    string SecretId,
    string Name,
    string Scope,
    string? ScopeId,
    long Version,
    string KeyId,
    DateTimeOffset UpdatedAtUtc,
    string Notice = "Secret value stored encrypted and buffer zeroed; value is never echoed.")
{
    public override string ToString() =>
        $"SecretWriteConfirmation {{ Name = {Name}, Scope = {Scope}, Version = {Version}, KeyId = {KeyId} }}";
}

public sealed record SecretDeleteResult(
    string Name,
    string Scope,
    bool Deleted);

public sealed record SecretRotateResult(
    string NewKeyId,
    int OverlapHours,
    string Message);

public sealed record SecretGrantView(
    string GrantId,
    string SandboxId,
    string SecretName,
    string Scope,
    DateTimeOffset ExpiresAtUtc,
    bool Revoked);

public sealed record SecretGrantRevokeResult(
    string GrantId,
    bool Revoked,
    string Message);

// ---------------------------------------------------------------------------
// 3. mcp
// ---------------------------------------------------------------------------

public sealed record McpServerView(
    string ServerId,
    string Name,
    string Transport,
    string Target,
    string Scope,
    string? ScopeId);

public sealed record McpAddRequest(
    string Name,
    string Transport,
    string Target,
    string Scope);

public sealed record McpRemoveResult(
    string Name,
    bool Removed);

public sealed record McpHarnessCompatibilityView(
    string Harness,
    string StdioStatus,
    string HttpStatus,
    string SseStatus,
    string InjectionMechanism,
    string DiscoveryMode,
    string ElicitationSupport,
    bool SupportsOAuth,
    bool RequiresReadinessCheck);

// ---------------------------------------------------------------------------
// 4. skill
// ---------------------------------------------------------------------------

public sealed record SkillView(
    string SkillId,
    string Name,
    string Origin,
    string Digest,
    string Status,
    IReadOnlyList<string> Permissions,
    string? ProjectId = null,
    string? Revision = null);

public sealed record SkillInstallRequest(
    string Source,
    bool ApproveShadowing);

public sealed record SkillApproveRequest(
    string SkillId,
    string Sha256);

public sealed record SkillRevokeResult(
    string SkillId,
    bool Revoked,
    string Message);

public sealed record SkillVerifyEntry(
    string SkillId,
    string Name,
    string Digest,
    bool Valid,
    string? Issue = null);

public sealed record SkillVerifyReport(
    bool AllValid,
    int CheckedCount,
    int FailedCount,
    IReadOnlyList<SkillVerifyEntry> Entries);

// ---------------------------------------------------------------------------
// 5. sandbox
// ---------------------------------------------------------------------------

public sealed record SandboxView(
    string SandboxId,
    string ExternalId,
    string PoolName,
    string RuntimeType,
    string Region,
    string Shape,
    int DiskGb,
    string State,
    bool AutoSleep,
    bool AutoWake,
    int? AutoDeleteSeconds,
    DateTimeOffset UpdatedAtUtc);

public sealed record SandboxCreateCliRequest(
    string Pool,
    int DiskGb,
    WorkspaceId? WorkspaceId = null);

public sealed record SandboxCreateCliResult(
    string SandboxId,
    string ExternalId,
    string PoolName,
    string RuntimeType,
    int DiskGb,
    decimal DiskRateUsdPerGbMonth,
    decimal EstimatedMonthlyDiskUsd,
    string State,
    bool AutoSleep,
    bool AutoWake,
    int? AutoDeleteSeconds,
    string CostEstimateDisplay)
{
    public const decimal DiskRateUsdPerGbMonthValue = SandboxDefaults.DiskUsdPerGbMonth;
}

public sealed record SandboxActionResult(
    string SandboxId,
    string Action,
    string State,
    string Message,
    bool RequiresEvacuationReceipt = false,
    string? EvacuationReceiptId = null);

public sealed record SandboxBudgetView(
    DateTimeOffset PeriodStartUtc,
    DateTimeOffset PeriodEndUtc,
    decimal MonthlyBudgetUsd,
    int SoftCapPercent,
    int DispatchCapPercent,
    decimal DiskUsdPerGbMonth,
    decimal SnapshotUsdPerGbMonth,
    decimal TotalAccruedUsd,
    decimal ActiveReservedUsd,
    decimal ProjectedUsd,
    decimal RemainingDispatchBudgetUsd,
    string State);

// ---------------------------------------------------------------------------
// 6. image
// ---------------------------------------------------------------------------

public sealed record ImageSnapshotView(
    string SnapshotId,
    string SourceSandboxExternalId,
    string Mode,
    string RuntimeType,
    string Region,
    int DiskGb,
    long StoredBytes,
    decimal EstimatedMonthlyStorageUsd,
    string StampDigest,
    bool CredentialFreeVerified,
    DateTimeOffset CreatedAtUtc);

public sealed record ImageBuildRequest(
    string Variant,
    bool DryRun);

public sealed record ImageBuildResult(
    string Variant,
    bool DryRun,
    string BuilderModeEnv,
    bool CredentialFree,
    string? SnapshotId,
    string Message);

public sealed record ImagePromoteResult(
    string SnapshotId,
    bool Promoted,
    string Message);

public sealed record ImageLockVerifyResult(
    bool Valid,
    string LockPath,
    string Message,
    IReadOnlyList<string> Issues);

// ---------------------------------------------------------------------------
// 7. events (ZERO user-cron!)
// ---------------------------------------------------------------------------

public sealed record EventCatalogView(
    string CustomPrefix,
    IReadOnlyList<string> SystemEvents,
    string PolicyNote);

public sealed record EventHandlerView(
    string HandlerId,
    string Name,
    string ProjectId,
    IReadOnlyList<string> SubscribedEventTypes,
    bool Enabled,
    int FailureCount);

public sealed record EventEmitRequest(
    string EventType,
    string? PayloadJson);

public sealed record EventEmitResult(
    string EventId,
    string EventType,
    string Routing,
    bool Accepted,
    string Message);

public sealed record EventReplayResult(
    string EventId,
    bool DryRun,
    int MatchedHandlers,
    string Message);

public sealed record EventRunView(
    string RunId,
    string EventId,
    string HandlerId,
    string EventType,
    string Status,
    DateTimeOffset StartedAtUtc,
    DateTimeOffset? CompletedAtUtc,
    string? Error);

// ---------------------------------------------------------------------------
// 8. ledger
// ---------------------------------------------------------------------------

public sealed record LedgerEffectView(
    string EffectId,
    string IntentKey,
    string EffectKind,
    string State,
    long PlannedTerm,
    long? DispatchedTerm,
    int Attempts,
    string ProjectId,
    string CorrelationId,
    string? FailureReason,
    string? ReceiptJson,
    DateTimeOffset CreatedAtUtc,
    DateTimeOffset UpdatedAtUtc);

public sealed record LedgerResolveRequest(
    string EffectId,
    string Outcome,
    string Reason);

public sealed record LedgerResolveResult(
    string EffectId,
    string PreviousState,
    string NewState,
    string Outcome,
    string Reason);

// ---------------------------------------------------------------------------
// 9. workspace
// ---------------------------------------------------------------------------

public sealed record WorkspaceView(
    string WorkspaceId,
    string Name,
    string OwnerUserId,
    string DefaultAccent,
    DateTimeOffset CreatedAtUtc);

public sealed record WorkspaceMemberView(
    string WorkspaceId,
    string UserId,
    string Role,
    string? InvitedBy,
    DateTimeOffset JoinedAtUtc,
    DateTimeOffset? RemovedAtUtc);

public sealed record WorkspaceInviteResult(
    string InviteId,
    string WorkspaceId,
    string Role,
    int TtlHours,
    DateTimeOffset ExpiresAtUtc,
    string Token,
    bool RequiresStepUp,
    string Notice)
{
    public override string ToString() =>
        $"WorkspaceInviteResult {{ InviteId = {InviteId}, WorkspaceId = {WorkspaceId}, Role = {Role}, ExpiresAtUtc = {ExpiresAtUtc:O}, RequiresStepUp = {RequiresStepUp} }}";
}

public sealed record WorkspaceMemberRevokeResult(
    string UserId,
    bool Revoked,
    string Message);

// ---------------------------------------------------------------------------
// 10. share
// ---------------------------------------------------------------------------

public sealed record ShareSnapshotView(
    string ShareId,
    string WorkspaceId,
    string Kind,
    string SourceRef,
    bool PublicRoute,
    long ViewCount,
    DateTimeOffset? ExpiresAtUtc,
    DateTimeOffset? RevokedAtUtc);

public sealed record ShareCreateResult(
    string ShareId,
    string ThreadId,
    string SharePath,
    int ExpiresDays,
    DateTimeOffset ExpiresAtUtc,
    bool PublicRoute,
    string CacheControlHeader,
    string Notice)
{
    public override string ToString() =>
        $"ShareCreateResult {{ ShareId = {ShareId}, ThreadId = {ThreadId}, ExpiresAtUtc = {ExpiresAtUtc:O}, PublicRoute = {PublicRoute} }}";
}

public sealed record ShareRevokeResult(
    string ShareId,
    bool Revoked,
    string Message);

// ---------------------------------------------------------------------------
// Source-generated JSON context (zero reflection!)
// ---------------------------------------------------------------------------

[JsonSourceGenerationOptions(
    PropertyNamingPolicy = JsonKnownNamingPolicy.CamelCase,
    DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
    WriteIndented = true)]
[JsonSerializable(typeof(DomainCliErrorPayload))]
[JsonSerializable(typeof(ProjectSummary))]
[JsonSerializable(typeof(IReadOnlyList<ProjectSummary>))]
[JsonSerializable(typeof(ProjectArchiveResult))]
[JsonSerializable(typeof(SecretMetadataView))]
[JsonSerializable(typeof(IReadOnlyList<SecretMetadataView>))]
[JsonSerializable(typeof(SecretWriteConfirmation))]
[JsonSerializable(typeof(SecretDeleteResult))]
[JsonSerializable(typeof(SecretRotateResult))]
[JsonSerializable(typeof(SecretGrantView))]
[JsonSerializable(typeof(IReadOnlyList<SecretGrantView>))]
[JsonSerializable(typeof(SecretGrantRevokeResult))]
[JsonSerializable(typeof(McpServerView))]
[JsonSerializable(typeof(IReadOnlyList<McpServerView>))]
[JsonSerializable(typeof(McpRemoveResult))]
[JsonSerializable(typeof(McpHarnessCompatibilityView))]
[JsonSerializable(typeof(IReadOnlyList<McpHarnessCompatibilityView>))]
[JsonSerializable(typeof(SkillView))]
[JsonSerializable(typeof(IReadOnlyList<SkillView>))]
[JsonSerializable(typeof(SkillRevokeResult))]
[JsonSerializable(typeof(SkillVerifyEntry))]
[JsonSerializable(typeof(SkillVerifyReport))]
[JsonSerializable(typeof(SandboxView))]
[JsonSerializable(typeof(IReadOnlyList<SandboxView>))]
[JsonSerializable(typeof(SandboxCreateCliResult))]
[JsonSerializable(typeof(SandboxActionResult))]
[JsonSerializable(typeof(SandboxBudgetView))]
[JsonSerializable(typeof(ImageSnapshotView))]
[JsonSerializable(typeof(IReadOnlyList<ImageSnapshotView>))]
[JsonSerializable(typeof(ImageBuildResult))]
[JsonSerializable(typeof(ImagePromoteResult))]
[JsonSerializable(typeof(ImageLockVerifyResult))]
[JsonSerializable(typeof(EventCatalogView))]
[JsonSerializable(typeof(EventHandlerView))]
[JsonSerializable(typeof(IReadOnlyList<EventHandlerView>))]
[JsonSerializable(typeof(EventEmitResult))]
[JsonSerializable(typeof(EventReplayResult))]
[JsonSerializable(typeof(EventRunView))]
[JsonSerializable(typeof(IReadOnlyList<EventRunView>))]
[JsonSerializable(typeof(LedgerEffectView))]
[JsonSerializable(typeof(IReadOnlyList<LedgerEffectView>))]
[JsonSerializable(typeof(LedgerResolveResult))]
[JsonSerializable(typeof(WorkspaceView))]
[JsonSerializable(typeof(IReadOnlyList<WorkspaceView>))]
[JsonSerializable(typeof(WorkspaceMemberView))]
[JsonSerializable(typeof(IReadOnlyList<WorkspaceMemberView>))]
[JsonSerializable(typeof(WorkspaceInviteResult))]
[JsonSerializable(typeof(WorkspaceMemberRevokeResult))]
[JsonSerializable(typeof(ShareSnapshotView))]
[JsonSerializable(typeof(IReadOnlyList<ShareSnapshotView>))]
[JsonSerializable(typeof(ShareCreateResult))]
[JsonSerializable(typeof(ShareRevokeResult))]
public sealed partial class DomainCliJsonContext : JsonSerializerContext;
