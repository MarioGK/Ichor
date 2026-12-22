using Noe.Contracts.Ui;
using Noe.Primitives;

namespace Noe.Abstractions.Ui;

/// <summary>
/// Normalized real-time event pushed from the server event stream into Blazor Interactive Server
/// circuits and authenticated SignalR hubs.
/// </summary>
public sealed record NoeRealtimeEvent(
    long Sequence,
    string EventName,
    WorkspaceId WorkspaceId,
    ProjectId? ProjectId,
    ThreadId? ThreadId,
    string PayloadJson,
    DateTimeOffset CreatedAt);

public sealed record NoeRealtimeSubscriptionFilter(
    WorkspaceId WorkspaceId,
    UserId UserId,
    ProjectId? FocusedProjectId = null,
    ThreadId? FocusedThreadId = null,
    long? FromSequence = null);

public interface INoeRealtimeSubscription : IAsyncDisposable
{
    string SubscriptionId { get; }

    long LastSequence { get; }

    IAsyncEnumerable<NoeRealtimeEvent> ReadAllAsync(CancellationToken ct);

    ValueTask UpdateFocusAsync(ProjectId? projectId, ThreadId? threadId, CancellationToken ct = default);
}

public interface INoeRealtimeBroker
{
    ValueTask<INoeRealtimeSubscription> SubscribeAsync(NoeRealtimeSubscriptionFilter filter, CancellationToken ct = default);

    ValueTask PublishLocalAsync(NoeRealtimeEvent evt, CancellationToken ct = default);

    long CurrentHeadSequence { get; }
}

public interface INoeWorkboardService
{
    Task<WorkboardSnapshot?> GetWorkboardAsync(ViewerContext viewer, ProjectId projectId, CancellationToken ct = default);

    Task<ProjectBotDigest?> BuildBotDigestAsync(ViewerContext viewer, ProjectId projectId, CancellationToken ct = default);

    Task<ProjectRepoSummary> AttachRepositoryAsync(ViewerContext viewer, ProjectId projectId, AttachProjectRepoRequest request, CancellationToken ct = default);

    Task<bool> RemoveRepositoryAsync(ViewerContext viewer, ProjectId projectId, string repoId, CancellationToken ct = default);

    Task<WorkItemSummary> CreateWorkItemAsync(ViewerContext viewer, ProjectId projectId, CreateWorkItemRequest request, CancellationToken ct = default);

    Task<WorkItemSummary?> UpdateWorkItemAsync(ViewerContext viewer, string workItemId, UpdateWorkItemRequest request, CancellationToken ct = default);

    Task<WorkItemSummary?> SpawnWorkerForWorkItemAsync(ViewerContext viewer, string workItemId, CancellationToken ct = default);

    Task<IReadOnlyList<WorkItemSummary>> TriageBrainDumpAsync(ViewerContext viewer, ProjectId projectId, string promptText, CancellationToken ct = default);
}

public interface INoeBotIntelligenceService
{
    Task<BotSoulSnapshot> GetSoulAsync(ViewerContext viewer, ProjectId projectId, CancellationToken ct = default);

    Task<BotSoulSnapshot> UpdateSoulAsync(ViewerContext viewer, ProjectId projectId, UpdateBotSoulRequest request, CancellationToken ct = default);

    Task<BotSoulRule> AddRuleAsync(ViewerContext viewer, ProjectId projectId, CreateBotRuleRequest request, CancellationToken ct = default);

    Task<bool> DeleteRuleAsync(ViewerContext viewer, ProjectId projectId, string ruleId, CancellationToken ct = default);

    /// <param name="timeZoneId">Where the user is, so "every day at 9" means 9 o'clock there.</param>
    Task<AutoCaptureResult> InspectAndCaptureFromMessageAsync(ViewerContext viewer, ProjectId projectId, string userText, CancellationToken ct = default,
        string? timeZoneId = null);

    Task<IReadOnlyList<BotRoutineSummary>> ListRoutinesAsync(ViewerContext viewer, ProjectId projectId, CancellationToken ct = default);

    Task<BotRoutineSummary> SaveRoutineAsync(ViewerContext viewer, ProjectId projectId, CreateRoutineRequest request, string? routineId = null, CancellationToken ct = default);

    Task<bool> DeleteRoutineAsync(ViewerContext viewer, ProjectId projectId, string routineId, CancellationToken ct = default);

    /// <summary>The latest runs of a routine, newest first.</summary>
    Task<IReadOnlyList<BotRoutineRun>> ListRoutineRunsAsync(ViewerContext viewer, ProjectId projectId, string routineId, int limit = 20, CancellationToken ct = default);

    Task<BotRoutineSummary?> RunRoutineNowAsync(ViewerContext viewer, ProjectId projectId, string routineId, CancellationToken ct = default);

    Task<IReadOnlyList<LearnedSkillSummary>> ListSkillsAsync(ViewerContext viewer, ProjectId projectId, CancellationToken ct = default);

    Task<LearnedSkillSummary> SaveSkillAsync(ViewerContext viewer, ProjectId projectId, SaveLearnedSkillRequest request, CancellationToken ct = default);

    Task<bool> DeleteSkillAsync(ViewerContext viewer, ProjectId projectId, string skillId, CancellationToken ct = default);

    Task<string> BuildPromptContextAsync(ViewerContext viewer, ProjectId projectId, CancellationToken ct = default);
}

public interface INoeVoiceCapabilityService
{
    Task<VoiceCapabilitiesDto> GetCapabilitiesAsync(ViewerContext viewer, ThreadId? threadId, CancellationToken ct = default);

    Task<VoiceProxyStatusDto> TestHomeLabProxyAsync(CancellationToken ct = default);
}

public interface INoeTeamSubscriptionService
{
    Task<IReadOnlyList<TeamSummaryDto>> ListMyTeamsAsync(ViewerContext viewer, CancellationToken ct = default);

    Task<TeamSummaryDto> CreateTeamAsync(ViewerContext viewer, CreateTeamRequest request, CancellationToken ct = default);

    Task<TeamModelCatalogSnapshot> GetTeamCatalogAsync(ViewerContext viewer, CancellationToken ct = default);

    Task<TeamSubscriptionSummaryDto> UpsertSubscriptionAsync(ViewerContext viewer, UpsertTeamSubscriptionRequest request, string? subscriptionId = null, CancellationToken ct = default);

    Task<bool> DeleteSubscriptionAsync(ViewerContext viewer, string subscriptionId, CancellationToken ct = default);

    /// <summary>
    /// Hides or shows models of a provider, for every account of that provider. Hidden models stay hidden after model
    /// discovery. One model always stays visible (<c>last_visible_model</c>).
    /// </summary>
    Task<TeamModelCatalogSnapshot> SetModelsHiddenAsync(ViewerContext viewer, string subscriptionId, SetModelsHiddenRequest request, CancellationToken ct = default);

    Task<TeamModelCatalogSnapshot> UpdateModelDefaultsAsync(ViewerContext viewer, UpdateTeamModelDefaultsRequest request, CancellationToken ct = default);

    /// <summary>
    /// Internal server-side resolution used by the native agent engine to obtain decrypted credentials
    /// strictly scoped to <paramref name="teamId"/>. Never exposed to browser clients.
    /// </summary>
    Task<IReadOnlyList<ResolvedTeamProviderConfig>> ResolveTeamProvidersAsync(WorkspaceId teamId, CancellationToken ct = default);
}

public sealed record ResolvedTeamProviderConfig(
    string SubscriptionId,
    WorkspaceId TeamId,
    string ProviderKey,
    string ProviderType,
    TeamSubscriptionKind Kind,
    string? DecryptedSecret,
    string? ApiBaseUrl,
    string? DefaultModelId,
    IReadOnlyList<string> EnabledModelIds,
    string? AccountId = null,
    int Priority = 0,
    int Weight = 1,
    TeamLoadBalanceStrategy LoadBalanceStrategy = TeamLoadBalanceStrategy.QuotaAware,
    string? DisplayName = null);
