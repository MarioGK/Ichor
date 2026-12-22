using Noe.Primitives;

namespace Noe.Contracts.Ui;

public enum TeamSubscriptionKind
{
    ApiKey,
    OpenAiCompatibleEndpoint,
    CodexCli,
    ClaudeCodeCli,
    AntigravityCli,
    OpenCodeCli
}

public enum TeamLoadBalanceStrategy
{
    QuotaAware,
    RoundRobin,
    FillFirst
}

public sealed record TeamSummaryDto(
    WorkspaceId TeamId,
    string Name,
    WorkspaceRole MyRole,
    int MemberCount,
    int ProjectCount,
    int SubscriptionCount,
    string? DefaultProviderKey,
    string? DefaultModelId,
    bool IsCurrent);

public sealed record TeamModelOptionDto(
    string ProviderKey,
    string ModelId,
    string DisplayName,
    bool Enabled,
    bool IsDefault,
    bool SupportsAudioInput,
    bool IsCodingDefault = false,
    bool IsCompactionDefault = false,
    bool Hidden = false);

public sealed record TeamSubscriptionSummaryDto(
    string SubscriptionId,
    WorkspaceId TeamId,
    string ProviderKey,
    string ProviderType,
    string DisplayName,
    TeamSubscriptionKind Kind,
    string? ApiBaseUrl,
    string? DefaultModelId,
    bool HasCredential,
    string? MaskedHint,
    bool Enabled,
    IReadOnlyList<TeamModelOptionDto> Models,
    long Revision,
    DateTimeOffset CreatedAt,
    DateTimeOffset UpdatedAt,
    string? AccountId = null,
    int Priority = 0,
    int Weight = 1);

public sealed record TeamModelCatalogSnapshot(
    WorkspaceId TeamId,
    string TeamName,
    string? DefaultProviderKey,
    string? DefaultModelId,
    string? DefaultCodingModelId,
    string? DefaultCompactionModelId,
    IReadOnlyList<TeamSubscriptionSummaryDto> Subscriptions,
    IReadOnlyList<TeamModelOptionDto> EnabledModels,
    long Revision,
    TeamLoadBalanceStrategy LoadBalanceStrategy = TeamLoadBalanceStrategy.QuotaAware);

public sealed record CreateTeamRequest(
    string Name,
    string? DefaultProviderKey = null,
    string? DefaultModelId = null);

public sealed record UpsertTeamSubscriptionRequest(
    string ProviderKey,
    string ProviderType,
    string DisplayName,
    TeamSubscriptionKind Kind,
    string? SecretCredential = null,
    string? ApiBaseUrl = null,
    string? DefaultModelId = null,
    IReadOnlyList<string>? EnabledModelIds = null,
    bool Enabled = true,
    bool UseAsFirstDefault = false,
    string? AccountId = null,
    int Priority = 0,
    int Weight = 1);

/// <summary>Hide models from pickers, defaults and routing, or show them again.</summary>
public sealed record SetModelsHiddenRequest(IReadOnlyList<string> ModelIds, bool Hidden);

public sealed record UpdateTeamModelDefaultsRequest(
    string? DefaultProviderKey = null,
    string? DefaultModelId = null,
    string? DefaultCodingModelId = null,
    string? DefaultCompactionModelId = null,
    TeamLoadBalanceStrategy? LoadBalanceStrategy = null);

public sealed record TeamAccountHealthDto(
    string SubscriptionId,
    string ProviderKey,
    string State,
    int InFlight,
    long TotalRequests,
    long TotalSuccesses,
    long TotalFailures,
    DateTimeOffset? CooldownUntil,
    string? CooldownReason,
    double? QuotaRemainingPct,
    DateTimeOffset? LastSuccessAt);
