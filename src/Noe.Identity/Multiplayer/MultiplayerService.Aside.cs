using Noe.Abstractions.Queues;
using Noe.Contracts.Policy;
using Noe.Primitives;

namespace Noe.Identity.Multiplayer;

public sealed partial class MultiplayerService
{
    // -------------------------------------------------------------------------
    // aside chat isolation & promotion
    // -------------------------------------------------------------------------

    public async ValueTask<NoeResult<EventId>> PostAsideAsync(
        Principal actor,
        ThreadId thread,
        string text,
        CancellationToken ct)
    {
        NoeResult<AsideMessageRecord> result = await PostAsideMessageAsync(actor, ActorWorkspace(actor), thread, text, ct)
            .ConfigureAwait(false);
        return result.IsSuccess
            ? NoeResult<EventId>.Success(result.Value.EventId)
            : NoeResult<EventId>.Failure(result.Error);
    }

    /// <summary>
    /// Stores an <c>aside</c> message strictly isolated from bot execution:
    /// <c>IsAside = true</c>, <c>WakesBot = false</c>, <c>ExcludeFromModelContext = true</c>,
    /// <c>ExcludeFromSharedSnapshots = true</c>. Never enqueues onto <see cref="INoeQueue"/>.
    /// </summary>
    public async ValueTask<NoeResult<AsideMessageRecord>> PostAsideMessageAsync(
        Principal actor,
        WorkspaceId workspace,
        ThreadId thread,
        string text,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(actor);
        if (!TryGetAsidePoster(actor, out UserId authorUserId))
        {
            return NoeResult<AsideMessageRecord>.Failure(
                NoeErrorCode.PolicyDenied,
                "Viewers are read-only and cannot post aside messages.");
        }

        if (!actor.IsInWorkspace(workspace))
        {
            return NoeResult<AsideMessageRecord>.Failure(
                NoeErrorCode.PolicyDenied,
                $"Principal is not scoped to workspace '{workspace.Value}'.");
        }

        if (string.IsNullOrWhiteSpace(text))
        {
            return NoeResult<AsideMessageRecord>.Failure(NoeErrorCode.ValidationFailed, "Aside message text cannot be empty.");
        }

        // A thread lives in one workspace: never mix asides from another workspace into it.
        IReadOnlyList<AsideMessageRecord> existingAsides = await _store.ListAsideMessagesAsync(thread, ct).ConfigureAwait(false);
        if (existingAsides.Any(m => m.WorkspaceId != workspace))
        {
            return NoeResult<AsideMessageRecord>.Failure(
                NoeErrorCode.PolicyDenied,
                $"Thread '{thread.Value}' belongs to another workspace.");
        }

        // Deliberately NEVER touches _queue: aside messages must never wake the bot or enter turn context.
        var record = new AsideMessageRecord(
            EventId: EventId.New(),
            ThreadId: thread,
            WorkspaceId: workspace,
            AuthorUserId: authorUserId,
            Text: text,
            CreatedAt: _timeProvider.GetUtcNow(),
            IsAside: true,
            WakesBot: false,
            ExcludeFromModelContext: true,
            ExcludeFromSharedSnapshots: true);

        await _store.InsertAsideMessageAsync(record, ct).ConfigureAwait(false);
        return NoeResult<AsideMessageRecord>.Success(record);
    }

    public async ValueTask<NoeResult<IReadOnlyList<AsideMessageRecord>>> ListAsideMessagesAsync(
        Principal actor,
        ThreadId thread,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(actor);
        if (!CanRead(actor))
        {
            return NoeResult<IReadOnlyList<AsideMessageRecord>>.Failure(
                NoeErrorCode.PolicyDenied,
                "Only workspace members may read aside messages.");
        }

        // Only asides of the caller's own workspace, so a foreign thread ID reveals nothing (T15-H1).
        IReadOnlyList<AsideMessageRecord> messages = await _store.ListAsideMessagesAsync(thread, ct).ConfigureAwait(false);
        IReadOnlyList<AsideMessageRecord> visible = [.. messages.Where(m => actor.IsInWorkspace(m.WorkspaceId))];
        return NoeResult<IReadOnlyList<AsideMessageRecord>>.Success(visible);
    }

    public async ValueTask<NoeResult<EventId>> PromoteAsideAsync(
        Principal actor,
        ThreadId thread,
        EventId aside,
        CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(actor);
        if (!CanMutate(actor, out UserId promoterUserId))
        {
            return NoeResult<EventId>.Failure(
                NoeErrorCode.PolicyDenied,
                "Only workspace owners or collaborators may promote an aside message to the bot.");
        }

        AsideMessageRecord? candidate = await _store.GetAsideMessageAsync(aside, ct).ConfigureAwait(false);
        if (candidate is not null && !actor.IsInWorkspace(candidate.WorkspaceId))
        {
            return NoeResult<EventId>.Failure(
                NoeErrorCode.PolicyDenied,
                $"Principal is not scoped to the workspace of aside '{aside.Value}'.");
        }

        var promotedId = EventId.New();
        DateTimeOffset now = _timeProvider.GetUtcNow();
        PromotedMessageRecord? promoted = await _store.PromoteAsideMessageAsync(
            thread,
            aside,
            promotedId,
            promoterUserId,
            now,
            ct).ConfigureAwait(false);

        if (promoted is null)
        {
            return NoeResult<EventId>.Failure(
                NoeErrorCode.NotFound,
                $"Aside message '{aside.Value}' was not found on thread '{thread.Value}'.");
        }

        AsideMessageRecord? sourceAside = await _store.GetAsideMessageAsync(aside, ct).ConfigureAwait(false);
        WorkspaceId workspaceId = sourceAside?.WorkspaceId ?? UnscopedWorkspace;
        await RecordAuditInternalAsync(
            workspaceId,
            new ActorAttribution(promoterUserId, promoterUserId, RunAsPolicy.Actor, _authorityTermProvider.CurrentTerm),
            action: "aside.promote",
            target: new ResourceRef("aside_message", aside.Value, WorkspaceId: workspaceId),
            projectId: null,
            summary: $"Promoted aside '{aside.Value}' to bot-visible message '{promoted.EventId.Value}'.",
            ct).ConfigureAwait(false);

        return NoeResult<EventId>.Success(promoted.EventId);
    }

    public ValueTask<IReadOnlyList<PromotedMessageRecord>> ListPromotedMessagesAsync(
        ThreadId thread,
        CancellationToken ct = default) =>
        _store.ListPromotedMessagesAsync(thread, ct);

    private bool TryGetAsidePoster(Principal actor, out UserId userId)
    {
        userId = default;
        if (actor.Kind != PrincipalKind.User || actor.UserId is not { } id)
        {
            return false;
        }

        if (actor.WorkspaceRole is WorkspaceRole.Owner or WorkspaceRole.Collaborator)
        {
            userId = id;
            return true;
        }

        if (actor.WorkspaceRole == WorkspaceRole.Viewer && _options.AllowViewerAsidePosts)
        {
            userId = id;
            return true;
        }

        return false;
    }
}
