using System.Text;
using Microsoft.AspNetCore.Components;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Options;
using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;
using Noe.Primitives;

namespace Noe.Web.Sse;

/// <summary>
/// A short-lived Datastar SSE response for <c>GET /frag/*</c> (and command results that patch inline): writes the
/// queued <c>datastar-patch-elements</c> / <c>datastar-patch-signals</c> events in order, flushes once, completes.
/// </summary>
/// <example>
/// <code>
/// app.MapGet("/frag/p/{slug}", (string slug) => DatastarFragmentResult.Create()
///     .PatchComponent&lt;ProjectMain&gt;(ParameterView.FromDictionary(new() { ["Slug"] = slug }), "#main", PatchMode.Inner)
///     .PatchSignals("""{"_title":"Project"}"""));
/// </code>
/// </example>
public sealed class DatastarFragmentResult : IResult, IStatusCodeHttpResult, IContentTypeHttpResult
{
    private readonly List<Func<IDatastarFrameStream, CancellationToken, ValueTask>> _actions = [];

    public int? StatusCode => StatusCodes.Status200OK;

    public string ContentType => NoeSseResponse.ContentType;

    /// <summary>Number of queued events.</summary>
    public int Count => _actions.Count;

    public static DatastarFragmentResult Create() => new();

    public DatastarFragmentResult PatchElements(PatchElements patch)
    {
        ArgumentNullException.ThrowIfNull(patch);
        _actions.Add((stream, ct) => stream.PatchElementsAsync(patch, eventId: null, ct));
        return this;
    }

    public DatastarFragmentResult PatchElements(
        string html,
        string? selector = null,
        PatchMode mode = PatchMode.Outer,
        bool useViewTransition = false) =>
        PatchElements(Contracts.Ui.PatchElements.FromHtml(html, selector, mode, useViewTransition));

    /// <summary>Renders <typeparamref name="TComponent"/> with the pooled <see cref="IRazorFragmentRenderer"/> at execution time.</summary>
    public DatastarFragmentResult PatchComponent<TComponent>(
        ParameterView parameters,
        string? selector = null,
        PatchMode mode = PatchMode.Outer)
        where TComponent : IComponent
    {
        _actions.Add((stream, ct) => stream.PatchElementsAsync<TComponent>(selector, mode, parameters, eventId: null, ct));
        return this;
    }

    /// <summary>Removes the elements matched by <paramref name="selector"/>.</summary>
    public DatastarFragmentResult Remove(string selector)
    {
        ArgumentException.ThrowIfNullOrEmpty(selector);
        return PatchElements(new PatchElements(ReadOnlyMemory<byte>.Empty, selector, PatchMode.Remove));
    }

    public DatastarFragmentResult PatchSignals(ReadOnlyMemory<byte> signalsJsonUtf8, bool onlyIfMissing = false)
    {
        _actions.Add((stream, ct) => stream.PatchSignalsAsync(signalsJsonUtf8, onlyIfMissing, eventId: null, ct));
        return this;
    }

    public DatastarFragmentResult PatchSignals(string signalsJson, bool onlyIfMissing = false)
    {
        ArgumentNullException.ThrowIfNull(signalsJson);
        return PatchSignals(Encoding.UTF8.GetBytes(signalsJson), onlyIfMissing);
    }

    public async Task ExecuteAsync(HttpContext httpContext)
    {
        ArgumentNullException.ThrowIfNull(httpContext);
        CancellationToken ct = httpContext.RequestAborted;
        IServiceProvider services = httpContext.RequestServices;

        IDatastarFrameStream stream = services.GetService<IDatastarStreamFactory>() is { } factory
            ? factory.Create(httpContext.Response.BodyWriter)
            : new PipeDatastarStream(
                httpContext.Response.BodyWriter,
                services.GetService<IRazorFragmentRenderer>(),
                services.GetService<IOptions<NoeWebOptions>>()?.Value.FlushTimeout,
                services.GetService<TimeProvider>());

        NoeSseResponse.Prepare(httpContext);
        await using (stream.ConfigureAwait(false))
        {
            stream.AutoFlush = false;
            try
            {
                foreach (var action in _actions)
                    await action(stream, ct).ConfigureAwait(false);

                await stream.FlushAsync(ct).ConfigureAwait(false);
            }
            catch (OperationCanceledException)
            {
                // The client navigated away (request aborted or response reader completed): nothing left to deliver.
            }
        }
    }
}
