using Noe.Contracts.Ui;

namespace Noe.Web.Projections.Live;

public sealed record WorkspaceCliStatus(bool Available, bool SignedIn, bool OnDemand = false);

/// <summary>For the initiating owner’s circuit only. Never persist or broadcast the authorization prompt.</summary>
public sealed class CliLoginPrompt(Uri url, string? deviceCode)
{
    public Uri Url { get; } = url;
    public string? DeviceCode { get; } = deviceCode;
}

public interface IWorkspaceCliLogin
{
    WorkspaceCliStatus Status(ViewerContext viewer, TeamSubscriptionKind kind, string? accountId = null);

    Task<WorkspaceCliStatus> StatusAsync(ViewerContext viewer, TeamSubscriptionKind kind, CancellationToken ct, string? accountId = null) =>
        Task.FromResult(Status(viewer, kind, accountId));

    Task ImportOpenCodeAsync(ViewerContext viewer, string credentials,
        Func<CancellationToken, Task<bool>> sessionIsCurrent, CancellationToken ct, string? accountId = null) =>
        Task.FromException(new NotSupportedException());

    Task SignInAsync(ViewerContext viewer, TeamSubscriptionKind kind,
        Func<CliLoginPrompt, CancellationToken, Task<string?>> prompt,
        Func<CancellationToken, Task<bool>> sessionIsCurrent, CancellationToken ct, string? accountId = null);
}
