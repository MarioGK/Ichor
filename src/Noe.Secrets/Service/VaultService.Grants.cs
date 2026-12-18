using Noe.Contracts.Policy;
using Noe.Primitives;

namespace Noe.Secrets.Service;

public sealed partial class VaultService
{
    private sealed record IssuedGrant(ExecutionGrant Grant, SecretId SecretId, PeerTrustLevel Tier);
    private readonly Dictionary<GrantId, IssuedGrant> _grants = [];

    private long Generation(PeerId peer) => _state.GrantGenerations.GetValueOrDefault(peer, 1L);

    private static bool CanGrant(VaultRecord row, PeerTrustLevel tier, ProjectId project, ProviderInstanceId provider)
    {
        var m = row.Metadata;
        if (tier != PeerTrustLevel.TrustedAdmin && (row.AdminOnly || Reserved.Contains(m.Name)))
            return false;
        return m.Scope switch
        {
            SecretScope.Project => m.ScopeId == project.Value,
            SecretScope.Provider => m.ScopeId == provider.Value,
            _ => true
        };
    }

    /// <summary>The authenticated peer principal supplies the tier and run. The admin assigns project and provider.</summary>
    public async ValueTask<NoeResult<ExecutionGrant>> IssueGrantAsync(Principal actor, SecretId secret,
        Principal recipient, ProjectId project, ProviderInstanceId provider, TimeSpan ttl, CancellationToken ct)
    {
        if (recipient.Kind != PrincipalKind.Peer || recipient.PeerId is not { } peer || peer == default ||
            recipient.PeerTrustLevel is not { } tier || !Enum.IsDefined(tier) ||
            recipient.RunId is not { } run || run == default || project == default || provider == default ||
            ttl <= TimeSpan.Zero || ttl > TimeSpan.FromHours(12))
            return Invalid<ExecutionGrant>();

        if (!(InstanceAdmin(actor) || WorkspaceOwner(actor)) || !await MembershipConfirmed(actor, ct))
            return Denied<ExecutionGrant>();
        long generation;
        WorkspaceId? owner;
        lock (_gate)
        {
            CheckOpen();
            generation = Generation(peer);
            if (!_state.Records.TryGetValue(secret, out var located))
                return Missing<ExecutionGrant>();
            // A workspace owner may grant only secrets its own workspace owns (T15-H1).
            if (!MayUse(actor, located))
                return Denied<ExecutionGrant>();
            owner = located.OwnerWorkspaceId;
        }
        var resource = new ResourceRef("secret", secret.Value, project, owner);
        if (!await Allowed(actor, "vault.grant", resource, ct) ||
            !await Allowed(recipient, "credential.execution_grant", resource, ct))
            return Denied<ExecutionGrant>();

        lock (_gate)
        {
            CheckOpen();
            if (!_state.Records.TryGetValue(secret, out var row))
                return Missing<ExecutionGrant>();
            // Authorization may have crossed a peer revocation. Never promote a stale request.
            if (generation != Generation(peer) || !MayUse(actor, row) || !CanGrant(row, tier, project, provider))
                return Denied<ExecutionGrant>();

            var now = _clock.GetUtcNow();
            var grant = new ExecutionGrant(GrantId.New(), peer, project, provider, run,
                new("credential.execution_grant", secret.Value), generation, now, now + ttl);
            _grants.Add(grant.GrantId, new(grant, secret, tier));
            ScheduleDeadline();
            return NoeResult<ExecutionGrant>.Success(grant);
        }
    }

    public async ValueTask<NoeResult<bool>> ResolveGrantAsync(Principal consumer, ExecutionGrant grant,
        ProjectId project, ProviderInstanceId provider, Action<ReadOnlySpan<byte>> consume, CancellationToken ct)
    {
        if (consumer.Kind != PrincipalKind.Peer || consumer.PeerId != grant.PeerId || consumer.RunId != grant.RunId ||
            project != grant.ProjectId || provider != grant.ProviderInstanceId ||
            !await Allowed(consumer, "credential.execution_grant", new("grant", grant.GrantId.Value, project), ct))
            return Denied<bool>();

        byte[] bytes;
        lock (_gate)
        {
            CheckOpen();
            if (!_grants.TryGetValue(grant.GrantId, out var issued) || issued.Grant != grant ||
                consumer.PeerTrustLevel != issued.Tier || grant.Generation != Generation(grant.PeerId) ||
                _clock.GetUtcNow() >= grant.ExpiresAt || !_state.Records.TryGetValue(issued.SecretId, out var row) ||
                !CanGrant(row, issued.Tier, project, provider))
                return Denied<bool>();
            bytes = Open(row.Identity(), row.Envelope);
        }
        return Deliver(bytes, consume, true);
    }

    public async ValueTask<NoeResult<long>> RevokePeerGrantsAsync(Principal actor, PeerId peer, CancellationToken ct)
    {
        if (peer == default)
            return Invalid<long>();
        if (!InstanceAdmin(actor) || !await Allowed(actor, "peer.revoke", new("peer", peer.Value), ct) || !SteppedUp(actor))
            return Denied<long>();

        lock (_gate)
        {
            CheckOpen();
            var next = checked(Generation(peer) + 1);
            Commit(_state with { GrantGenerations = _state.GrantGenerations.SetItem(peer, next) });
            foreach (var (id, issued) in _grants)
                if (issued.Grant.PeerId == peer)
                    _grants.Remove(id);
            foreach (var (id, request) in _requests)
                if (request.Target.TargetPeerId == peer)
                    RemoveRequest(id, request);
            return NoeResult<long>.Success(next);
        }
    }
}
