using Noe.Abstractions.Ui;
using Noe.Primitives;
using Noe.Web.Pages.Onboarding;

namespace Noe.Web.Projections;

/// <summary>Optional view details beyond the core projections, shared by demo and live readers.</summary>
public interface INoeRichProjectionReader : INoeProjectionReader
{
    SeededChatEnrichment? GetChatEnrichment(ThreadId threadId);
    SeededNeedsYouMeta? GetNeedsYouMeta(RequestId requestId);
    IReadOnlyList<SeededThreadNavProjection> GetThreadNavItems(ProjectId? projectId = null);
    SeededSidePaneDetail GetSidePaneDetail(ThreadId threadId);
    IReadOnlyList<SeededMeshPeer> GetMeshPeers();
    SeededSandboxCostBreakdown GetSandboxCostBreakdown();
    IReadOnlyList<SeededWebhookDelivery> GetWebhookDeliveries();
    IReadOnlyList<SeededEventHandlerDetail> GetEventHandlerDetails();
    SeededEventReplayTrace GetEventReplayTrace();
    SeededWorkspaceDetail GetWorkspaceDetail();
    SeededAnalyticsDetail GetAnalyticsDetail();

    OnboardingReadiness GetOnboardingReadiness() => new();
}
