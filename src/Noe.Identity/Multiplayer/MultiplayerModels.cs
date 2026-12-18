using System.Text.Json;
using System.Text.Json.Serialization;
using Noe.Contracts.Policy;
using Noe.Primitives;

namespace Noe.Identity.Multiplayer;

public static class MultiplayerConstants
{
    public const string RunAsEscalationDeniedPrefix = "RunAsEscalationDenied";
    public const string AlreadyClaimedPrefix = "AlreadyClaimed";
    public const string PushEscalationKeyPrefix = "push-escalate:";

    public static string PushEscalationIdempotencyKey(RequestId requestId) =>
        string.Concat(PushEscalationKeyPrefix, requestId.Value);

    public static string UserGrantee(UserId userId) =>
        string.Concat("user:", userId.Value);

    public static string WorkspaceGrantee(WorkspaceId workspaceId) =>
        string.Concat("workspace:", workspaceId.Value);
}

public sealed record ProviderGrantRecord(
    GrantId GrantId,
    ProviderInstanceId ProviderAccountId,
    UserId OwnerUserId,
    string Grantee,
    string Scope,
    DateTimeOffset CreatedAt,
    ProjectId? ProjectId = null,
    DateTimeOffset? ExpiresAt = null,
    DateTimeOffset? RevokedAt = null)
{
    public bool IsActiveFor(
        UserId actorUserId,
        WorkspaceId workspaceId,
        ProviderInstanceId provider,
        DateTimeOffset now,
        ProjectId? projectId = null)
    {
        if (RevokedAt is not null)
        {
            return false;
        }

        if (ExpiresAt is { } expiresAt && expiresAt <= now)
        {
            return false;
        }

        if (ProviderAccountId != provider)
        {
            return false;
        }

        if (ProjectId is { } scopedProject && (projectId is null || projectId.Value != scopedProject))
        {
            return false;
        }

        string userGrantee = MultiplayerConstants.UserGrantee(actorUserId);
        string workspaceGrantee = MultiplayerConstants.WorkspaceGrantee(workspaceId);
        return string.Equals(Grantee, userGrantee, StringComparison.Ordinal)
            || string.Equals(Grantee, workspaceGrantee, StringComparison.Ordinal);
    }
}

public sealed record AsideMessageRecord(
    EventId EventId,
    ThreadId ThreadId,
    WorkspaceId WorkspaceId,
    UserId AuthorUserId,
    string Text,
    DateTimeOffset CreatedAt,
    bool IsAside = true,
    bool WakesBot = false,
    bool ExcludeFromModelContext = true,
    bool ExcludeFromSharedSnapshots = true,
    EventId? PromotedEventId = null,
    UserId? PromotedByUserId = null,
    DateTimeOffset? PromotedAt = null);

public sealed record PromotedMessageRecord(
    EventId EventId,
    ThreadId ThreadId,
    EventId SourceAsideEventId,
    UserId PromotedByUserId,
    string Text,
    DateTimeOffset CreatedAt);

public sealed record NeedsYouRequestRecord(
    RequestId RequestId,
    WorkspaceId WorkspaceId,
    ProjectId ProjectId,
    ThreadId? ThreadId,
    NeedsYouKind Kind,
    NeedsYouState State,
    string Title,
    long Version,
    AuthorityTerm AuthorityTerm,
    DateTimeOffset CreatedAt,
    DateTimeOffset UpdatedAt,
    string? Summary = null,
    string? OptionsJson = null,
    bool Urgent = false,
    UserId? ClaimedByUserId = null,
    DateTimeOffset? ClaimedAt = null,
    DateTimeOffset? ClaimExpiresAt = null,
    UserId? AnsweredByUserId = null,
    string? AnswerRef = null,
    DateTimeOffset? ExpiresAt = null,
    DateTimeOffset? ResolvedAt = null);

public enum NeedsYouMutationStatus
{
    Succeeded,
    Renewed,
    AlreadyClaimed,
    NotFound,
    VersionConflict,
    InvalidState,
    Forbidden
}

public sealed record NeedsYouMutationResult(
    NeedsYouMutationStatus Status,
    NeedsYouClaimResult? Claim = null,
    UserId? ExistingClaimant = null,
    NeedsYouKind? Kind = null,
    WorkspaceId? WorkspaceId = null,
    ProjectId? ProjectId = null,
    string? Message = null);

public sealed record UserNoteRecord(
    UserId UserId,
    ProjectId ProjectId,
    string Content,
    Sha256Digest ContentDigest,
    long Version,
    DateTimeOffset UpdatedAt);

public sealed record UserNoteSaveResult(
    bool Succeeded,
    UserNoteRecord? Note = null,
    string? Message = null);

/// <summary>
/// A stored Drive learning proposal. <paramref name="WorkspaceId"/> binds the proposal to the workspace it was
/// submitted in; <c>default</c> marks a legacy record written before the binding existed, which only an instance
/// administrator may decide (R-RET15A H1).
/// </summary>
public sealed record LearningProposalRecord(
    DriveLearningProposal Proposal,
    DateTimeOffset CreatedAt,
    WorkspaceId WorkspaceId = default);

public sealed record LearningProposalDecisionResult(
    NeedsYouMutationStatus Status,
    DriveLearningProposal? Proposal = null,
    string? Message = null);

public sealed record AuditRecord(
    AuditLogEntry Entry,
    ProjectId? ProjectId = null,
    string? Summary = null);

public sealed record AuditQueryFilter(
    WorkspaceId? WorkspaceId = null,
    UserId? ActorUserId = null,
    ProjectId? ProjectId = null,
    string? Action = null,
    string? TargetKind = null,
    string? AfterAuditId = null,
    int Limit = 500);

public sealed record AuditExportEntry(
    [property: JsonPropertyName("auditId")] string AuditId,
    [property: JsonPropertyName("workspaceId")] string WorkspaceId,
    [property: JsonPropertyName("projectId")] string? ProjectId,
    [property: JsonPropertyName("kind")] string Kind,
    [property: JsonPropertyName("actorUserId")] string? ActorUserId,
    [property: JsonPropertyName("runAsUserId")] string? RunAsUserId,
    [property: JsonPropertyName("runAsPolicy")] string RunAsPolicy,
    [property: JsonPropertyName("grantId")] string? GrantId,
    [property: JsonPropertyName("authorityTerm")] long AuthorityTerm,
    [property: JsonPropertyName("targetRef")] string TargetRef,
    [property: JsonPropertyName("detailsDigest")] string DetailsDigest,
    [property: JsonPropertyName("summary")] string? Summary,
    [property: JsonPropertyName("occurredAt")] DateTimeOffset OccurredAt);

[JsonSourceGenerationOptions(PropertyNamingPolicy = JsonKnownNamingPolicy.CamelCase, WriteIndented = false)]
[JsonSerializable(typeof(AuditExportEntry))]
public sealed partial class MultiplayerJsonContext : JsonSerializerContext;

/// <summary>
/// Rejects raw secret values in <see cref="NeedsYouKind.Secret"/> answers. Only an opaque
/// <c>secret_ref:</c> binding identifier (bare or single-property JSON object) is accepted.
/// </summary>
public static class SecretResponseGuard
{
    public static bool TryExtractSecretReference(
        string? responseJson,
        string prefix,
        out string? secretReference)
    {
        secretReference = null;
        if (string.IsNullOrWhiteSpace(responseJson))
        {
            return false;
        }

        string trimmed = responseJson.Trim();
        if (IsValidBareReference(trimmed, prefix))
        {
            secretReference = trimmed;
            return true;
        }

        if (!trimmed.StartsWith('{'))
        {
            return false;
        }

        try
        {
            using JsonDocument doc = JsonDocument.Parse(trimmed);
            if (doc.RootElement.ValueKind != JsonValueKind.Object)
            {
                return false;
            }

            string? candidate = null;
            int propertyCount = 0;
            foreach (JsonProperty property in doc.RootElement.EnumerateObject())
            {
                propertyCount++;
                if (propertyCount > 1)
                {
                    return false;
                }

                if (!string.Equals(property.Name, "secret_ref", StringComparison.Ordinal)
                    && !string.Equals(property.Name, "secretRef", StringComparison.Ordinal))
                {
                    return false;
                }

                if (property.Value.ValueKind != JsonValueKind.String)
                {
                    return false;
                }

                candidate = property.Value.GetString();
            }

            if (propertyCount == 1 && IsValidBareReference(candidate, prefix))
            {
                secretReference = candidate;
                return true;
            }
        }
        catch (JsonException)
        {
            return false;
        }

        return false;
    }

    private static bool IsValidBareReference(string? value, string prefix)
    {
        if (string.IsNullOrWhiteSpace(value) || !value.StartsWith(prefix, StringComparison.Ordinal))
        {
            return false;
        }

        ReadOnlySpan<char> handle = value.AsSpan(prefix.Length);
        if (handle.IsEmpty || handle.Length > 200)
        {
            return false;
        }

        foreach (char c in handle)
        {
            bool allowed = char.IsAsciiLetterOrDigit(c) || c is '-' or '_' or '.' or ':';
            if (!allowed)
            {
                return false;
            }
        }

        return true;
    }
}
