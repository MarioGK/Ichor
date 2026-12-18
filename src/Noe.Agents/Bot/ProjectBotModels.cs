using Noe.Contracts.Agents;
using Noe.Primitives;

namespace Noe.Agents.Bot;

/// <summary>
/// Full Project Bot record wrapping the deterministic <see cref="ProjectBotDescriptor"/> with mutable
/// display metadata, archival state, and restrictive-wins emergency auto-merge freeze state (§4.1).
/// </summary>
public sealed record ProjectBotRecord
{
    public ProjectBotRecord(
        ProjectBotDescriptor descriptor,
        string slug,
        string? title = null,
        string? instructions = null,
        bool isArchived = false,
        DateTimeOffset? archivedAtUtc = null,
        bool autoMergeFrozen = false,
        AuthorityTerm? freezeTerm = null,
        long policyVersion = 0,
        DateTimeOffset? updatedAtUtc = null,
        UserId? lastFreezeActorUserId = null,
        string? lastFreezeReason = null)
    {
        ArgumentNullException.ThrowIfNull(descriptor);
        ArgumentException.ThrowIfNullOrWhiteSpace(slug);
        ArgumentOutOfRangeException.ThrowIfNegative(policyVersion);

        Descriptor = descriptor;
        Slug = slug;
        Title = title;
        Instructions = instructions;
        IsArchived = isArchived;
        ArchivedAtUtc = archivedAtUtc?.ToUniversalTime();
        AutoMergeFrozen = autoMergeFrozen;
        FreezeTerm = freezeTerm;
        PolicyVersion = policyVersion;
        UpdatedAtUtc = (updatedAtUtc ?? descriptor.CreatedAtUtc).ToUniversalTime();
        LastFreezeActorUserId = lastFreezeActorUserId;
        LastFreezeReason = lastFreezeReason;
    }

    public ProjectBotDescriptor Descriptor { get; init; }
    public ProjectId ProjectId => Descriptor.ProjectId;
    public ThreadId BotId => Descriptor.BotId;
    public WorkspaceId WorkspaceId => Descriptor.WorkspaceId;
    public string RepositoryId => Descriptor.RepositoryId;
    public string AccentToken => Descriptor.AccentToken;
    public string DefaultBranch => Descriptor.DefaultBranch;
    public DateTimeOffset CreatedAtUtc => Descriptor.CreatedAtUtc;

    public string Slug { get; init; }
    public string? Title { get; init; }
    public string? Instructions { get; init; }
    public bool IsArchived { get; init; }
    public DateTimeOffset? ArchivedAtUtc { get; init; }
    public bool AutoMergeFrozen { get; init; }
    public AuthorityTerm? FreezeTerm { get; init; }
    public long PolicyVersion { get; init; }
    public DateTimeOffset UpdatedAtUtc { get; init; }
    public UserId? LastFreezeActorUserId { get; init; }
    public string? LastFreezeReason { get; init; }
}
