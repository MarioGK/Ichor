using Noe.Abstractions.Ui;
using Noe.Contracts.Policy;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Pages.Onboarding;

namespace Noe.Web.Projections;

/// <summary>Optional view details beyond the core projections, shared by demo and live readers.</summary>
public interface INoeRichProjectionReader : INoeProjectionReader
{
    SeededChatEnrichment? GetChatEnrichment(ThreadId threadId);
    SeededNeedsYouMeta? GetNeedsYouMeta(RequestId requestId);
    IReadOnlyList<SeededThreadNavProjection> GetThreadNavItems(ProjectId? projectId = null);
    Task<SeededSidePaneDetail> GetSidePaneDetailAsync(ThreadId threadId, CancellationToken ct = default);
    IReadOnlyList<SeededMeshPeer> GetMeshPeers();
    SeededSandboxCostBreakdown GetSandboxCostBreakdown();
    IReadOnlyList<SeededWebhookDelivery> GetWebhookDeliveries();
    IReadOnlyList<SeededEventHandlerDetail> GetEventHandlerDetails();
    SeededEventReplayTrace GetEventReplayTrace();
    SeededWorkspaceDetail GetWorkspaceDetail();

    /// <summary>Reads settings for the active, authenticated workspace without an HTTP request context.</summary>
    ValueTask<SeededWorkspaceDetail> GetWorkspaceDetailAsync(
        ViewerContext viewer, CancellationToken ct = default, Principal? principal = null) =>
        ValueTask.FromResult(GetWorkspaceDetail());
    SeededAnalyticsDetail GetAnalyticsDetail();

    OnboardingReadiness GetOnboardingReadiness() => new();
}
