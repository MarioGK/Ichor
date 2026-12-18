using Noe.Contracts.Policy;
using Noe.Primitives;

namespace Noe.Abstractions.Policy;

public interface IPolicyEngine
{
    ValueTask<PolicySnapshot> GetEffectiveAsync(ProjectId project, GitRevision trustedBase, CancellationToken ct);
    ValueTask<Decision> AuthorizeAsync(Principal principal, Capability capability, ResourceRef resource, CancellationToken ct);
    ValueTask<Decision> AuthorizeHandlerAsync(HandlerVersionId handler, Capability capability, ResourceRef resource, CancellationToken ct);
    ValueTask<ProtectedPathResult> EvaluateProtectedPathsAsync(RoundKey round, IReadOnlyList<string> changedPaths, CancellationToken ct);
    ValueTask<GrantSet> IssueExecutionGrantsAsync(GrantRequest request, CancellationToken ct);

    /// <summary>Check the allowlist and resolved addresses on every hop. Never forward secrets across origins.</summary>
    ValueTask<OutboundDecision> AuthorizeOutboundAsync(HandlerVersionId handler, Uri destination, CancellationToken ct);
}
