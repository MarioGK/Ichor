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
    bool IsCompactionDefault = false);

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
    DateTimeOffset UpdatedAt);

public sealed record TeamModelCatalogSnapshot(
    WorkspaceId TeamId,
    string TeamName,
    string? DefaultProviderKey,
    string? DefaultModelId,
    string? DefaultCodingModelId,
    string? DefaultCompactionModelId,
    IReadOnlyList<TeamSubscriptionSummaryDto> Subscriptions,
    IReadOnlyList<TeamModelOptionDto> EnabledModels,
    long Revision);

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
    bool UseAsFirstDefault = false);

public sealed record UpdateTeamModelDefaultsRequest(
    string? DefaultProviderKey = null,
    string? DefaultModelId = null,
    string? DefaultCodingModelId = null,
    string? DefaultCompactionModelId = null);
