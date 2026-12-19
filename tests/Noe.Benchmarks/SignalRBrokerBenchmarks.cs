using System.Text.Json;
using BenchmarkDotNet.Attributes;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.DependencyInjection;
using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Projections;
using Noe.Web.Projections.Live;
using Noe.Web.Realtime;
using Noe.Web.Streaming;

namespace Noe.Benchmarks;

[MemoryDiagnoser]
public class SignalRBrokerBenchmarks
{
    private const int SubscriberCount = 32;
    private const int BurstSize = 16;
    private static readonly ViewerContext Viewer = new(SeededIds.UserMario, "Mario", "mario",
        SeededIds.Workspace, WorkspaceRole.Owner);
    private static readonly ProjectId Project = SeededIds.ProjectNoe;
    private static readonly ThreadId Thread = SeededIds.ThreadNoeBot;

    private NoeRealtimeBroker _broker = null!;
    private readonly IAsyncEnumerator<NoeRealtimeEvent>[] _readers = new IAsyncEnumerator<NoeRealtimeEvent>[SubscriberCount];
    private NoeRealtimeEvent _delta = null!;
    private NoeRealtimeEvent _final = null!;
    private DirectoryInfo _directory = null!;
    private ServiceProvider _services = null!;
    private WorkboardOrchestrationService _workboard = null!;

    [Benchmark]
    public IReadOnlyList<DetectedRule> DetectRules_English_Short() =>
        RuleIntentDetector.DetectRules("Always run the tests.");

    [Benchmark]
    public IReadOnlyList<DetectedRule> DetectRules_Portuguese_Short() =>
        RuleIntentDetector.DetectRules("Sempre execute os testes.");

    [Benchmark]
    public IReadOnlyList<DetectedRule> DetectRules_English_BrainDump() =>
        RuleIntentDetector.DetectRules("""
            The build is green again. Always run the tests before committing.
            Whenever you open a PR, include a summary of the changes.
            Never skip code review. From now on, write documentation in English.
            """);

    [Benchmark]
    public IReadOnlyList<DetectedRule> DetectRules_Portuguese_BrainDump() =>
        RuleIntentDetector.DetectRules("""
            A compilação voltou a funcionar. Sempre execute os testes antes do commit.
            Sempre que abrir um PR, inclua um resumo das alterações.
            Nunca pule a revisão de código. A partir de agora, escreva a documentação em inglês.
            """);

    [Benchmark]
    public IReadOnlyList<DetectedRule> DetectRules_English_FalsePositiveQuestion() =>
        RuleIntentDetector.DetectRules("When will the build finish?");

    [Benchmark]
    public IReadOnlyList<DetectedRule> DetectRules_Portuguese_FalsePositiveQuestion() =>
        RuleIntentDetector.DetectRules("Quando vai terminar a compilação?");

    [GlobalSetup(Targets = [nameof(PublishLocal_32Subscribers), nameof(TokenDelta_Burst16_32Subscribers)])]
    public async Task SetupBroker()
    {
        // Let block.final flush the burst deterministically, even if the benchmark thread is preempted.
        _broker = new NoeRealtimeBroker(options: new NoeRealtimeOptions { CoalesceWindow = TimeSpan.FromMinutes(1) });
        for (int i = 0; i < SubscriberCount; i++)
        {
            var filter = new NoeRealtimeSubscriptionFilter(Viewer.WorkspaceId, new UserId($"usr-bench-{i}"), Project, Thread);
            var subscription = await _broker.SubscribeAsync(filter);
            _readers[i] = subscription.ReadAllAsync(CancellationToken.None).GetAsyncEnumerator();
        }

        var json = NoeStreamingJsonContext.Default;
        _delta = new(0, NoeStreamKinds.TokenDelta, Viewer.WorkspaceId, Project, Thread,
            JsonSerializer.Serialize(new TokenDeltaPayload(Thread.Value, "blk-1", "tok "), json.TokenDeltaPayload), default);
        _final = new(0, NoeStreamKinds.BlockFinal, Viewer.WorkspaceId, Project, Thread,
            JsonSerializer.Serialize(new BlockFinalPayload(Thread.Value, "blk-1", "done"), json.BlockFinalPayload), default);
    }

    [GlobalCleanup(Targets = [nameof(PublishLocal_32Subscribers), nameof(TokenDelta_Burst16_32Subscribers)])]
    public async Task CleanupBroker()
    {
        foreach (var reader in _readers)
            await reader.DisposeAsync();
        await _broker.DisposeAsync();
    }

    [Benchmark]
    public async Task PublishLocal_32Subscribers()
    {
        await _broker.PublishLocalAsync(_final);
        await DrainAsync(NoeStreamKinds.BlockFinal);
    }

    [Benchmark]
    public async Task TokenDelta_Burst16_32Subscribers()
    {
        for (int i = 0; i < BurstSize; i++)
            await _broker.PublishLocalAsync(_delta);
        await _broker.PublishLocalAsync(_final);
        await DrainAsync(NoeStreamKinds.TokenDelta);
        await DrainAsync(NoeStreamKinds.BlockFinal);
    }

    // Drain every invocation so a full channel never switches the measurement to slow-consumer resync.
    private async ValueTask DrainAsync(string expectedKind)
    {
        foreach (var reader in _readers)
        {
            if (!await reader.MoveNextAsync() || reader.Current.EventName != expectedKind)
                throw new InvalidOperationException($"Expected one {expectedKind} per subscriber.");
        }
    }

    [GlobalSetup(Target = nameof(BuildBotDigest_3Repos_20Items))]
    public async Task SetupWorkboard()
    {
        _directory = Directory.CreateTempSubdirectory("noe-bench-workboard-");
        var store = new SqliteLiveWorkspaceStore(Path.Combine(_directory.FullName, "live.db"));
        using (var db = new SqliteConnection(new SqliteConnectionStringBuilder
               { DataSource = store.DatabasePath, Pooling = false }.ToString()))
        {
            db.Open();
            using var transaction = db.BeginTransaction();
            using var command = db.CreateCommand();
            command.Transaction = transaction;
            command.CommandText = """
                INSERT INTO app_projects(workspace_id,project_id,slug,name,repo_path,accent,status,created_at_ms,updated_at_ms)
                VALUES($ws,$project,'noe','Noe','/noe','#123456','active',1,1)
                """;
            command.Parameters.AddWithValue("$ws", Viewer.WorkspaceId.Value);
            command.Parameters.AddWithValue("$project", Project.Value);
            command.ExecuteNonQuery();
            SqliteLiveWorkspaceStore.EnsureProjectBots(transaction);
            transaction.Commit();
        }

        _services = new ServiceCollection()
            .AddSingleton(store)
            .AddSingleton<LiveProjectRepoStore>()
            .AddSingleton<LiveWorkboardStore>()
            .AddSingleton<WorkboardOrchestrationService>()
            .BuildServiceProvider();
        _workboard = _services.GetRequiredService<WorkboardOrchestrationService>();
        await _workboard.AttachRepositoryAsync(Viewer, Project, new("api", "/api"));
        await _workboard.AttachRepositoryAsync(Viewer, Project, new("web", "/web"));
        string[] aliases = ["primary", "api", "web"];
        var steps = Enumerable.Range(0, 20).Select(i => $"Check search scenario {i + 1} in {aliases[i % aliases.Length]}");
        await _workboard.TriageBrainDumpAsync(Viewer, Project, "Improve search:\n" + string.Join('\n', steps));
        if (await _workboard.BuildBotDigestAsync(Viewer, Project) is not { RepositoryCount: 3, ActiveWorkItemCount: 20 })
            throw new InvalidOperationException("Expected three repositories and twenty active mission steps.");
    }

    [GlobalCleanup(Target = nameof(BuildBotDigest_3Repos_20Items))]
    public void CleanupWorkboard()
    {
        _services.Dispose();
        _directory.Delete(recursive: true);
    }

    [Benchmark]
    public Task<ProjectBotDigest?> BuildBotDigest_3Repos_20Items() =>
        _workboard.BuildBotDigestAsync(Viewer, Project);
}
