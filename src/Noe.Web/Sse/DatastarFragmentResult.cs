using System.Buffers;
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
    private int _count;
    private FragmentAction _first;
    private List<FragmentAction>? _extra;

    public int? StatusCode => StatusCodes.Status200OK;

    public string ContentType => NoeSseResponse.ContentType;

    /// <summary>Number of queued events.</summary>
    public int Count => _count;

    public static DatastarFragmentResult Create() => new();

    public DatastarFragmentResult PatchElements(PatchElements patch)
    {
        ArgumentNullException.ThrowIfNull(patch);
        Add(FragmentAction.ForPatchRecord(patch));
        return this;
    }

    public DatastarFragmentResult PatchElements(
        string html,
        string? selector = null,
        PatchMode mode = PatchMode.Outer,
        bool useViewTransition = false)
    {
        ArgumentNullException.ThrowIfNull(html);
        Add(FragmentAction.ForHtml(html, selector, mode, useViewTransition));
        return this;
    }

    /// <summary>Renders <typeparamref name="TComponent"/> with the pooled <see cref="IRazorFragmentRenderer"/> at execution time.</summary>
    public DatastarFragmentResult PatchComponent<TComponent>(
        ParameterView parameters,
        string? selector = null,
        PatchMode mode = PatchMode.Outer)
        where TComponent : IComponent
    {
        Add(FragmentAction.ForComponent(ComponentInvoker<TComponent>.Invoke, parameters, selector, mode));
        return this;
    }

    /// <summary>Removes the elements matched by <paramref name="selector"/>.</summary>
    public DatastarFragmentResult Remove(string selector)
    {
        ArgumentException.ThrowIfNullOrEmpty(selector);
        Add(FragmentAction.ForRemove(selector));
        return this;
    }

    public DatastarFragmentResult PatchSignals(ReadOnlyMemory<byte> signalsJsonUtf8, bool onlyIfMissing = false)
    {
        Add(FragmentAction.ForSignalsBytes(signalsJsonUtf8, onlyIfMissing));
        return this;
    }

    public DatastarFragmentResult PatchSignals(string signalsJson, bool onlyIfMissing = false)
    {
        ArgumentNullException.ThrowIfNull(signalsJson);
        Add(FragmentAction.ForSignalsString(signalsJson, onlyIfMissing));
        return this;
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
        byte[]? utf8Buffer = null;
        await using (stream.ConfigureAwait(false))
        {
            stream.AutoFlush = false;
            PipeDatastarStream? pipeStream = stream as PipeDatastarStream;
            try
            {
                if (_count > 0)
                {
                    await ExecuteActionAsync(in _first, stream, pipeStream, ref utf8Buffer, ct).ConfigureAwait(false);
                    if (_extra is not null)
                    {
                        for (int i = 0; i < _extra.Count; i++)
                        {
                            FragmentAction action = _extra[i];
                            await ExecuteActionAsync(in action, stream, pipeStream, ref utf8Buffer, ct).ConfigureAwait(false);
                        }
                    }
                }

                await stream.FlushAsync(ct).ConfigureAwait(false);
            }
            catch (OperationCanceledException)
            {
                // The client navigated away (request aborted or response reader completed): nothing left to deliver.
            }
            finally
            {
                if (utf8Buffer is not null)
                    ArrayPool<byte>.Shared.Return(utf8Buffer);
            }
        }
    }

    private void Add(in FragmentAction action)
    {
        if (_count == 0)
            _first = action;
        else
            (_extra ??= new List<FragmentAction>(3)).Add(action);

        _count++;
    }

    private static ValueTask ExecuteActionAsync(
        in FragmentAction action,
        IDatastarFrameStream stream,
        PipeDatastarStream? pipeStream,
        ref byte[]? utf8Buffer,
        CancellationToken ct)
    {
        switch (action.Kind)
        {
            case ActionKind.PatchElementsRecord:
                return stream.PatchElementsAsync((PatchElements)action.Payload!, eventId: null, ct);

            case ActionKind.PatchElementsHtml:
            {
                ReadOnlyMemory<byte> html = EncodeUtf8((string)action.Payload!, ref utf8Buffer);
                return pipeStream is not null
                    ? pipeStream.PatchElementsDirectAsync(html.Span, action.Selector, action.Mode, action.Flag, eventId: null, ct)
                    : stream.PatchElementsAsync(new PatchElements(html, action.Selector, action.Mode, action.Flag), eventId: null, ct);
            }

            case ActionKind.PatchComponent:
                return ((Func<IDatastarFrameStream, string?, PatchMode, ParameterView, CancellationToken, ValueTask>)action.Payload!)(
                    stream, action.Selector, action.Mode, action.Parameters, ct);

            case ActionKind.Remove:
                return pipeStream is not null
                    ? pipeStream.PatchElementsDirectAsync(ReadOnlySpan<byte>.Empty, action.Selector, PatchMode.Remove, useViewTransition: false, eventId: null, ct)
                    : stream.PatchElementsAsync(new PatchElements(ReadOnlyMemory<byte>.Empty, action.Selector, PatchMode.Remove), eventId: null, ct);

            case ActionKind.PatchSignalsBytes:
                return stream.PatchSignalsAsync(action.Bytes, action.Flag, eventId: null, ct);

            case ActionKind.PatchSignalsString:
            {
                ReadOnlyMemory<byte> signals = EncodeUtf8((string)action.Payload!, ref utf8Buffer);
                return pipeStream is not null
                    ? pipeStream.PatchSignalsDirectAsync(signals.Span, action.Flag, eventId: null, ct)
                    : stream.PatchSignalsAsync(signals, action.Flag, eventId: null, ct);
            }

            default:
                throw new InvalidOperationException($"Unknown Datastar fragment action kind: {action.Kind}.");
        }
    }

    private static ReadOnlyMemory<byte> EncodeUtf8(string text, ref byte[]? rentedBuffer)
    {
        if (text.Length == 0)
            return ReadOnlyMemory<byte>.Empty;

        int maxByteCount = Encoding.UTF8.GetMaxByteCount(text.Length);
        if (rentedBuffer is null || rentedBuffer.Length < maxByteCount)
        {
            if (rentedBuffer is not null)
                ArrayPool<byte>.Shared.Return(rentedBuffer);
            rentedBuffer = ArrayPool<byte>.Shared.Rent(maxByteCount);
        }

        int written = Encoding.UTF8.GetBytes(text, rentedBuffer);
        return rentedBuffer.AsMemory(0, written);
    }

    private static class ComponentInvoker<TComponent>
        where TComponent : IComponent
    {
        public static readonly Func<IDatastarFrameStream, string?, PatchMode, ParameterView, CancellationToken, ValueTask> Invoke =
            static (stream, selector, mode, parameters, ct) =>
                stream.PatchElementsAsync<TComponent>(selector, mode, parameters, eventId: null, ct);
    }

    private enum ActionKind : byte
    {
        PatchElementsRecord = 1,
        PatchElementsHtml = 2,
        PatchComponent = 3,
        Remove = 4,
        PatchSignalsBytes = 5,
        PatchSignalsString = 6,
    }

    private readonly struct FragmentAction
    {
        public readonly ActionKind Kind;
        public readonly PatchMode Mode;
        public readonly bool Flag;
        public readonly object? Payload;
        public readonly string? Selector;
        public readonly ReadOnlyMemory<byte> Bytes;
        public readonly ParameterView Parameters;

        private FragmentAction(
            ActionKind kind,
            PatchMode mode = PatchMode.Outer,
            bool flag = false,
            object? payload = null,
            string? selector = null,
            ReadOnlyMemory<byte> bytes = default,
            ParameterView parameters = default)
        {
            Kind = kind;
            Mode = mode;
            Flag = flag;
            Payload = payload;
            Selector = selector;
            Bytes = bytes;
            Parameters = parameters;
        }

        public static FragmentAction ForPatchRecord(PatchElements patch) =>
            new(ActionKind.PatchElementsRecord, payload: patch);

        public static FragmentAction ForHtml(string html, string? selector, PatchMode mode, bool useViewTransition) =>
            new(ActionKind.PatchElementsHtml, mode: mode, flag: useViewTransition, payload: html, selector: selector);

        public static FragmentAction ForComponent(
            Func<IDatastarFrameStream, string?, PatchMode, ParameterView, CancellationToken, ValueTask> invoker,
            ParameterView parameters,
            string? selector,
            PatchMode mode) =>
            new(ActionKind.PatchComponent, mode: mode, payload: invoker, selector: selector, parameters: parameters);

        public static FragmentAction ForRemove(string selector) =>
            new(ActionKind.Remove, mode: PatchMode.Remove, selector: selector);

        public static FragmentAction ForSignalsBytes(ReadOnlyMemory<byte> signalsJsonUtf8, bool onlyIfMissing) =>
            new(ActionKind.PatchSignalsBytes, flag: onlyIfMissing, bytes: signalsJsonUtf8);

        public static FragmentAction ForSignalsString(string signalsJson, bool onlyIfMissing) =>
            new(ActionKind.PatchSignalsString, flag: onlyIfMissing, payload: signalsJson);
    }
}
