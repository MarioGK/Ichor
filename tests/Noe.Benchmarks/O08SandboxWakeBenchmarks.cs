using BenchmarkDotNet.Attributes;
using BenchmarkDotNet.Configs;
using BenchmarkDotNet.Jobs;
using BenchmarkDotNet.Toolchains.InProcess.Emit;
using Microsoft.Extensions.DependencyInjection;
using Noe.Abstractions.Sandboxes;
using Noe.Contracts.Sandboxes;
using Noe.Data;
using Noe.Data.Writers;
using Noe.Primitives;
using Noe.Sandboxes.Bootstrap;

namespace Noe.Benchmarks;

[MemoryDiagnoser]
[Config(typeof(InProcessConfig))]
public class O08SandboxWakeBenchmarks
{
    private sealed class InProcessConfig : ManualConfig
    {
        public InProcessConfig()
        {
            AddJob(Job.Default.WithToolchain(InProcessEmitToolchain.Instance));
        }
    }
    private static readonly DateTimeOffset FixedNow = new(2026, 12, 18, 20, 0, 0, TimeSpan.Zero);
    private static readonly SandboxExternalId ExternalId = new("o08bench01");
    private static readonly SandboxId SandboxId = new("sbx-o08-bench");
    private static readonly PeerId PeerId = new("peer-o08-bench");
    private static readonly JournalGeneration Generation = new(1);

    private SequenceReadinessProvider _inMemoryProvider = null!;
    private CountingStateTracker _inMemoryTracker = null!;
    private SandboxBootstrapCoordinator _inMemoryCoordinator = null!;

    private DirectoryInfo? _sqliteDir;
    private ServiceProvider? _sqliteServices;
    private SequenceReadinessProvider _sqliteProvider = null!;
    private SandboxBootstrapCoordinator _sqliteCoordinator = null!;

    private SandboxBootstrapCoordinator _cleanupCoordinator = null!;
    private DelayedEnvCleaner _delayedCleaner = null!;
    private int _cleanupCounter;

    [GlobalSetup]
    public void Setup()
    {
        var fastOptions = new SandboxBootstrapOptions
        {
            DefaultReadinessDeadline = TimeSpan.FromSeconds(30),
            DefaultWakeDeadline = TimeSpan.FromSeconds(30),
            PollInitialBackoff = TimeSpan.Zero,
            PollMaxBackoff = TimeSpan.Zero,
            PollJitterFactor = 0.0
        };

        _inMemoryProvider = new SequenceReadinessProvider(unchangedTicks: 10);
        _inMemoryTracker = new CountingStateTracker();
        _inMemoryCoordinator = new SandboxBootstrapCoordinator(
            _inMemoryProvider,
            new InMemoryBootstrapTokenStore(),
            new NoopEnvCleaner(),
            _inMemoryTracker,
            fastOptions);

        _sqliteDir = Directory.CreateTempSubdirectory("noe-o08-bench-");
        new NoeDbInitializer()
            .InitializeAsync(Path.Combine(_sqliteDir.FullName, "noe.db"), _sqliteDir.FullName)
            .GetAwaiter()
            .GetResult();

        _sqliteProvider = new SequenceReadinessProvider(unchangedTicks: 10);
        _sqliteServices = new ServiceCollection()
            .AddLogging()
            .AddNoeSqliteWriters(_sqliteDir.FullName, new() { MaxBatchDelay = TimeSpan.Zero })
            .AddSingleton<ISandboxProvider>(_sqliteProvider)
            .AddSingleton<IBootstrapEnvCleaner>(new NoopEnvCleaner())
            .AddNoeSandboxBootstrap(fastOptions)
            .BuildServiceProvider();
        _sqliteCoordinator = _sqliteServices.GetRequiredService<SandboxBootstrapCoordinator>();

        _delayedCleaner = new DelayedEnvCleaner(TimeSpan.FromMilliseconds(15));
        _cleanupCoordinator = new SandboxBootstrapCoordinator(
            new SequenceReadinessProvider(unchangedTicks: 0),
            new InMemoryBootstrapTokenStore(),
            _delayedCleaner,
            new InMemorySandboxStateTracker(),
            fastOptions);
    }

    [GlobalCleanup]
    public void Cleanup()
    {
        if (_sqliteServices is not null)
        {
            _sqliteServices.DisposeAsync().AsTask().GetAwaiter().GetResult();
            _sqliteServices = null;
        }

        if (_sqliteDir is { Exists: true })
            _sqliteDir.Delete(recursive: true);
    }

    [Benchmark]
    public async Task<int> ReadinessPoll_10UnchangedTicksPlusTransitions_InMemory()
    {
        _inMemoryProvider.Reset();
        _inMemoryTracker.ResetCount();
        GuestReadiness readiness = await _inMemoryCoordinator
            .WaitForReadyAsync(ExternalId, deadline: TimeSpan.FromSeconds(5))
            .ConfigureAwait(false);
        int writes = _inMemoryTracker.MarkReadinessCalls;
        if (!readiness.IsPlacementEligible || writes != 4)
            throw new InvalidOperationException($"Expected ready with 4 stage writes, got eligible={readiness.IsPlacementEligible}, writes={writes}.");
        return writes;
    }

    [Benchmark]
    public async Task<bool> ReadinessPoll_10UnchangedTicksPlusTransitions_Sqlite()
    {
        _sqliteProvider.Reset();
        GuestReadiness readiness = await _sqliteCoordinator
            .WaitForReadyAsync(ExternalId, deadline: TimeSpan.FromSeconds(5))
            .ConfigureAwait(false);
        if (!readiness.IsPlacementEligible)
            throw new InvalidOperationException("Expected SQLite readiness poll to reach ExecutionReady.");
        return readiness.IsPlacementEligible;
    }

    [Benchmark]
    public async Task<bool> CompleteBootstrap_ConcurrentRevokeAndEnvUnset()
    {
        int seq = Interlocked.Increment(ref _cleanupCounter);
        var sbx = new SandboxId($"sbx-o08-cleanup-{seq}");
        BootstrapTokenIssuance issued = await _cleanupCoordinator
            .IssueBootstrapTokenAsync(new BootstrapTokenRequest(
                sbx,
                PeerId,
                Generation,
                ExternalId,
                MeshSetupKeyId: $"sk_nb_o08_{seq}"))
            .ConfigureAwait(false);

        BootstrapCompletionResult result = await _cleanupCoordinator
            .CompleteBootstrapAsync(
                sbx,
                issued.RawToken,
                ExternalId,
                PeerId,
                Generation,
                revokeMeshSetupKeyCallback: static (_, ct) => Task.Delay(TimeSpan.FromMilliseconds(15), ct))
            .ConfigureAwait(false);

        if (!result.Succeeded || !result.MeshSetupKeyRevoked || !result.EnvUnsetSucceeded)
            throw new InvalidOperationException("Expected concurrent bootstrap cleanup to succeed.");
        return true;
    }

    private sealed class CountingStateTracker : SandboxStateTracker
    {
        private readonly Lock _gate = new();
        private readonly Dictionary<SandboxExternalId, TrackedSandboxState> _states = [];
        private int _markReadinessCalls;

        public int MarkReadinessCalls => Volatile.Read(ref _markReadinessCalls);

        public void ResetCount() => Interlocked.Exchange(ref _markReadinessCalls, 0);

        public override ValueTask<TrackedSandboxState?> GetAsync(SandboxExternalId externalId, CancellationToken ct = default)
        {
            ct.ThrowIfCancellationRequested();
            lock (_gate)
                return ValueTask.FromResult(_states.GetValueOrDefault(externalId));
        }

        public override ValueTask<IReadOnlyList<TrackedSandboxState>> ListAllAsync(CancellationToken ct = default)
        {
            ct.ThrowIfCancellationRequested();
            lock (_gate)
                return ValueTask.FromResult<IReadOnlyList<TrackedSandboxState>>([.. _states.Values]);
        }

        protected override ValueTask<bool> UpdateAsync(
            SandboxExternalId id,
            Func<TrackedSandboxState?, TrackedSandboxState?> update,
            CancellationToken ct)
        {
            ct.ThrowIfCancellationRequested();
            Interlocked.Increment(ref _markReadinessCalls);
            lock (_gate)
            {
                if (update(_states.GetValueOrDefault(id)) is not { } state)
                    return ValueTask.FromResult(false);
                _states[id] = state;
                return ValueTask.FromResult(true);
            }
        }
    }

    private sealed class NoopEnvCleaner : IBootstrapEnvCleaner
    {
        public Task UnsetBootstrapTokenAsync(SandboxExternalId externalId, CancellationToken ct) => Task.CompletedTask;
    }

    private sealed class DelayedEnvCleaner(TimeSpan delay) : IBootstrapEnvCleaner
    {
        public Task UnsetBootstrapTokenAsync(SandboxExternalId externalId, CancellationToken ct) => Task.Delay(delay, ct);
    }

    private sealed class SequenceReadinessProvider : ISandboxProvider
    {
        private readonly SandboxInfo _runningInfo;
        private readonly GuestReadiness[] _sequence;
        private int _index;

        public SequenceReadinessProvider(int unchangedTicks)
        {
            _runningInfo = new SandboxInfo(
                SandboxId,
                ExternalId,
                "default",
                SandboxPoolType.Default,
                "us",
                SandboxShape.Small4x16,
                SandboxDefaults.DefaultDiskGb,
                SandboxState.Running,
                1,
                Generation,
                OwnerEpoch.New(),
                AutoSleep: true,
                IdleTimeoutSeconds: SandboxDefaults.NativeIdleTimeoutSeconds,
                AutoWake: false,
                AutoDeleteSeconds: null,
                GuestPort: SandboxDefaults.DefaultGuestPort,
                CreatedAtUtc: FixedNow,
                UpdatedAtUtc: FixedNow);

            var seq = new List<GuestReadiness>(unchangedTicks + 4);
            var alive = new GuestReadiness(ExternalId, GuestReadinessStage.ProcessAlive, true, false, false, false, FixedNow, BlockingReason: "booting");
            for (int i = 0; i <= unchangedTicks; i++)
                seq.Add(alive);

            seq.Add(new GuestReadiness(ExternalId, GuestReadinessStage.Authenticated, true, true, false, false, FixedNow, BlockingReason: "syncing"));
            seq.Add(new GuestReadiness(ExternalId, GuestReadinessStage.StateSynchronized, true, true, true, false, FixedNow, BlockingReason: "warming"));
            seq.Add(new GuestReadiness(ExternalId, GuestReadinessStage.ExecutionReady, true, true, true, true, FixedNow));
            _sequence = seq.ToArray();
        }

        public void Reset() => _index = 0;

        public string Name => "o08-bench";
        public SandboxProviderCapabilities Capabilities => SandboxProviderCapabilities.Sleep;

        public Task<SandboxCreateOutcome> CreateAsync(SandboxCreateRequest request, string idempotencyKey, CancellationToken ct) =>
            throw new NotSupportedException();

        public Task<SandboxInfo?> GetAsync(SandboxExternalId id, CancellationToken ct) =>
            Task.FromResult<SandboxInfo?>(_runningInfo);

        public Task<IReadOnlyList<SandboxInfo>> ListByMetadataAsync(IReadOnlyDictionary<string, string> metadata, CancellationToken ct) =>
            Task.FromResult<IReadOnlyList<SandboxInfo>>([]);

        public Task<WakeOutcome> StartAsync(SandboxExternalId id, CancellationToken ct) =>
            throw new NotSupportedException();

        public Task SleepAsync(SandboxExternalId id, CancellationToken ct) => Task.CompletedTask;

        public Task DeleteAsync(SandboxExternalId id, DeletionReceiptId receipt, CancellationToken ct) => Task.CompletedTask;

        public Task<SnapshotOutcome> SnapshotAsync(SandboxExternalId id, SnapshotMode mode, CancellationToken ct) =>
            throw new NotSupportedException();

        public Task<ExecOutcome> RunFixedRecoveryAsync(SandboxExternalId id, FixedRecoveryAction action, CancellationToken ct) =>
            throw new NotSupportedException();

        public Task<GuestReadiness> GetReadinessAsync(SandboxExternalId id, CancellationToken ct)
        {
            int idx = _index < _sequence.Length - 1 ? _index++ : _sequence.Length - 1;
            return Task.FromResult(_sequence[idx]);
        }
    }
}
