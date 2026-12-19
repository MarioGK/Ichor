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
    WorkspaceCliStatus Status(ViewerContext viewer, TeamSubscriptionKind kind);

    Task SignInAsync(ViewerContext viewer, TeamSubscriptionKind kind,
        Func<CliLoginPrompt, CancellationToken, Task<string?>> prompt,
        Func<CancellationToken, Task<bool>> sessionIsCurrent, CancellationToken ct);
}
