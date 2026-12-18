using Microsoft.AspNetCore.Components;
using Noe.Contracts.Ui;

namespace Noe.Abstractions.Ui;

public interface IRazorFragmentRenderer
{
    ValueTask RenderAsync<TComponent>(TextWriter destination, ParameterView parameters, CancellationToken ct)
        where TComponent : IComponent;

    ValueTask<PooledHtml> RenderToBufferAsync<TComponent>(ParameterView parameters, CancellationToken ct)
        where TComponent : IComponent;
}
