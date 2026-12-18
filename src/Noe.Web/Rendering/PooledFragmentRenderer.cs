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
    private readonly RendererLease[] _leases;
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
        _recycleAfter = value.RecycleAfterRenders;
        _pool = Channel.CreateBounded<RendererLease>(new BoundedChannelOptions(poolSize)
        {
            SingleReader = false,
            SingleWriter = false,
            FullMode = BoundedChannelFullMode.Wait,
        });

        _leases = new RendererLease[poolSize];
        for (int i = 0; i < poolSize; i++)
        {
            _leases[i] = new RendererLease();
            _pool.Writer.TryWrite(_leases[i]);
        }
    }

    /// <summary>Number of pooled renderers (each with its own DI scope).</summary>
    public int PoolSize => _leases.Length;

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
            await renderer.Dispatcher.InvokeAsync(async () =>
            {
                // No ConfigureAwait(false) here: WriteHtmlTo must run on the renderer's dispatcher.
                HtmlRootComponent root = await renderer.RenderComponentAsync<TComponent>(parameters);
                root.WriteHtmlTo(destination);
            }).ConfigureAwait(false);
            faulted = false;
        }
        finally
        {
            await ReleaseAsync(lease, faulted).ConfigureAwait(false);
        }
    }

    public async ValueTask<PooledHtml> RenderToBufferAsync<TComponent>(ParameterView parameters, CancellationToken ct)
        where TComponent : IComponent
    {
        RendererLease lease = await AcquireAsync(ct).ConfigureAwait(false);
        var buffer = new PooledByteBufferWriter(lease.BufferSizeHint);
        bool faulted = true;
        try
        {
            HtmlRenderer renderer = EnsureRenderer(lease);
            Utf8BufferTextWriter writer = lease.Writer;
            await renderer.Dispatcher.InvokeAsync(async () =>
            {
                writer.Reset(buffer);
                try
                {
                    HtmlRootComponent root = await renderer.RenderComponentAsync<TComponent>(parameters);
                    root.WriteHtmlTo(writer);
                }
                finally
                {
                    writer.Detach();
                }
            }).ConfigureAwait(false);

            lease.ObserveRenderedSize(buffer.WrittenCount);
            faulted = false;
            return buffer.DetachToPooledHtml();
        }
        finally
        {
            buffer.Dispose();
            await ReleaseAsync(lease, faulted).ConfigureAwait(false);
        }
    }

    /// <summary>Renders a component to a UTF-16 string (diagnostics, tests and full-page fallbacks).</summary>
    public async ValueTask<string> RenderToStringAsync<TComponent>(ParameterView parameters, CancellationToken ct)
        where TComponent : IComponent
    {
        using PooledHtml html = await RenderToBufferAsync<TComponent>(parameters, ct).ConfigureAwait(false);
        return html.ToHtmlString();
    }

    public async ValueTask DisposeAsync()
    {
        if (Interlocked.Exchange(ref _disposed, 1) != 0)
            return;

        // Idle leases are disposed here; a lease that is mid-render is disposed by ReleaseAsync when it returns,
        // because TryWrite fails on the completed channel.
        _pool.Writer.TryComplete();
        while (_pool.Reader.TryRead(out RendererLease? lease))
            await DisposeRendererAsync(lease).ConfigureAwait(false);
    }

    /// <summary>Synchronous disposal for hosts that dispose the container synchronously; nothing here needs a context.</summary>
    public void Dispose() => DisposeAsync().AsTask().GetAwaiter().GetResult();

    private async ValueTask<RendererLease> AcquireAsync(CancellationToken ct)
    {
        ObjectDisposedException.ThrowIf(IsDisposed, this);
        try
        {
            RendererLease lease = await _pool.Reader.ReadAsync(ct).ConfigureAwait(false);
            if (IsDisposed)
            {
                await DisposeRendererAsync(lease).ConfigureAwait(false);
                throw new ObjectDisposedException(nameof(PooledFragmentRenderer));
            }

            return lease;
        }
        catch (ChannelClosedException)
        {
            throw new ObjectDisposedException(nameof(PooledFragmentRenderer));
        }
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

    private async ValueTask ReleaseAsync(RendererLease lease, bool faulted)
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
                await DisposeRendererAsync(lease).ConfigureAwait(false);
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

    /// <summary>One pooled renderer slot. Only touched by the caller that holds it (or by pool disposal).</summary>
    private sealed class RendererLease
    {
        private const int MinBufferHint = 1024;
        private const int MaxBufferHint = 64 * 1024;
        private readonly Lock _gate = new();
        private AsyncServiceScope? _scope;
        private HtmlRenderer? _renderer;
        private int _bufferSizeHint = MinBufferHint;

        public HtmlRenderer? Renderer
        {
            get
            {
                lock (_gate)
                    return _renderer;
            }
        }

        public int RenderCount { get; set; }

        public Utf8BufferTextWriter Writer { get; } = new();

        public int BufferSizeHint => _bufferSizeHint;

        public void ObserveRenderedSize(int bytes)
        {
            // Track a rough high-water mark so the next render rarely regrows its rented buffer.
            int hint = Math.Clamp(bytes + (bytes >> 2), MinBufferHint, MaxBufferHint);
            if (hint > _bufferSizeHint)
                _bufferSizeHint = hint;
        }

        public void Attach(AsyncServiceScope scope, HtmlRenderer renderer)
        {
            lock (_gate)
            {
                _scope = scope;
                _renderer = renderer;
                RenderCount = 0;
            }
        }

        public (HtmlRenderer? Renderer, AsyncServiceScope? Scope) Detach()
        {
            lock (_gate)
            {
                var detached = (_renderer, _scope);
                _renderer = null;
                _scope = null;
                RenderCount = 0;
                return detached;
            }
        }
    }
}
