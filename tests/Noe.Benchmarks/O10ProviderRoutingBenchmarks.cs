using System.Text;
using BenchmarkDotNet.Attributes;
using Noe.Primitives;
using Noe.Providers.DirectApi;
using Noe.Providers.Profiles;
using Noe.Providers.Routing;

namespace Noe.Benchmarks;

[MemoryDiagnoser]
public class O10ProviderRoutingBenchmarks
{
    private const int FrameCount = 1_000;

    private byte[] _chatSsePayload = null!;
    private DirectApiSseParser _sseParser = null!;
    private EndpointWireProfile _chatWireProfile = null!;
    private ProviderInstanceId _instanceId;
    private ThreadId _threadId;
    private OwnerEpoch _ownerEpoch;
    private RunId _runId;

    private AdaptivePrefixPrimer _primer = null!;
    private PrefixKey _prefixKey;
    private FanOutCacheObservation _primedObservation = null!;
    private FanOutCacheObservation _baselineObservation = null!;
    private EmberOutputGuard _emberGuard = null!;

    [GlobalSetup]
    public void Setup()
    {
        var sb = new StringBuilder(FrameCount * 140);
        for (var i = 0; i < FrameCount - 1; i++)
        {
            sb.Append("data: {\"id\":\"chatcmpl-bench\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"tok\"},\"finish_reason\":null}]}\n\n");
        }

        sb.Append("data: {\"id\":\"chatcmpl-bench\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n");
        sb.Append("data: [DONE]\n\n");
        _chatSsePayload = Encoding.UTF8.GetBytes(sb.ToString());

        _sseParser = new DirectApiSseParser();
        _chatWireProfile = EndpointWireCatalog.CreateDefault()
            .Resolve(KnownModels.DeepSeekFlash, "deepseek", new DateOnly(2026, 12, 18));
        _instanceId = new ProviderInstanceId("bench-direct");
        _threadId = new ThreadId("bench-thread");
        _ownerEpoch = new OwnerEpoch(1);
        _runId = new RunId("bench-run");

        _primer = new AdaptivePrefixPrimer();
        _prefixKey = new PrefixKey("deepseek", "prefix-bench-001");
        _baselineObservation = new FanOutCacheObservation
        {
            Primed = false,
            SiblingCacheHitTokens = 12_000,
            SiblingCacheMissTokens = 18_000,
        };
        _primedObservation = new FanOutCacheObservation
        {
            Primed = true,
            PrimerCacheMissTokens = 10_000,
            PrimerOutputTokens = 1,
            SiblingCacheHitTokens = 28_000,
            SiblingCacheMissTokens = 2_000,
        };

        // Pre-fill rolling windows to steady-state capacity.
        for (var i = 0; i < 8; i++)
        {
            _primer.Record(_prefixKey, _baselineObservation);
            _primer.Record(_prefixKey, _primedObservation);
        }

        _emberGuard = new EmberOutputGuard();
    }

    [Benchmark]
    public async Task<int> ReadFramesAsync_1000SingleLineFrames()
    {
        using var stream = new MemoryStream(_chatSsePayload, writable: false);
        var count = 0;
        await foreach (var frame in DirectApiSseParser.ReadFramesAsync(stream, CancellationToken.None).ConfigureAwait(false))
        {
            count += frame.Data.Length;
        }

        return count;
    }

    [Benchmark]
    public async Task<int> ParseStreamAsync_ChatCompletions_1000Frames()
    {
        using var stream = new MemoryStream(_chatSsePayload, writable: false);
        var transcript = new DirectApiTurnTranscript();
        var count = 0;
        await foreach (var _ in _sseParser.ParseStreamAsync(
            stream,
            _chatWireProfile,
            _instanceId,
            _threadId,
            _ownerEpoch,
            _runId,
            transcript,
            contextWindowTokens: 128_000,
            CancellationToken.None).ConfigureAwait(false))
        {
            count++;
        }

        return count;
    }

    [Benchmark]
    public double AdaptivePrefixPrimer_RecordDecideStats()
    {
        var net = _primer.Record(_prefixKey, _primedObservation);
        var decision = _primer.Decide(KnownModels.DeepSeekFlash, _prefixKey.Endpoint, _prefixKey.PrefixHash, siblingCount: 4);
        var stats = _primer.GetStats(_prefixKey);
        return net + stats.NetSavingsMissTokenEquivalents + (decision.Prime ? 1d : 0d);
    }

    [Benchmark]
    public OutputLimits EmberOutputGuard_Apply_Clamped() =>
        _emberGuard.Apply(KnownModels.MuseEmber, TaskKind.Subagent, requestedMaxTokens: 100_000, requestedEffort: ReasoningEffort.High);

    [Benchmark]
    public OutputLimits EmberOutputGuard_Apply_PassThrough() =>
        _emberGuard.Apply(KnownModels.DeepSeekFlash, TaskKind.Coding, requestedMaxTokens: 8_192, requestedEffort: ReasoningEffort.Medium);
}
