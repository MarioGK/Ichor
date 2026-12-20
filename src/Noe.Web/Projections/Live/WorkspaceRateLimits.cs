using Noe.Primitives;

namespace Noe.Web.Projections.Live;

/// <param name="Period">Length of the rolling window, when the provider reports it. Pacing needs it.</param>
/// <param name="Plan">Subscription plan label, such as "Max 20x", when the provider reports it.</param>
public sealed record WorkspaceRateWindow(string ProviderKey, string Pool, string Window, double UsedPercent,
    DateTimeOffset? ResetsAt, DateTimeOffset ObservedAt, TimeSpan? Period = null, string? Plan = null);

/// <summary>An account fact that is not a percentage, such as reset credits, a credit balance or a renewal date.</summary>
/// <param name="Pool">The pool row it belongs to. Account-wide facts use the provider's main pool.</param>
/// <param name="Kind">Stable kind for styling: <c>reset</c>, <c>credits</c>, <c>renewal</c>.</param>
/// <param name="Text">Short pill text, such as "2 reset credits".</param>
/// <param name="Detail">Longer text for the details drawer.</param>
/// <param name="At">The date the fact refers to, such as an expiry or renewal.</param>
public sealed record WorkspaceQuotaNote(string ProviderKey, string Pool, string Kind, string Text,
    string? Detail = null, DateTimeOffset? At = null);

public sealed record WorkspaceQuotaReport(IReadOnlyList<WorkspaceRateWindow> Windows, IReadOnlyList<WorkspaceQuotaNote> Notes)
{
    public static readonly WorkspaceQuotaReport Empty = new([], []);
}

public interface IWorkspaceRateLimits
{
    Task<IReadOnlyList<WorkspaceRateWindow>> ReadAsync(WorkspaceId workspace, bool refresh, CancellationToken ct);

    /// <summary>Windows plus account facts. Providers without facts keep the default.</summary>
    async Task<WorkspaceQuotaReport> ReadReportAsync(WorkspaceId workspace, bool refresh, CancellationToken ct) =>
        new(await ReadAsync(workspace, refresh, ct), []);
}
