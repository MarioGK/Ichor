using Noe.Primitives;

namespace Noe.Web.Projections.Live;

public sealed record WorkspaceRateWindow(string ProviderKey, string Pool, string Window, double UsedPercent,
    DateTimeOffset? ResetsAt, DateTimeOffset ObservedAt);

public interface IWorkspaceRateLimits
{
    Task<IReadOnlyList<WorkspaceRateWindow>> ReadAsync(WorkspaceId workspace, bool refresh, CancellationToken ct);
}
