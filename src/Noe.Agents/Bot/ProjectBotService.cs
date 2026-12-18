using System.Text.RegularExpressions;
using Noe.Abstractions.Agents;
using Noe.Contracts.Agents;
using Noe.Primitives;

namespace Noe.Agents.Bot;

/// <summary>
/// Strictly one persistent, persona-free Project Bot per repository/project (<c>DET-ID</c>).
/// Concurrent or repeated creation converges idempotently to the single row keyed by
/// <see cref="ThreadId.ForProjectBot(ProjectId)"/>.
/// </summary>
public sealed partial class ProjectBotService : IProjectBotService
{
    public const string BotMdPath = "BOT.md";
    public const string TeamMdPath = "TEAM.md";
    public const string NotesMdPath = "NOTES.md";
    public const string DigestMdPath = "DIGEST.md";

    private static readonly UserId SystemActor = new("system");

    private readonly IProjectBotStore _store;
    private readonly IDriveStore _driveStore;
    private readonly TimeProvider _timeProvider;

    public ProjectBotService(
        IProjectBotStore store,
        IDriveStore driveStore,
        TimeProvider? timeProvider = null)
    {
        _store = store ?? throw new ArgumentNullException(nameof(store));
        _driveStore = driveStore ?? throw new ArgumentNullException(nameof(driveStore));
        _timeProvider = timeProvider ?? TimeProvider.System;
    }

    public async Task<NoeResult<ProjectBotDescriptor>> EnsureBotAsync(
        ProjectId projectId,
        WorkspaceId workspaceId,
        string repositoryId,
        string defaultBranch,
        string accentToken,
        CancellationToken ct)
    {
        var result = await GetOrCreateAsync(
            projectId,
            workspaceId,
            repositoryId,
            defaultBranch,
            accentToken: string.IsNullOrWhiteSpace(accentToken) ? null : accentToken,
            ct: ct);

        return result.IsSuccess
            ? NoeResult<ProjectBotDescriptor>.Success(result.Value.Descriptor)
            : NoeResult<ProjectBotDescriptor>.Failure(result.Error);
    }

    /// <summary>
    /// Idempotently creates or retrieves the single Project Bot for <paramref name="projectId"/>.
    /// Scaffolds <c>BOT.md</c>, <c>TEAM.md</c>, <c>NOTES.md</c>, and <c>DIGEST.md</c> once without overwriting.
    /// </summary>
    public async Task<NoeResult<ProjectBotRecord>> GetOrCreateAsync(
        ProjectId projectId,
        WorkspaceId workspaceId,
        string repositoryId,
        string defaultBranch,
        string? accentToken = null,
        string? title = null,
        string? instructions = null,
        string? slug = null,
        UserId? actorUserId = null,
        CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();

        if (string.IsNullOrEmpty(projectId.Value))
            return NoeResult<ProjectBotRecord>.Failure(NoeErrorCode.ValidationFailed, "ProjectId is required.");
        if (string.IsNullOrEmpty(workspaceId.Value))
            return NoeResult<ProjectBotRecord>.Failure(NoeErrorCode.ValidationFailed, "WorkspaceId is required.");
        if (string.IsNullOrWhiteSpace(repositoryId))
            return NoeResult<ProjectBotRecord>.Failure(NoeErrorCode.ValidationFailed, "RepositoryId is required.");
        if (string.IsNullOrWhiteSpace(defaultBranch))
            return NoeResult<ProjectBotRecord>.Failure(NoeErrorCode.ValidationFailed, "DefaultBranch is required.");

        if (BotPersonaGuard.Validate(title, "title") is { } titleError)
            return NoeResult<ProjectBotRecord>.Failure(titleError);
        if (BotPersonaGuard.Validate(instructions, "instructions") is { } instructionsError)
            return NoeResult<ProjectBotRecord>.Failure(instructionsError);

        if (!OledAccentPalette.TryNormalizeOrDefault(projectId, accentToken, out var resolvedAccent))
        {
            return NoeResult<ProjectBotRecord>.Failure(
                NoeErrorCode.ValidationFailed,
                $"Accent token '{accentToken}' is not one of the 10 assignable OLED accents in tokens.css.");
        }

        var normalizedSlug = NormalizeSlug(string.IsNullOrWhiteSpace(slug) ? repositoryId : slug);
        if (string.IsNullOrEmpty(normalizedSlug))
            return NoeResult<ProjectBotRecord>.Failure(NoeErrorCode.ValidationFailed, "Unable to derive a valid slug from repositoryId.");

        var now = _timeProvider.GetUtcNow();
        var descriptor = ProjectBotDescriptor.ForProject(
            projectId,
            workspaceId,
            repositoryId.Trim(),
            resolvedAccent,
            defaultBranch.Trim(),
            now);

        var candidate = new ProjectBotRecord(
            descriptor,
            slug: normalizedSlug,
            title: string.IsNullOrWhiteSpace(title) ? null : title.Trim(),
            instructions: string.IsNullOrWhiteSpace(instructions) ? null : instructions.Trim(),
            updatedAtUtc: now);

        var (record, created) = await _store.GetOrAddAsync(candidate, ct);
        if (created)
        {
            await ScaffoldDriveFilesAsync(record, actorUserId ?? SystemActor, ct);
        }

        return NoeResult<ProjectBotRecord>.Success(record);
    }

    public async Task<ProjectBotDescriptor?> GetBotAsync(ProjectId projectId, CancellationToken ct) =>
        (await _store.GetByProjectIdAsync(projectId, ct))?.Descriptor;

    public async Task<ProjectBotDescriptor?> GetBotByThreadIdAsync(ThreadId botId, CancellationToken ct) =>
        (await _store.GetByThreadIdAsync(botId, ct))?.Descriptor;

    public async Task<IReadOnlyList<ProjectBotDescriptor>> ListBotsAsync(WorkspaceId workspaceId, CancellationToken ct)
    {
        var records = await _store.ListByWorkspaceAsync(workspaceId, includeArchived: false, ct);
        return records.Select(r => r.Descriptor).ToArray();
    }

    public Task<ProjectBotRecord?> GetBotRecordAsync(ProjectId projectId, CancellationToken ct = default) =>
        _store.GetByProjectIdAsync(projectId, ct);

    public Task<ProjectBotRecord?> GetBotBySlugAsync(WorkspaceId workspaceId, string slug, CancellationToken ct = default)
    {
        if (string.IsNullOrWhiteSpace(slug))
            return Task.FromResult<ProjectBotRecord?>(null);

        var normalized = NormalizeSlug(slug);
        return string.IsNullOrEmpty(normalized)
            ? Task.FromResult<ProjectBotRecord?>(null)
            : _store.GetBySlugAsync(workspaceId, normalized, ct);
    }

    public Task<IReadOnlyList<ProjectBotRecord>> ListBotRecordsAsync(
        WorkspaceId workspaceId,
        bool includeArchived = false,
        CancellationToken ct = default) =>
        _store.ListByWorkspaceAsync(workspaceId, includeArchived, ct);

    public async Task<NoeResult<ProjectBotRecord>> UpdateBotAsync(
        ProjectId projectId,
        string? accentToken = null,
        string? title = null,
        string? instructions = null,
        CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();

        if (title is not null && BotPersonaGuard.Validate(title, "title") is { } titleError)
            return NoeResult<ProjectBotRecord>.Failure(titleError);
        if (instructions is not null && BotPersonaGuard.Validate(instructions, "instructions") is { } instructionsError)
            return NoeResult<ProjectBotRecord>.Failure(instructionsError);

        string? normalizedAccent = null;
        if (accentToken is not null)
        {
            if (!OledAccentPalette.TryResolve(accentToken, out var entry) || entry is null)
            {
                return NoeResult<ProjectBotRecord>.Failure(
                    NoeErrorCode.ValidationFailed,
                    $"Accent token '{accentToken}' is not one of the 10 assignable OLED accents in tokens.css.");
            }

            normalizedAccent = entry.Token;
        }

        var now = _timeProvider.GetUtcNow();
        var updated = await _store.UpdateAsync(
            projectId,
            current => current with
            {
                Descriptor = normalizedAccent is null
                    ? current.Descriptor
                    : current.Descriptor with { AccentToken = normalizedAccent },
                Title = title is null ? current.Title : (string.IsNullOrWhiteSpace(title) ? null : title.Trim()),
                Instructions = instructions is null
                    ? current.Instructions
                    : (string.IsNullOrWhiteSpace(instructions) ? null : instructions.Trim()),
                UpdatedAtUtc = now,
            },
            ct);

        return updated is null
            ? NoeResult<ProjectBotRecord>.Failure(NoeErrorCode.NotFound, $"Project Bot not found for project '{projectId.Value}'.")
            : NoeResult<ProjectBotRecord>.Success(updated);
    }

    public async Task<NoeResult<ProjectBotRecord>> SetArchivedAsync(
        ProjectId projectId,
        bool archived,
        CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        var now = _timeProvider.GetUtcNow();
        var updated = await _store.UpdateAsync(
            projectId,
            current => current with
            {
                IsArchived = archived,
                ArchivedAtUtc = archived ? (current.ArchivedAtUtc ?? now) : null,
                UpdatedAtUtc = now,
            },
            ct);

        return updated is null
            ? NoeResult<ProjectBotRecord>.Failure(NoeErrorCode.NotFound, $"Project Bot not found for project '{projectId.Value}'.")
            : NoeResult<ProjectBotRecord>.Success(updated);
    }

    /// <summary>
    /// Restrictive-wins emergency auto-merge freeze/unfreeze (§4.1):
    /// freezing takes effect immediately; unfreezing requires an authoritative <paramref name="authorityTerm"/>
    /// at or above the freeze term and a strictly newer <paramref name="policyVersion"/>.
    /// </summary>
    public async Task<NoeResult<ProjectBotRecord>> SetFreezeAsync(
        ProjectId projectId,
        bool frozen,
        AuthorityTerm? authorityTerm,
        long policyVersion,
        UserId actorUserId,
        string? reason = null,
        CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();

        if (string.IsNullOrEmpty(actorUserId.Value))
            return NoeResult<ProjectBotRecord>.Failure(NoeErrorCode.ValidationFailed, "ActorUserId is required.");
        if (policyVersion < 0)
            return NoeResult<ProjectBotRecord>.Failure(NoeErrorCode.ValidationFailed, "PolicyVersion cannot be negative.");

        NoeError? rejection = null;
        var now = _timeProvider.GetUtcNow();

        var updated = await _store.UpdateAsync(
            projectId,
            current =>
            {
                rejection = null;
                if (frozen)
                {
                    // Restrictive-wins: any trusted peer may freeze immediately.
                    var effectiveTerm = authorityTerm is { } t && (current.FreezeTerm is null || t > current.FreezeTerm.Value)
                        ? t
                        : current.FreezeTerm;
                    return current with
                    {
                        AutoMergeFrozen = true,
                        FreezeTerm = effectiveTerm,
                        PolicyVersion = Math.Max(current.PolicyVersion, policyVersion),
                        LastFreezeActorUserId = actorUserId,
                        LastFreezeReason = string.IsNullOrWhiteSpace(reason) ? current.LastFreezeReason : reason.Trim(),
                        UpdatedAtUtc = now,
                    };
                }

                // Unfreezing is an AUTH command requiring a current authority term and newer policy version.
                if (authorityTerm is null)
                {
                    rejection = new NoeError(
                        NoeErrorCode.PolicyDenied,
                        "Unfreezing auto-merge requires an authoritative AuthorityTerm.");
                    return current;
                }

                if (current.FreezeTerm is { } existingTerm && authorityTerm.Value < existingTerm)
                {
                    rejection = new NoeError(
                        NoeErrorCode.StaleTerm,
                        $"Cannot unfreeze with stale AuthorityTerm {authorityTerm.Value}; freeze requires >= {existingTerm}.");
                    return current;
                }

                if (policyVersion <= current.PolicyVersion)
                {
                    rejection = new NoeError(
                        NoeErrorCode.PolicyDenied,
                        $"Unfreezing requires a policy version newer than {current.PolicyVersion} (got {policyVersion}).");
                    return current;
                }

                return current with
                {
                    AutoMergeFrozen = false,
                    FreezeTerm = authorityTerm,
                    PolicyVersion = policyVersion,
                    LastFreezeActorUserId = actorUserId,
                    LastFreezeReason = string.IsNullOrWhiteSpace(reason) ? null : reason.Trim(),
                    UpdatedAtUtc = now,
                };
            },
            ct);

        if (rejection is not null)
            return NoeResult<ProjectBotRecord>.Failure(rejection);

        return updated is null
            ? NoeResult<ProjectBotRecord>.Failure(NoeErrorCode.NotFound, $"Project Bot not found for project '{projectId.Value}'.")
            : NoeResult<ProjectBotRecord>.Success(updated);
    }

    private async Task ScaffoldDriveFilesAsync(ProjectBotRecord bot, UserId actorUserId, CancellationToken ct)
    {
        var files = new (string Path, DriveDocumentKind Kind, string Content)[]
        {
            (
                BotMdPath,
                DriveDocumentKind.BotMd,
                $"# {bot.Title ?? bot.RepositoryId}\n\n" +
                $"Project Bot scope for `{bot.RepositoryId}` (default branch `{bot.DefaultBranch}`).\n" +
                $"Bot ID: `{bot.BotId.Value}`\n" +
                $"Accent: `{bot.AccentToken}`\n\n" +
                "Scope:\n- Coordinate PM, Coding, QA, and Review specialists.\n- Record durable project decisions in Drive.\n"),
            (
                TeamMdPath,
                DriveDocumentKind.TeamMd,
                $"# Team Notes — {bot.RepositoryId}\n\nShared workspace conventions and review expectations.\n"),
            (
                NotesMdPath,
                DriveDocumentKind.NotesMd,
                $"# Planning Notes — {bot.RepositoryId}\n\nWorking notes maintained by the PM specialist and team.\n"),
            (
                DigestMdPath,
                DriveDocumentKind.DigestMd,
                $"# Digest — {bot.RepositoryId}\n\nChronological summaries of completed work items and merged changes.\n"),
        };

        foreach (var (path, kind, content) in files)
        {
            // createConflictCopyOnMismatch: false ensures scaffolding never overwrites or duplicates existing files.
            var request = new DriveWriteRequest(
                bot.ProjectId,
                path,
                kind,
                expectedVersion: 0,
                content,
                isPrivate: false,
                ownerUserId: null,
                actorUserId,
                RequestId.New(),
                createConflictCopyOnMismatch: false);

            var outcome = await _driveStore.WriteAsync(request, ct);
            if (!outcome.IsSuccess && outcome.Error.Code != NoeErrorCode.Conflict)
                throw new InvalidOperationException($"Failed to scaffold Drive file '{path}': {outcome.Error.Message}");
        }
    }

    internal static string NormalizeSlug(string input)
    {
        var raw = input.Trim().ToLowerInvariant();
        var cleaned = SlugDisallowedChars().Replace(raw, "-").Trim('-');
        return cleaned.Length > 64 ? cleaned[..64].TrimEnd('-') : cleaned;
    }

    [GeneratedRegex("[^a-z0-9-]+", RegexOptions.CultureInvariant)]
    private static partial Regex SlugDisallowedChars();
}
