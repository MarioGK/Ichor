using System.Text.Json.Serialization;

namespace Noe.Host.Cli;

// ---------------------------------------------------------------------------
// Source-generated JSON output DTOs (Native AOT safe, zero reflection)
// ---------------------------------------------------------------------------

public sealed record TeamsAndWorkboardCliErrorOutput(string Error, string Message, int ExitCode);

public sealed record TeamCliSummary(
    string TeamId,
    string Name,
    string Role,
    int MemberCount,
    int ProjectCount,
    int SubscriptionCount,
    string? DefaultProviderKey,
    string? DefaultModelId,
    bool IsCurrent);

public sealed record TeamModelOptionCliOutput(
    string ProviderKey,
    string ModelId,
    string DisplayName,
    bool Enabled,
    bool IsDefault,
    bool SupportsAudioInput,
    bool IsCodingDefault,
    bool IsCompactionDefault);

public sealed record TeamSubscriptionCliOutput(
    string SubscriptionId,
    string ProviderKey,
    string ProviderType,
    string DisplayName,
    string Kind,
    string? ApiBaseUrl,
    string? DefaultModelId,
    bool HasCredential,
    string? MaskedHint,
    bool Enabled,
    IReadOnlyList<TeamModelOptionCliOutput> Models,
    long Revision,
    DateTimeOffset CreatedAtUtc,
    DateTimeOffset UpdatedAtUtc);

public sealed record TeamModelCatalogCliOutput(
    string TeamId,
    string TeamName,
    string? DefaultProviderKey,
    string? DefaultModelId,
    string? DefaultCodingModelId,
    string? DefaultCompactionModelId,
    long Revision,
    IReadOnlyList<TeamSubscriptionCliOutput> Subscriptions,
    IReadOnlyList<TeamModelOptionCliOutput> EnabledModels);

public sealed record ProjectRepoCliOutput(
    string RepoId,
    string ProjectId,
    string Alias,
    string LocalPath,
    string? RemoteUrl,
    string DefaultBranch,
    bool IsPrimary,
    DateTimeOffset CreatedAtUtc);

public sealed record ProjectRepoRemoveCliOutput(
    string ProjectSlug,
    string RepoId,
    bool Removed);

public sealed record WorkItemCliOutput(
    string WorkItemId,
    string ProjectId,
    string Title,
    string Goal,
    string Status,
    IReadOnlyList<string> TargetRepoAliases,
    IReadOnlyList<string> DependsOnWorkItemIds,
    string? WorkerThreadId,
    string? TaskFolderId,
    bool RequiresApproval,
    string? ApprovalReason,
    string? ProofSummary,
    string? MissionId,
    string? MissionTitle,
    int StepOrder,
    string? LiveStatusLine,
    DateTimeOffset? LastHeartbeatAtUtc,
    long Revision,
    DateTimeOffset CreatedAtUtc,
    DateTimeOffset UpdatedAtUtc);

public sealed record MissionWorkboardCliOutput(
    string ProjectId,
    string ProjectSlug,
    string BotThreadId,
    long Revision,
    IReadOnlyList<ProjectRepoCliOutput> Repositories,
    IReadOnlyList<WorkItemCliOutput> Items);

public sealed record BotSoulRuleCliOutput(
    string RuleId,
    string ProjectId,
    string TriggerPhrase,
    string RuleText,
    string Source,
    bool Pinned,
    bool Enabled,
    DateTimeOffset CreatedAtUtc,
    DateTimeOffset UpdatedAtUtc);

public sealed record BotSoulCliOutput(
    string ProjectId,
    string ProjectSlug,
    string SoulMarkdown,
    string InstructionsMarkdown,
    IReadOnlyList<BotSoulRuleCliOutput> Rules,
    long Revision,
    DateTimeOffset UpdatedAtUtc);

public sealed record BotRoutineCliOutput(
    string RoutineId,
    string ProjectId,
    string Name,
    string Description,
    string TriggerKind,
    string? ScheduleExpression,
    string InstructionMarkdown,
    bool AutoLearnSkills,
    bool Enabled,
    DateTimeOffset? LastRunAtUtc,
    string? LastOutcome,
    long Revision,
    DateTimeOffset CreatedAtUtc,
    DateTimeOffset UpdatedAtUtc);

public sealed record VoiceProxyStatusCliOutput(
    bool Configured,
    bool Healthy,
    string? EndpointDisplay,
    string? Model,
    long? LatencyMs,
    string? Error);

[JsonSourceGenerationOptions(
    PropertyNamingPolicy = JsonKnownNamingPolicy.CamelCase,
    DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
    WriteIndented = true)]
[JsonSerializable(typeof(TeamsAndWorkboardCliErrorOutput))]
[JsonSerializable(typeof(TeamCliSummary))]
[JsonSerializable(typeof(IReadOnlyList<TeamCliSummary>))]
[JsonSerializable(typeof(TeamModelOptionCliOutput))]
[JsonSerializable(typeof(TeamSubscriptionCliOutput))]
[JsonSerializable(typeof(TeamModelCatalogCliOutput))]
[JsonSerializable(typeof(ProjectRepoCliOutput))]
[JsonSerializable(typeof(IReadOnlyList<ProjectRepoCliOutput>))]
[JsonSerializable(typeof(ProjectRepoRemoveCliOutput))]
[JsonSerializable(typeof(WorkItemCliOutput))]
[JsonSerializable(typeof(IReadOnlyList<WorkItemCliOutput>))]
[JsonSerializable(typeof(MissionWorkboardCliOutput))]
[JsonSerializable(typeof(BotSoulRuleCliOutput))]
[JsonSerializable(typeof(BotSoulCliOutput))]
[JsonSerializable(typeof(BotRoutineCliOutput))]
[JsonSerializable(typeof(IReadOnlyList<BotRoutineCliOutput>))]
[JsonSerializable(typeof(VoiceProxyStatusCliOutput))]
internal sealed partial class TeamsAndWorkboardCliJsonContext : JsonSerializerContext;
