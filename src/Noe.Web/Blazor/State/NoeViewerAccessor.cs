using System.Security.Claims;
using Microsoft.AspNetCore.Components.Authorization;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Options;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Projections;
using Noe.Web.Streaming;

namespace Noe.Web.Blazor.State;

/// <summary>
/// Resolves the signed-in viewer for a Blazor circuit. Wave 2 registers an authority-backed implementation; without
/// one, <see cref="NoeViewerResolution"/> falls back to authentication claims (least-privilege
/// <see cref="WorkspaceRole.Viewer"/>) and finally — only when <see cref="NoeWebOptions.AllowAnonymousLocalViewer"/>
/// is on — the seeded local demo viewer.
/// </summary>
public interface INoeBlazorViewerAccessor
{
    ValueTask<ViewerContext?> GetViewerAsync(CancellationToken ct = default);
}

internal static class NoeViewerResolution
{
    public static async ValueTask<ViewerContext?> ResolveAsync(IServiceProvider services, CancellationToken ct)
    {
        if (services.GetService<INoeBlazorViewerAccessor>() is { } accessor)
            return await accessor.GetViewerAsync(ct).ConfigureAwait(false);

        var web = services.GetService<IOptions<NoeWebOptions>>()?.Value;
        if (services.GetService<AuthenticationStateProvider>() is { } auth)
        {
            try
            {
                var state = await auth.GetAuthenticationStateAsync().ConfigureAwait(false);
                if (FromPrincipal(state.User, web?.WorkspaceClaimType) is { } viewer)
                    return viewer;
            }
            catch (InvalidOperationException)
            {
                // No authentication state outside a request/circuit (isolated renders).
            }
        }

        if (web?.AllowAnonymousLocalViewer == true)
        {
            var streaming = services.GetService<IOptions<NoeWebStreamingOptions>>()?.Value;
            var workspace = WorkspaceId.TryParse(streaming?.DemoWorkspaceId, out var ws) ? ws : SeededIds.Workspace;
            var user = UserId.TryParse(streaming?.DemoUserId, out var uid) ? uid : SeededIds.UserMario;
            return new ViewerContext(user, "Mario", "mario", workspace, WorkspaceRole.Owner);
        }

        return null;
    }

    private static ViewerContext? FromPrincipal(ClaimsPrincipal? user, string? workspaceClaimType)
    {
        if (user?.Identity?.IsAuthenticated != true)
            return null;

        var userClaim = user.FindFirstValue(ClaimTypes.NameIdentifier) ?? user.FindFirstValue("sub");
        var workspaceClaim = (workspaceClaimType is null ? null : user.FindFirstValue(workspaceClaimType))
            ?? user.FindFirstValue("noe:workspace_id");
        if (!UserId.TryParse(userClaim, out var userId) || !WorkspaceId.TryParse(workspaceClaim, out var workspaceId))
            return null;

        var name = user.FindFirstValue(ClaimTypes.Name) ?? user.Identity?.Name ?? userId.Value;
        var handle = user.FindFirstValue("preferred_username") ?? name;
        return new ViewerContext(userId, name, handle, workspaceId, WorkspaceRole.Viewer);
    }
}
