using System.Text;
using BenchmarkDotNet.Attributes;
using BenchmarkDotNet.Configs;
using BenchmarkDotNet.Jobs;
using BenchmarkDotNet.Toolchains.InProcess.Emit;
using Microsoft.AspNetCore.Components;
using Microsoft.AspNetCore.Components.Rendering;
using Microsoft.Extensions.DependencyInjection;
using Noe.Contracts.Ui;
using Noe.Web;
using Noe.Web.Components.Rendering;
using Noe.Web.Rendering;

namespace Noe.Benchmarks;

[MemoryDiagnoser]
[Config(typeof(O04BenchmarkConfig))]
public class O04FragmentRenderingBenchmarks
{
    private const string SampleMarkdown = """
        ## Build Summary

        Updated **PooledFragmentRenderer** and `NoeFragmentCache` to avoid duplicate buffer copies.
        See [design doc](https://example.com/docs/o04) and <https://status.example.com/run/42>.
        Untrusted <script>alert(1)</script> stays escaped and [bad](javascript:alert(1)) is neutralized.

        | Metric | Before | After |
        | --- | --- | --- |
        | Cache miss copy | 2x | 1x |
        | Lease buffer | new | reused |

        - [x] Eliminate double copy on miss
        - [x] Reuse per-lease buffer writer
        - [ ] Ship benchmark numbers

        ```csharp
        using PooledHtml html = await renderer.RenderToBufferAsync<BenchFragment>(parameters, ct);
        ```
        """;

    private ServiceProvider _services = null!;
    private PooledFragmentRenderer _renderer = null!;
    private NoeFragmentCache _hitCache = null!;
    private NoeFragmentCache _missCache = null!;
    private ParameterView _parameters;
    private FragmentCacheKey _hotKey;
    private FragmentCacheKey _missKey;
    private FragmentCacheKey[] _rotatingKeys = null!;
    private int _rotatingIndex;
    private long _missRevision;

    [GlobalSetup]
    public void Setup()
    {
        _services = new ServiceCollection()
            .AddNoeWebCore(o =>
            {
                o.RendererPoolSize = 4;
                o.RecycleAfterRenders = 4096;
            })
            .BuildServiceProvider();
        _renderer = _services.GetRequiredService<PooledFragmentRenderer>();

        _parameters = ParameterView.FromDictionary(new Dictionary<string, object?>
        {
            [nameof(BenchFragment.Id)] = "blk-o04-1",
            [nameof(BenchFragment.Title)] = "O04 Fragment Render",
            [nameof(BenchFragment.Body)] = "Streaming UTF-8 fragment payload with multibyte ✓ text.",
        });

        _hitCache = new NoeFragmentCache(maxBytes: 4 * 1024 * 1024, maxEntries: 1024);
        _missCache = new NoeFragmentCache(maxBytes: 4 * 1024 * 1024, maxEntries: 1024);

        byte[] payload = Encoding.UTF8.GetBytes(
            "<article id=\"blk-o04-1\" class=\"noe-frag\"><h3>O04 Fragment Render</h3><p>Streaming UTF-8 fragment payload with multibyte ✓ text.</p></article>");

        _rotatingKeys = new FragmentCacheKey[16];
        for (int i = 0; i < _rotatingKeys.Length; i++)
        {
            FragmentCacheKey key = FragmentCacheKey.For<BenchFragment>($"entity-{i}", 1);
            _rotatingKeys[i] = key;
            _hitCache.Set(key, payload);
        }

        _hotKey = _rotatingKeys[^1];
        _missKey = FragmentCacheKey.For<BenchFragment>("entity-missing", 99);
        _missRevision = 1;
    }

    [GlobalCleanup]
    public void Cleanup()
    {
        _renderer.Dispose();
        _services.Dispose();
    }

    [Benchmark]
    public int FragmentCache_TryGet_Hit_Hot()
    {
        return _hitCache.TryGet(_hotKey, out ReadOnlyMemory<byte> html) ? html.Length : 0;
    }

    [Benchmark]
    public int FragmentCache_TryGet_Hit_Rotating()
    {
        FragmentCacheKey key = _rotatingKeys[_rotatingIndex++ & 15];
        return _hitCache.TryGet(key, out ReadOnlyMemory<byte> html) ? html.Length : 0;
    }

    [Benchmark]
    public bool FragmentCache_TryGet_Miss()
    {
        return _hitCache.TryGet(_missKey, out _);
    }

    [Benchmark]
    public async ValueTask<int> FragmentCache_GetOrRender_Hit()
    {
        ReadOnlyMemory<byte> html = await _hitCache
            .GetOrRenderAsync<BenchFragment>(_renderer, _hotKey, _parameters, CancellationToken.None)
            .ConfigureAwait(false);
        return html.Length;
    }

    [Benchmark]
    public async ValueTask<int> FragmentCache_GetOrRender_Miss()
    {
        FragmentCacheKey key = FragmentCacheKey.For<BenchFragment>("entity-miss-bench", ++_missRevision);
        ReadOnlyMemory<byte> html = await _missCache
            .GetOrRenderAsync<BenchFragment>(_renderer, key, _parameters, CancellationToken.None)
            .ConfigureAwait(false);
        return html.Length;
    }

    [Benchmark]
    public async ValueTask<int> PooledRenderer_RenderToBuffer()
    {
        using PooledHtml html = await _renderer
            .RenderToBufferAsync<BenchFragment>(_parameters, CancellationToken.None)
            .ConfigureAwait(false);
        return html.Length;
    }

    [Benchmark]
    public async ValueTask<int> PooledRenderer_RenderToString()
    {
        string html = await _renderer
            .RenderToStringAsync<BenchFragment>(_parameters, CancellationToken.None)
            .ConfigureAwait(false);
        return html.Length;
    }

    [Benchmark]
    public string MarkdownRenderer_RenderToHtml()
    {
        return NoeMarkdownRenderer.RenderToHtml(SampleMarkdown);
    }

    private sealed class O04BenchmarkConfig : ManualConfig
    {
        public O04BenchmarkConfig()
        {
            // BenchmarkDotNet 0.15.8's out-of-process CsProj toolchain does not recognize net11.0 yet.
            AddJob(Job.Default.WithToolchain(InProcessEmitToolchain.Instance));
        }
    }

    private sealed class BenchFragment : ComponentBase
    {
        [Parameter] public string Id { get; set; } = string.Empty;
        [Parameter] public string Title { get; set; } = string.Empty;
        [Parameter] public string Body { get; set; } = string.Empty;

        protected override void BuildRenderTree(RenderTreeBuilder builder)
        {
            builder.OpenElement(0, "article");
            builder.AddAttribute(1, "id", Id);
            builder.AddAttribute(2, "class", "noe-frag");
            builder.OpenElement(3, "h3");
            builder.AddContent(4, Title);
            builder.CloseElement();
            builder.OpenElement(5, "p");
            builder.AddContent(6, Body);
            builder.CloseElement();
            builder.CloseElement();
        }
    }
}
