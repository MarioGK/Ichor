using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Blazor.State;
using Noe.Web.Realtime;

namespace Noe.Web.Blazor.Adapters;

public sealed class NoeCircuitViewerAccessor(NoeCircuitContext circuit) : INoeBlazorViewerAccessor
{
    public async ValueTask<ViewerContext?> GetViewerAsync(CancellationToken ct = default)
    {
        await circuit.EnsureCapturedAsync(ct).ConfigureAwait(false);
        return await circuit.RefreshAndValidateAsync(ct).ConfigureAwait(false);
    }

    public Task<ViewerContext?> SwitchWorkspaceAsync(WorkspaceId workspaceId, CancellationToken ct = default) =>
        circuit.SwitchWorkspaceAsync(workspaceId, ct);
}
