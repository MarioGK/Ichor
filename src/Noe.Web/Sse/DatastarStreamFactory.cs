using System.IO.Pipelines;
using Microsoft.Extensions.Options;
using Noe.Abstractions.Ui;

namespace Noe.Web.Sse;

/// <summary>Creates the Datastar emitter for a response body (swap point for alternative emitters).</summary>
public interface IDatastarStreamFactory
{
    IDatastarFrameStream Create(PipeWriter output, long initialEventId = 0);
}

/// <summary>Default factory: a <see cref="PipeDatastarStream"/> bound to the pooled fragment renderer and the configured flush timeout.</summary>
public sealed class DatastarStreamFactory(
    IRazorFragmentRenderer renderer,
    IOptions<NoeWebOptions> options,
    TimeProvider timeProvider) : IDatastarStreamFactory
{
    public IDatastarFrameStream Create(PipeWriter output, long initialEventId = 0) =>
        new PipeDatastarStream(output, renderer, options.Value.FlushTimeout, timeProvider, initialEventId, leaveOpen: true);
}
