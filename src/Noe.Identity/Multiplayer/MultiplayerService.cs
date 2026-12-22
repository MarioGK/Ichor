using System.Text;
using Noe.Abstractions.Policy;
using Noe.Abstractions.Queues;
using Noe.Contracts.Policy;
using Noe.Primitives;

namespace Noe.Identity.Multiplayer;

/// <summary>
/// Implements multiplayer semantics for Noe (plan §8, §20.8, §24.1):
/// actor attribution and <c>runAs</c> escalation refusal, <c>aside</c> chat isolation,
/// atomic first-responder <c>Needs you</c> claim/release/answer with push-escalation cancellation,
/// private per-user notes, Drive learning approval gating, provider grants, and append-only audit log.
/// </summary>
/// <remarks>
/// HTTP callers should use the verified Noe principal. NoeHostGuards currently stores it in
/// <c>HttpContext.Items</c>. Downstream consumers of <c>HttpContext.User</c> need a host bridge
/// that maps the authenticated session's user ID to <c>ClaimTypes.NameIdentifier</c> before dispatch
/// and leaves anonymous demo requests unauthenticated.
/// </remarks>
public sealed partial class MultiplayerService : IMultiplayerService
{
    private static readonly WorkspaceId UnscopedWorkspace = new("workspace:default");

    private readonly MultiplayerOptions _options;
    private readonly IMultiplayerStore _store;
    private readonly IAuthorityTermProvider _authorityTermProvider;
    private readonly INoeQueue? _queue;
    private readonly TimeProvider _timeProvider;

    public MultiplayerService(
        MultiplayerOptions options,
        IMultiplayerStore store,
        IAuthorityTermProvider? authorityTermProvider = null,
        INoeQueue? queue = null,
        TimeProvider? timeProvider = null)
    {
        ArgumentNullException.ThrowIfNull(options);
        options.Validate();

        _options = options;
        _store = store ?? throw new ArgumentNullException(nameof(store));
        _authorityTermProvider = authorityTermProvider ?? new StaticAuthorityTermProvider(options.DefaultAuthorityTerm);
        _queue = queue;
        _timeProvider = timeProvider ?? TimeProvider.System;
    }

    public AuthorityTerm CurrentTerm => _authorityTermProvider.CurrentTerm;

    /// <summary>The workspace an interface call without an explicit workspace acts in; unscoped principals get none of theirs.</summary>
    private static WorkspaceId ActorWorkspace(Principal actor) =>
        actor.WorkspaceId is { } workspace && workspace != default ? workspace : UnscopedWorkspace;

    private static bool CanMutate(Principal actor, out UserId userId)
    {
        if (actor.Kind == PrincipalKind.User
            && actor.UserId is { } id
            && actor.WorkspaceRole is WorkspaceRole.Owner or WorkspaceRole.Collaborator)
        {
            userId = id;
            return true;
        }

        userId = default;
        return false;
    }

    private static bool CanRead(Principal actor) =>
        actor.Kind == PrincipalKind.System
        || (actor.Kind == PrincipalKind.User
            && actor.UserId is not null
            && actor.WorkspaceRole is WorkspaceRole.Owner or WorkspaceRole.Collaborator or WorkspaceRole.Viewer);

    private static Sha256Digest ComputeDigest(string text) =>
        Sha256Digest.Compute(Encoding.UTF8.GetBytes(text));
}
