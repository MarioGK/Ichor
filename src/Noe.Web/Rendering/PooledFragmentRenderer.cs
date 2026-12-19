using System.Text;
using System.Threading.Channels;
using Microsoft.AspNetCore.Components;
using Microsoft.AspNetCore.Components.Web;
using Microsoft.AspNetCore.Components.Web.HtmlRendering;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;
using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;

namespace Noe.Web.Rendering;

/// <summary>
/// Default <see cref="IRazorFragmentRenderer"/>: a bounded pool of <see cref="HtmlRenderer"/> instances, each in its
/// own DI scope (plan §18.2). Fragment components are rendered statically on the renderer's dispatcher.
/// </summary>
/// <remarks>
/// <para>F01 proved that <see cref="HtmlRenderer"/> keeps every root component alive until it is disposed, so each
/// lease is recycled (renderer and scope disposed, recreated lazily) after
/// <see cref="NoeWebOptions.RecycleAfterRenders"/> renders, and immediately after a faulted render.</para>
/// <para>A lease always goes back to the pool: a failed render or a failed recycle never shrinks it.</para>
/// </remarks>
public sealed class PooledFragmentRenderer : IRazorFragmentRenderer, IAsyncDisposable, IDisposable
{
    private readonly IServiceScopeFactory _scopeFactory;
    private readonly ILoggerFactory _loggerFactory;
    private readonly ILogger _logger;
    private readonly Channel<RendererLease> _pool;
    private readonly int _poolSize;
    private readonly int _recycleAfter;
    private long _renderersCreated;
    private long _renderersDisposed;
    private long _recycles;
    private int _disposed;

    public PooledFragmentRenderer(IServiceScopeFactory scopeFactory, IOptions<NoeWebOptions> options, ILoggerFactory? loggerFactory = null)
    {
        ArgumentNullException.ThrowIfNull(scopeFactory);
        ArgumentNullException.ThrowIfNull(options);

        NoeWebOptions value = options.Value;
        int poolSize = value.RendererPoolSize > 0 ? value.RendererPoolSize : NoeWebOptions.DefaultRendererPoolSize;
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(value.RecycleAfterRenders, nameof(options));

        _scopeFactory = scopeFactory;
        _loggerFactory = loggerFactory ?? NullLoggerFactory.Instance;
        _logger = _loggerFactory.CreateLogger<PooledFragmentRenderer>();
        _poolSize = poolSize;
        _recycleAfter = value.RecycleAfterRenders;
        _pool = Channel.CreateBounded<RendererLease>(new BoundedChannelOptions(poolSize)
        {
            SingleReader = false,
            SingleWriter = false,
            FullMode = BoundedChannelFullMode.Wait,
        });

        for (int i = 0; i < poolSize; i++)
            _pool.Writer.TryWrite(new RendererLease());
    }

    /// <summary>Number of pooled renderers (each with its own DI scope).</summary>
    public int PoolSize => _poolSize;

    /// <summary>Renders after which a lease's renderer is disposed and recreated.</summary>
    public int RecycleAfterRenders => _recycleAfter;

    /// <summary>Total <see cref="HtmlRenderer"/> instances created so far.</summary>
    public long RenderersCreated => Interlocked.Read(ref _renderersCreated);

    /// <summary>Total <see cref="HtmlRenderer"/> instances disposed so far (recycles plus pool disposal).</summary>
    public long RenderersDisposed => Interlocked.Read(ref _renderersDisposed);

    /// <summary>Total recycles (threshold reached or faulted render).</summary>
    public long Recycles => Interlocked.Read(ref _recycles);

    public bool IsDisposed => Volatile.Read(ref _disposed) != 0;

    public async ValueTask RenderAsync<TComponent>(TextWriter destination, ParameterView parameters, CancellationToken ct)
        where TComponent : IComponent
    {
        ArgumentNullException.ThrowIfNull(destination);
        RendererLease lease = await AcquireAsync(ct).ConfigureAwait(false);
        bool faulted = true;
        try
        {
            HtmlRenderer renderer = EnsureRenderer(lease);
            lease.BeginRender(typeof(TComponent), parameters, destination);
            await renderer.Dispatcher.InvokeAsync(lease.RenderToDestinationCallback).ConfigureAwait(false);
            faulted = false;
        }
        finally
        {
            lease.ClearRenderState();
            await ReleaseAsync(lease, faulted).ConfigureAwait(false);
        }
    }

    public async ValueTask<PooledHtml> RenderToBufferAsync<TComponent>(ParameterView parameters, CancellationToken ct)
        where TComponent : IComponent
    {
        RendererLease lease = await AcquireAsync(ct).ConfigureAwait(false);
        PooledByteBufferWriter buffer = lease.Buffer;
        bool faulted = true;
        try
        {
            buffer.Prepare(lease.BufferSizeHint);
            HtmlRenderer renderer = EnsureRenderer(lease);
            lease.BeginRender(typeof(TComponent), parameters);
            await renderer.Dispatcher.InvokeAsync(lease.RenderToBufferCallback).ConfigureAwait(false);

            lease.ObserveRenderedSize(buffer.WrittenCount);
            faulted = false;
            return buffer.DetachToPooledHtml();
        }
        finally
        {
            lease.ClearRenderState();
            buffer.ResetOrShed(RendererLease.MaxBufferHint);
            await ReleaseAsync(lease, faulted).ConfigureAwait(false);
        }
    }

    /// <summary>Renders a component to a UTF-16 string (diagnostics, tests and full-page fallbacks).</summary>
    public async ValueTask<string> RenderToStringAsync<TComponent>(ParameterView parameters, CancellationToken ct)
        where TComponent : IComponent
    {
        RendererLease lease = await AcquireAsync(ct).ConfigureAwait(false);
        PooledByteBufferWriter buffer = lease.Buffer;
        bool faulted = true;
        try
        {
            buffer.Prepare(lease.BufferSizeHint);
            HtmlRenderer renderer = EnsureRenderer(lease);
            lease.BeginRender(typeof(TComponent), parameters);
            await renderer.Dispatcher.InvokeAsync(lease.RenderToBufferCallback).ConfigureAwait(false);

            int written = buffer.WrittenCount;
            lease.ObserveRenderedSize(written);
            string html = written == 0 ? string.Empty : Encoding.UTF8.GetString(buffer.WrittenSpan);
            faulted = false;
            return html;
        }
        finally
        {
            lease.ClearRenderState();
            buffer.ResetOrShed(RendererLease.MaxBufferHint);
            await ReleaseAsync(lease, faulted).ConfigureAwait(false);
        }
    }

    /// <summary>
    /// Renders directly into the lease's reusable buffer and copies once to an exact-size UTF-8 array for
    /// <see cref="NoeFragmentCache"/>, avoiding intermediate <see cref="PooledHtml"/> and pool churn.
    /// </summary>
    internal async ValueTask<byte[]> RenderToOwnedBytesAsync<TComponent>(ParameterView parameters, CancellationToken ct)
        where TComponent : IComponent
    {
        RendererLease lease = await AcquireAsync(ct).ConfigureAwait(false);
        PooledByteBufferWriter buffer = lease.Buffer;
        bool faulted = true;
        try
        {
            buffer.Prepare(lease.BufferSizeHint);
            HtmlRenderer renderer = EnsureRenderer(lease);
            lease.BeginRender(typeof(TComponent), parameters);
            await renderer.Dispatcher.InvokeAsync(lease.RenderToBufferCallback).ConfigureAwait(false);

            int written = buffer.WrittenCount;
            lease.ObserveRenderedSize(written);
            byte[] copy = written == 0 ? [] : buffer.ToArray();
            faulted = false;
            return copy;
        }
        finally
        {
            lease.ClearRenderState();
            buffer.ResetOrShed(RendererLease.MaxBufferHint);
            await ReleaseAsync(lease, faulted).ConfigureAwait(false);
        }
    }

    public async ValueTask DisposeAsync()
    {
        if (Interlocked.Exchange(ref _disposed, 1) != 0)
            return;

        // Idle leases are disposed here; a lease that is mid-render is disposed by ReleaseAsync when it returns,
        // because TryWrite fails on the completed channel.
        _pool.Writer.TryComplete();
        while (_pool.Reader.TryRead(out RendererLease? lease))
            await DisposeLeaseAsync(lease).ConfigureAwait(false);
    }

    /// <summary>Synchronous disposal for hosts that dispose the container synchronously; nothing here needs a context.</summary>
    public void Dispose() => DisposeAsync().AsTask().GetAwaiter().GetResult();

    private ValueTask<RendererLease> AcquireAsync(CancellationToken ct)
    {
        ObjectDisposedException.ThrowIf(IsDisposed, this);
        if (ct.IsCancellationRequested)
            return ValueTask.FromCanceled<RendererLease>(ct);

        if (_pool.Reader.TryRead(out RendererLease? lease))
        {
            if (IsDisposed)
                return DisposeLeaseAndThrowAsync(lease);

            return ValueTask.FromResult(lease);
        }

        return AcquireSlowAsync(ct);
    }

    private async ValueTask<RendererLease> AcquireSlowAsync(CancellationToken ct)
    {
        try
        {
            RendererLease lease = await _pool.Reader.ReadAsync(ct).ConfigureAwait(false);
            if (IsDisposed)
            {
                await DisposeLeaseAsync(lease).ConfigureAwait(false);
                throw new ObjectDisposedException(nameof(PooledFragmentRenderer));
            }

            return lease;
        }
        catch (ChannelClosedException)
        {
            throw new ObjectDisposedException(nameof(PooledFragmentRenderer));
        }
    }

    private async ValueTask<RendererLease> DisposeLeaseAndThrowAsync(RendererLease lease)
    {
        await DisposeLeaseAsync(lease).ConfigureAwait(false);
        throw new ObjectDisposedException(nameof(PooledFragmentRenderer));
    }

    private HtmlRenderer EnsureRenderer(RendererLease lease)
    {
        if (lease.Renderer is { } existing)
            return existing;

        AsyncServiceScope scope = _scopeFactory.CreateAsyncScope();
        try
        {
            var renderer = new HtmlRenderer(scope.ServiceProvider, _loggerFactory);
            lease.Attach(scope, renderer);
            Interlocked.Increment(ref _renderersCreated);
            return renderer;
        }
        catch
        {
            scope.Dispose();
            throw;
        }
    }

    private ValueTask ReleaseAsync(RendererLease lease, bool faulted)
    {
        if (!faulted && lease.Renderer is not null)
        {
            int nextCount = lease.RenderCount + 1;
            if (nextCount < _recycleAfter)
            {
                lease.RenderCount = nextCount;
                if (!IsDisposed && _pool.Writer.TryWrite(lease))
                    return ValueTask.CompletedTask;

                return DisposeLeaseAsync(lease);
            }
        }

        return ReleaseSlowAsync(lease, faulted);
    }

    private async ValueTask ReleaseSlowAsync(RendererLease lease, bool faulted)
    {
        try
        {
            if (lease.Renderer is not null)
            {
                lease.RenderCount++;
                if (faulted || lease.RenderCount >= _recycleAfter)
                {
                    Interlocked.Increment(ref _recycles);
                    await DisposeRendererAsync(lease).ConfigureAwait(false);
                }
            }
        }
        catch (Exception ex)
        {
            // DisposeRendererAsync already detached the lease; a failed dispose must never shrink the pool.
            _logger.LogWarning(ex, "Recycling a pooled HtmlRenderer failed; the lease was reset.");
        }
        finally
        {
            if (IsDisposed || !_pool.Writer.TryWrite(lease))
                await DisposeLeaseAsync(lease).ConfigureAwait(false);
        }
    }

    private async ValueTask DisposeLeaseAsync(RendererLease lease)
    {
        try
        {
            await DisposeRendererAsync(lease).ConfigureAwait(false);
        }
        finally
        {
            lease.Buffer.Dispose();
        }
    }

    private async ValueTask DisposeRendererAsync(RendererLease lease)
    {
        (HtmlRenderer? renderer, AsyncServiceScope? scope) = lease.Detach();
        try
        {
            if (renderer is not null)
            {
                Interlocked.Increment(ref _renderersDisposed);
                await renderer.DisposeAsync().ConfigureAwait(false);
            }
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "Disposing a pooled HtmlRenderer failed.");
        }
        finally
        {
            if (scope is { } s)
            {
                try
                {
                    await s.DisposeAsync().ConfigureAwait(false);
                }
                catch (Exception ex)
                {
                    _logger.LogWarning(ex, "Disposing a pooled HtmlRenderer scope failed.");
                }
            }
        }
    }

    /// <summary>
    /// One pooled renderer slot. Strictly exclusively owned by the single caller that dequeued it from
    /// <see cref="_pool"/> (or by <see cref="DisposeAsync"/> once drained), with happens-before guaranteed by
    /// <see cref="Channel{T}"/>, so no per-lease lock is needed.
    /// </summary>
    private sealed class RendererLease
    {
        public const int MinBufferHint = 1024;
        public const int MaxBufferHint = 64 * 1024;

        private AsyncServiceScope? _scope;
        private HtmlRenderer? _renderer;
        private int _bufferSizeHint = MinBufferHint;
        private Type? _componentType;
        private ParameterView _parameters;
        private TextWriter? _destination;

        public RendererLease()
        {
            RenderToBufferCallback = RenderToBufferOnDispatcherAsync;
            RenderToDestinationCallback = RenderToDestinationOnDispatcherAsync;
        }

        public HtmlRenderer? Renderer => _renderer;

        public int RenderCount { get; set; }

        public Utf8BufferTextWriter Writer { get; } = new();

        public PooledByteBufferWriter Buffer { get; } = PooledByteBufferWriter.CreateReusable();

        public Func<Task> RenderToBufferCallback { get; }

        public Func<Task> RenderToDestinationCallback { get; }

        public int BufferSizeHint => _bufferSizeHint;

        public void BeginRender(Type componentType, ParameterView parameters)
        {
            _componentType = componentType;
            _parameters = parameters;
        }

        public void BeginRender(Type componentType, ParameterView parameters, TextWriter destination)
        {
            _componentType = componentType;
            _parameters = parameters;
            _destination = destination;
        }

        public void ClearRenderState()
        {
            _componentType = null;
            _parameters = default;
            _destination = null;
        }

        public void ObserveRenderedSize(int bytes)
        {
            // Track a rough high-water mark so the next render rarely regrows its rented buffer.
            int hint = Math.Clamp(bytes + (bytes >> 2), MinBufferHint, MaxBufferHint);
            if (hint > _bufferSizeHint)
                _bufferSizeHint = hint;
        }

        public void Attach(AsyncServiceScope scope, HtmlRenderer renderer)
        {
            _scope = scope;
            _renderer = renderer;
            RenderCount = 0;
        }

        public (HtmlRenderer? Renderer, AsyncServiceScope? Scope) Detach()
        {
            var detached = (_renderer, _scope);
            _renderer = null;
            _scope = null;
            RenderCount = 0;
            return detached;
        }

        private Task RenderToBufferOnDispatcherAsync()
        {
            HtmlRenderer renderer = _renderer!;
            Type componentType = _componentType!;
            ParameterView parameters = _parameters;
            _componentType = null;
            _parameters = default;

            HtmlRootComponent root = renderer.BeginRenderingComponent(componentType, parameters);
            Task quiescence = root.QuiescenceTask;
            if (quiescence.IsCompletedSuccessfully)
            {
                WriteToBuffer(root);
                return Task.CompletedTask;
            }

            if (quiescence.IsFaulted || quiescence.IsCanceled)
                return quiescence;

            return FinishRenderToBufferAsync(root, quiescence);
        }

        private async Task FinishRenderToBufferAsync(HtmlRootComponent root, Task quiescence)
        {
            // No ConfigureAwait(false) here: WriteHtmlTo must run on the renderer's dispatcher.
            await quiescence;
            WriteToBuffer(root);
        }

        private void WriteToBuffer(HtmlRootComponent root)
        {
            Writer.Reset(Buffer);
            try
            {
                root.WriteHtmlTo(Writer);
            }
            finally
            {
                Writer.Detach();
            }
        }

        private Task RenderToDestinationOnDispatcherAsync()
        {
            HtmlRenderer renderer = _renderer!;
            Type componentType = _componentType!;
            ParameterView parameters = _parameters;
            TextWriter destination = _destination!;
            _componentType = null;
            _parameters = default;
            _destination = null;

            HtmlRootComponent root = renderer.BeginRenderingComponent(componentType, parameters);
            Task quiescence = root.QuiescenceTask;
            if (quiescence.IsCompletedSuccessfully)
            {
                root.WriteHtmlTo(destination);
                return Task.CompletedTask;
            }

            if (quiescence.IsFaulted || quiescence.IsCanceled)
                return quiescence;

            return FinishRenderToDestinationAsync(root, quiescence, destination);
        }

        private static async Task FinishRenderToDestinationAsync(HtmlRootComponent root, Task quiescence, TextWriter destination)
        {
            // No ConfigureAwait(false) here: WriteHtmlTo must run on the renderer's dispatcher.
            await quiescence;
            root.WriteHtmlTo(destination);
        }
    }
}
