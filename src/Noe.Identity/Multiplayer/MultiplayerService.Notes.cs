using Noe.Contracts.Policy;
using Noe.Primitives;

namespace Noe.Identity.Multiplayer;

public sealed partial class MultiplayerService
{
    // -------------------------------------------------------------------------
    // Private per-user notes (strictly isolated to OwnerUserId)
    // -------------------------------------------------------------------------

    public ValueTask<NoeResult<UserNoteRecord?>> GetPrivateNoteAsync(
        Principal actor,
        ProjectId project,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(actor);
        if (actor.UserId is not { } userId)
        {
            return ValueTask.FromResult(NoeResult<UserNoteRecord?>.Failure(
                NoeErrorCode.PolicyDenied,
                "An authenticated user is required to read private notes."));
        }

        return GetPrivateNoteAsync(actor, project, userId, ct);
    }

    public async ValueTask<NoeResult<UserNoteRecord?>> GetPrivateNoteAsync(
        Principal actor,
        ProjectId project,
        UserId ownerUserId,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(actor);
        if (actor.Kind != PrincipalKind.User || actor.UserId is not { } actorUserId || actorUserId != ownerUserId)
        {
            // Even another workspace Owner cannot read a user's private note.
            return NoeResult<UserNoteRecord?>.Failure(
                NoeErrorCode.PolicyDenied,
                "Private notes are strictly isolated to their owning user.");
        }

        UserNoteRecord? note = await _store.GetUserNoteAsync(ownerUserId, project, ct).ConfigureAwait(false);
        return NoeResult<UserNoteRecord?>.Success(note);
    }

    public ValueTask<NoeResult<UserNoteRecord>> SavePrivateNoteAsync(
        Principal actor,
        ProjectId project,
        string content,
        long? expectedVersion = null,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(actor);
        if (actor.UserId is not { } userId)
        {
            return ValueTask.FromResult(NoeResult<UserNoteRecord>.Failure(
                NoeErrorCode.PolicyDenied,
                "An authenticated user is required to save private notes."));
        }

        return SavePrivateNoteAsync(actor, project, userId, content, expectedVersion, ct);
    }

    public async ValueTask<NoeResult<UserNoteRecord>> SavePrivateNoteAsync(
        Principal actor,
        ProjectId project,
        UserId ownerUserId,
        string content,
        long? expectedVersion = null,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(actor);
        ArgumentNullException.ThrowIfNull(content);

        if (!CanMutate(actor, out UserId actorUserId) || actorUserId != ownerUserId)
        {
            return NoeResult<UserNoteRecord>.Failure(
                NoeErrorCode.PolicyDenied,
                "Only the owning non-viewer user may modify their private note.");
        }

        Sha256Digest digest = Sha256Digest.Compute(content);
        DateTimeOffset now = _timeProvider.GetUtcNow();
        UserNoteSaveResult saveResult = await _store.SaveUserNoteAsync(
            ownerUserId,
            project,
            content,
            digest,
            expectedVersion,
            now,
            ct).ConfigureAwait(false);

        if (!saveResult.Succeeded || saveResult.Note is null)
        {
            return NoeResult<UserNoteRecord>.Failure(
                NoeErrorCode.Conflict,
                saveResult.Message ?? "Private note version conflict.");
        }

        return NoeResult<UserNoteRecord>.Success(saveResult.Note);
    }
}
