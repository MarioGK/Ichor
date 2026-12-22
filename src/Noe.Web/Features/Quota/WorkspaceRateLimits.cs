using Noe.Primitives;

namespace Noe.Web.Projections.Live;

/// <param name="Period">Length of the rolling window, when the provider reports it. Pacing needs it.</param>
/// <param name="Plan">Subscription plan label, such as "Max 20x", when the provider reports it.</param>
public sealed record WorkspaceRateWindow(string ProviderKey, string Pool, string Window, double UsedPercent,
    DateTimeOffset? ResetsAt, DateTimeOffset ObservedAt, TimeSpan? Period = null, string? Plan = null,
    string? AccountId = null, string? AccountLabel = null);

/// <summary>An account fact that is not a percentage, such as reset credits, a credit balance or a renewal date.</summary>
/// <param name="Pool">The pool row it belongs to. Account-wide facts use the provider's main pool.</param>
/// <param name="Kind">Stable kind for styling: <c>reset</c>, <c>credits</c>, <c>renewal</c>.</param>
/// <param name="Text">Short pill text, such as "2 reset credits".</param>
/// <param name="Detail">Longer text for the details drawer.</param>
/// <param name="At">The date the fact refers to, such as an expiry or renewal.</param>
public sealed record WorkspaceQuotaNote(string ProviderKey, string Pool, string Kind, string Text,
    string? Detail = null, DateTimeOffset? At = null, string? AccountId = null, string? AccountLabel = null)
{
    public IReadOnlyList<QuotaExpiry> Expiries { get; init; } = [];
}

public sealed record QuotaExpiry(string Label, DateTimeOffset? At);

/// <summary>Why a provider has no limits to show, so a missing row is never a silent gap.</summary>
/// <param name="Text">Short sentence for the page. Never contains account data or CLI output.</param>
/// <param name="NeedsSignIn">Signing in again fixes it.</param>
public sealed record WorkspaceQuotaIssue(string ProviderKey, string Text, bool NeedsSignIn,
    string? AccountId = null, string? AccountLabel = null);

/// <param name="Issue">Set only when <paramref name="Windows"/> is empty.</param>
public sealed record WorkspaceQuotaReport(IReadOnlyList<WorkspaceRateWindow> Windows, IReadOnlyList<WorkspaceQuotaNote> Notes,
    WorkspaceQuotaIssue? Issue = null, IReadOnlyList<WorkspaceQuotaIssue>? Issues = null)
{
    public static readonly WorkspaceQuotaReport Empty = new([], []);

    public static WorkspaceQuotaReport Missing(string providerKey, string text, bool needsSignIn = false,
        string? accountId = null, string? accountLabel = null) =>
        new([], [], new(providerKey, text, needsSignIn, accountId, accountLabel));

    public IEnumerable<WorkspaceQuotaIssue> AllIssues =>
        Issues is { Count: > 0 } list ? list : Issue is not null ? [Issue] : [];
}

public interface IWorkspaceRateLimits
{
    Task<IReadOnlyList<WorkspaceRateWindow>> ReadAsync(WorkspaceId workspace, bool refresh, CancellationToken ct);

    /// <summary>Windows plus account facts. Providers without facts keep the default.</summary>
    async Task<WorkspaceQuotaReport> ReadReportAsync(WorkspaceId workspace, bool refresh, CancellationToken ct) =>
        new(await ReadAsync(workspace, refresh, ct), []);
}
