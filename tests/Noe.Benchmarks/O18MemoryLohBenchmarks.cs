using System.Globalization;
using System.Runtime;
using System.Text;
using BenchmarkDotNet.Attributes;
using BenchmarkDotNet.Configs;
using BenchmarkDotNet.Jobs;
using BenchmarkDotNet.Toolchains.InProcess.Emit;
using Noe.Contracts.Queues;
using Noe.Data.Writers;
using Noe.GitHub.Ingress;
using Noe.Primitives;
using Noe.Queues.Engine;
using Noe.Queues.Stream;
using Noe.Web.Rendering;
using Noe.Web.Sse;
using Noe.Web.Streaming;

namespace Noe.Benchmarks;

/// <summary>
/// Phase D Packet O18: allocation, Gen2/LOH (&gt;= 85,000 bytes), and GC telemetry benchmarks across Noe's
/// primary runtime hot paths (SSE frame formatting, stream ring append, SQLite queue enqueue, streaming
/// GitHub JSON extraction, and runtime GC memory introspection).
/// </summary>
[MemoryDiagnoser]
[Config(typeof(O18InProcessConfig))]
public class O18MemoryLohBenchmarks
{
    // BenchmarkDotNet 0.15.8 does not yet recognize net11.0 in CsProjCoreToolchain.Validate;
    // InProcessEmitToolchain runs cleanly on .NET 11 while preserving MemoryDiagnoser (Gen0/1/2 + Allocated).
    private sealed class O18InProcessConfig : ManualConfig
    {
        public O18InProcessConfig()
        {
            AddJob(Job.Default.WithToolchain(InProcessEmitToolchain.Instance));
        }
    }
    private const int SmallHtmlBytes = 4 * 1024;
    private const int LohHtmlBytes = 96 * 1024; // > 85,000-byte .NET LOH threshold

    private byte[] _html4KiB = null!;
    private byte[] _html96KiB = null!;
    private string _delta128Chars = null!;
    private PooledByteBufferWriter _reusableSseWriter = null!;

    private InMemoryNoeEventStream _inMemoryStream = null!;
    private StreamAppend _streamAppend = null!;

    private DirectoryInfo _tempDir = null!;
    private CommitNotifier _notifier = null!;
    private MainSqliteWriterActor _mainWriter = null!;
    private StreamSqliteWriterActor _streamWriter = null!;
    private SqliteReadConnectionPool _streamReadPool = null!;
    private DeadlineScheduler _deadlineScheduler = null!;
    private SqliteQueueEngine _queueEngine = null!;
    private SqliteEventStream _sqliteEventStream = null!;
    private QueueName _queueName;
    private long _enqueueSeq;

    private GitHubEventNormalizer _normalizer = null!;
    private GitHubDeliveryContext _smallWebhookContext = null!;
    private GitHubDeliveryContext _largeWebhookContext = null!;
    private MemoryStream _smallWebhookStream = null!;
    private MemoryStream _largeWebhookStream = null!;

    private long _allocatedBytesAtSetup;

    [GlobalSetup]
    public void GlobalSetup()
    {
        _html4KiB = BuildHtmlPayload(SmallHtmlBytes);
        _html96KiB = BuildHtmlPayload(LohHtmlBytes);
        _delta128Chars = new string('x', 96) + " <delta> & \"line\"\nnext-token-chunk";
        _reusableSseWriter = new PooledByteBufferWriter(8 * 1024);

        var workspaceId = new WorkspaceId("ws-o18");
        var projectId = new ProjectId("proj-o18");
        var threadId = new ThreadId("thr-o18");
        _streamAppend = new StreamAppend(
            Topic: new TopicKey("thread.thr-o18"),
            WorkspaceId: workspaceId,
            Kind: "turn.delta",
            PayloadJson: """{"seq":1,"text":"streaming token chunk"}""",
            CreatedAt: DateTimeOffset.UtcNow,
            ProjectId: projectId,
            ThreadId: threadId);

        _inMemoryStream = new InMemoryNoeEventStream(capacity: 8_192);

        _tempDir = Directory.CreateTempSubdirectory("noe-o18-bench-");
        string mainDbPath = Path.Combine(_tempDir.FullName, "noe.db");
        string streamDbPath = Path.Combine(_tempDir.FullName, "noe-stream.db");

        _notifier = new CommitNotifier();
        var writerOptions = new SqliteWriterOptions();
        _mainWriter = new MainSqliteWriterActor(mainDbPath, _notifier, writerOptions);
        _streamWriter = new StreamSqliteWriterActor(streamDbPath, _notifier, writerOptions);
        _streamReadPool = new SqliteReadConnectionPool(streamDbPath, writerOptions);
        _deadlineScheduler = new DeadlineScheduler();

        _mainWriter.ExecuteAsync(
            static async (unit, ct) =>
            {
                await QueueSchemaInitializer.InitializeAsync(unit.Connection, unit.Transaction, ct).ConfigureAwait(false);
                return true;
            },
            CancellationToken.None).AsTask().GetAwaiter().GetResult();

        _streamWriter.RunWithBarrierAsync(
            static (conn, ct) => StreamSchemaSql.InitializeStreamDbAsync(conn, ct),
            CancellationToken.None).AsTask().GetAwaiter().GetResult();

        _queueEngine = new SqliteQueueEngine(
            _mainWriter,
            _notifier,
            _deadlineScheduler,
            new QueueEngineOptions { LeaseOwner = "o18-bench" });
        _queueName = new QueueName("o18.turns");

        _sqliteEventStream = new SqliteEventStream(
            _streamWriter,
            _notifier,
            async token => await _streamReadPool.OpenAsync(token).ConfigureAwait(false),
            new StreamEngineOptions { InMemoryRingCapacity = 8_192, ReplayBatchLimit = 2_000 });
        _sqliteEventStream.InitializeAsync(CancellationToken.None).AsTask().GetAwaiter().GetResult();

        var ghOptions = new GitHubIngressOptions
        {
            PayloadDirectory = Path.Combine(_tempDir.FullName, "gh-payloads"),
            WebhookSecrets = ["o18-bench-secret"],
            AppId = 42,
        };
        ghOptions.RepositoryBindings["octo/noe"] = new GitHubRepositoryBinding(projectId, workspaceId);
        ghOptions.Validate();
        _normalizer = new GitHubEventNormalizer(ghOptions);

        byte[] smallJson = BuildGitHubWebhookPayload(commitCount: 3);
        byte[] largeJson = BuildGitHubWebhookPayload(commitCount: 320); // ~256 KiB payload
        _smallWebhookStream = new MemoryStream(smallJson, writable: false);
        _largeWebhookStream = new MemoryStream(largeJson, writable: false);

        Sha256Digest smallDigest = Sha256Digest.Compute(smallJson);
        Sha256Digest largeDigest = Sha256Digest.Compute(largeJson);
        _smallWebhookContext = new GitHubDeliveryContext(
            "o18-small-1", "pull_request", smallDigest, GitHubPayloadStore.FormatRef(smallDigest),
            smallJson.Length, DateTimeOffset.UtcNow, SignatureVerified: true);
        _largeWebhookContext = new GitHubDeliveryContext(
            "o18-large-1", "push", largeDigest, GitHubPayloadStore.FormatRef(largeDigest),
            largeJson.Length, DateTimeOffset.UtcNow, SignatureVerified: true);

        _allocatedBytesAtSetup = GC.GetTotalAllocatedBytes(precise: true);
    }

    [GlobalCleanup]
    public void GlobalCleanup()
    {
        GCMemoryInfo gcInfo = GC.GetGCMemoryInfo();
        long totalAllocatedDelta = GC.GetTotalAllocatedBytes(precise: true) - _allocatedBytesAtSetup;
        long lohSizeBytes = gcInfo.GenerationInfo.Length > 3 ? gcInfo.GenerationInfo[3].SizeAfterBytes : 0;
        long pohSizeBytes = gcInfo.GenerationInfo.Length > 4 ? gcInfo.GenerationInfo[4].SizeAfterBytes : 0;

        Console.WriteLine(
            string.Create(
                CultureInfo.InvariantCulture,
                $"[O18 GC Telemetry] IsServerGC={GCSettings.IsServerGC}, HeapSizeBytes={gcInfo.HeapSizeBytes}, " +
                $"TotalAvailableMemoryBytes={gcInfo.TotalAvailableMemoryBytes}, HighMemoryLoadThresholdBytes={gcInfo.HighMemoryLoadThresholdBytes}, " +
                $"LohAfterBytes={lohSizeBytes}, PohAfterBytes={pohSizeBytes}, Gen2Count={GC.CollectionCount(2)}, " +
                $"AllocatedDeltaBytes={totalAllocatedDelta}"));
        var gcVars = GC.GetConfigurationVariables();
        Console.WriteLine(
            string.Create(
                CultureInfo.InvariantCulture,
                $"[O18 GC ConfigVars] ServerGC={gcVars.GetValueOrDefault("ServerGC")}, " +
                $"DynamicAdaptationMode={gcVars.GetValueOrDefault("GCDynamicAdaptationMode")}, " +
                $"ConserveMemory={gcVars.GetValueOrDefault("GCConserveMemory")}, " +
                $"HeapHardLimit={gcVars.GetValueOrDefault("GCHeapHardLimit")}, " +
                $"HeapHardLimitPercent={gcVars.GetValueOrDefault("GCHeapHardLimitPercent")}"));

        _smallWebhookStream.Dispose();
        _largeWebhookStream.Dispose();
        _reusableSseWriter.Dispose();
        _queueEngine.Dispose();
        _deadlineScheduler.DisposeAsync().AsTask().GetAwaiter().GetResult();
        _streamReadPool.DisposeAsync().AsTask().GetAwaiter().GetResult();
        _streamWriter.DisposeAsync().AsTask().GetAwaiter().GetResult();
        _mainWriter.DisposeAsync().AsTask().GetAwaiter().GetResult();

        if (_tempDir.Exists)
        {
            _tempDir.Delete(recursive: true);
        }
    }

    [Benchmark(Description = "SSE WritePatchElements 4KiB (pooled IBufferWriter)")]
    public int SseFormatPatchElements_4KiB_PooledWriter()
    {
        _reusableSseWriter.Clear();
        DatastarSseFormatter.WritePatchElements(
            _reusableSseWriter,
            _html4KiB,
            selector: "#main",
            mode: PatchMode.Outer,
            useViewTransition: false,
            eventId: 42_001);
        return _reusableSseWriter.WrittenCount;
    }

    [Benchmark(Description = "SSE FormatPatchElements 4KiB (alloc byte[])")]
    public int SseFormatPatchElements_4KiB_AllocArray()
    {
        byte[] frame = DatastarSseFormatter.FormatPatchElements(
            _html4KiB,
            selector: "#main",
            mode: PatchMode.Outer,
            useViewTransition: false,
            eventId: 42_001);
        return frame.Length;
    }

    [Benchmark(Description = "SSE FormatPatchElements 96KiB (LOH >= 85KiB)")]
    public int SseFormatPatchElements_96KiB_LohFrame()
    {
        byte[] frame = DatastarSseFormatter.FormatPatchElements(
            _html96KiB,
            selector: "#main",
            mode: PatchMode.Outer,
            useViewTransition: false,
            eventId: 42_002);
        return frame.Length;
    }

    [Benchmark(Description = "SSE EncodeDeltaSpan 128B")]
    public int SseEncodeDeltaSpan_128B()
    {
        byte[] span = NoeStreamDom.EncodeDeltaSpan(_delta128Chars);
        return span.Length;
    }

    [Benchmark(Description = "StreamRing InMemory Append")]
    public ValueTask<long> StreamRing_InMemory_Append() =>
        _inMemoryStream.AppendAsync(_streamAppend, CancellationToken.None);

    [Benchmark(Description = "StreamRing SqliteEventStream Append")]
    public ValueTask<long> StreamRing_SqliteEventStream_Append() =>
        _sqliteEventStream.AppendAsync(_streamAppend, CancellationToken.None);

    [Benchmark(Description = "Queue SqliteQueueEngine Enqueue")]
    public async Task<long> Queue_SqliteEnqueue()
    {
        long id = Interlocked.Increment(ref _enqueueSeq);
        EnqueueResult result = await _queueEngine.EnqueueAsync(
            _queueName,
            new EnqueueRequest
            {
                PayloadJson = """{"turnId":"t-o18","prompt":"audit allocations"}""",
                IdempotencyKey = string.Create(CultureInfo.InvariantCulture, $"o18-{id}"),
                Lane = QueueLane.Turns,
            },
            CancellationToken.None).ConfigureAwait(false);
        return result.Seq;
    }

    [Benchmark(Description = "JSON Extract GitHub Webhook 4KiB")]
    public async Task<bool> JsonExtraction_GitHubWebhook_4KiB()
    {
        _smallWebhookStream.Position = 0;
        NormalizedGitHubEvent normalized = await _normalizer.NormalizeAsync(
            _smallWebhookContext, _smallWebhookStream, CancellationToken.None).ConfigureAwait(false);
        return normalized.RepositoryBound;
    }

    [Benchmark(Description = "JSON Extract GitHub Webhook 256KiB (pooled stream)")]
    public async Task<bool> JsonExtraction_GitHubWebhook_256KiB()
    {
        _largeWebhookStream.Position = 0;
        NormalizedGitHubEvent normalized = await _normalizer.NormalizeAsync(
            _largeWebhookContext, _largeWebhookStream, CancellationToken.None).ConfigureAwait(false);
        return normalized.RepositoryBound;
    }

    [Benchmark(Description = "GC GetGCMemoryInfo + GetTotalAllocatedBytes")]
    public long GcTelemetry_MemoryInfoAndAllocatedBytes()
    {
        GCMemoryInfo info = GC.GetGCMemoryInfo();
        long allocated = GC.GetTotalAllocatedBytes(precise: false);
        return info.HeapSizeBytes ^ info.TotalAvailableMemoryBytes ^ allocated;
    }

    private static byte[] BuildHtmlPayload(int targetBytes)
    {
        var sb = new StringBuilder(targetBytes + 256);
        sb.Append("<div id=\"main\" data-o18=\"1\">\n");
        int row = 0;
        while (sb.Length < targetBytes - 16)
        {
            sb.Append("<article class=\"msg\" data-row=\"")
              .Append(row++)
              .Append("\"><p>Noe runtime memory allocation audit line for LOH and SOH pressure measurement.</p></article>\n");
        }
        sb.Append("</div>");
        return Encoding.UTF8.GetBytes(sb.ToString());
    }

    private static byte[] BuildGitHubWebhookPayload(int commitCount)
    {
        var sb = new StringBuilder(commitCount * 850 + 2048);
        sb.Append("{\"action\":\"synchronize\",\"number\":42,\"ref\":\"refs/heads/main\",");
        sb.Append("\"before\":\"0000000000000000000000000000000000000000\",\"after\":\"1111111111111111111111111111111111111111\",");
        sb.Append("\"installation\":{\"id\":999001},\"repository\":{\"id\":123456,\"full_name\":\"octo/noe\",\"private\":true,\"default_branch\":\"main\"},");
        sb.Append("\"sender\":{\"login\":\"mario\",\"type\":\"User\",\"id\":77},\"pusher\":{\"name\":\"mario\"},");
        sb.Append("\"pull_request\":{\"number\":42,\"state\":\"open\",\"draft\":false,\"merged\":false,\"node_id\":\"PR_kwDO123\",");
        sb.Append("\"title\":\"O18 GC Runtime Config and LOH Audit\",\"html_url\":\"https://github.com/octo/noe/pull/42\",");
        sb.Append("\"head\":{\"sha\":\"abcdef1234567890\",\"ref\":\"t3/o18\",\"repo\":{\"full_name\":\"octo/noe\"}},");
        sb.Append("\"base\":{\"sha\":\"1234567890abcdef\",\"ref\":\"main\"},\"user\":{\"login\":\"mario\",\"type\":\"User\"}},");
        sb.Append("\"commits\":[");
        for (int i = 0; i < commitCount; i++)
        {
            if (i > 0) sb.Append(',');
            sb.Append("{\"id\":\"commit-").Append(i)
              .Append("\",\"message\":\"Bench commit payload padding to simulate realistic multi-kilobyte GitHub push and pull_request payloads without allocating a DOM.\",")
              .Append("\"added\":[\"src/Noe.Host/File").Append(i).Append(".cs\",\"tests/Noe.UnitTests/Test").Append(i).Append(".cs\"],")
              .Append("\"modified\":[\"docs/perf/memory.md\",\"src/Noe.Web/Streaming/NoeSseFrameWriter.cs\",\"src/Noe.Queues/Engine/SqliteQueueEngine.cs\"],")
              .Append("\"removed\":[],\"author\":{\"name\":\"Mario\",\"email\":\"mario@example.com\",\"username\":\"mario\"},")
              .Append("\"committer\":{\"name\":\"Mario\",\"email\":\"mario@example.com\",\"username\":\"mario\"},")
              .Append("\"timestamp\":\"2026-12-18T12:00:00Z\",\"url\":\"https://github.com/octo/noe/commit/").Append(i)
              .Append("\",\"distinct\":true,\"tree_id\":\"tree-").Append(i).Append("\"}");
        }
        sb.Append("]}");
        return Encoding.UTF8.GetBytes(sb.ToString());
    }
}
