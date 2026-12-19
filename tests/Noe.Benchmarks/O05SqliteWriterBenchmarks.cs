using BenchmarkDotNet.Attributes;
using BenchmarkDotNet.Configs;
using BenchmarkDotNet.Jobs;
using BenchmarkDotNet.Toolchains.InProcess.Emit;
using Noe.Data.Writers;
using Noe.Primitives;

namespace Noe.Benchmarks;

[Config(typeof(O05BenchmarkConfig))]
[MemoryDiagnoser]
public class O05SqliteWriterBenchmarks
{
    private sealed class O05BenchmarkConfig : ManualConfig
    {
        public O05BenchmarkConfig() =>
            AddJob(Job.Default.WithToolchain(InProcessEmitToolchain.Instance));
    }
    private const int BatchSize = 16;
    private static readonly TopicKey BenchTopic = new("bench.o05.writes");

    private DirectoryInfo? _directory;
    private MainSqliteWriterActor? _writer;
    private SqliteReadConnectionPool? _readPool;
    private readonly Task<long>[] _batchTasks = new Task<long>[BatchSize];

    [GlobalSetup]
    public void Setup()
    {
        _directory = Directory.CreateTempSubdirectory("noe-o05-bench-");
        string dbPath = Path.Combine(_directory.FullName, "noe.db");
        var notifier = new CommitNotifier();
        _writer = new MainSqliteWriterActor(dbPath, notifier);
        _writer.RunWithBarrierAsync(static (db, _) =>
        {
            using var cmd = db.CreateCommand();
            cmd.CommandText = """
                CREATE TABLE bench_counter (id INTEGER PRIMARY KEY, v INTEGER NOT NULL);
                INSERT INTO bench_counter (id, v) VALUES (1, 0);
                """;
            cmd.ExecuteNonQuery();
            return ValueTask.CompletedTask;
        }).AsTask().GetAwaiter().GetResult();

        _readPool = new SqliteReadConnectionPool(dbPath);
        // Prime one pooled read handle so steady-state benchmarks measure pooled reuse.
        using (var reader = _readPool.OpenAsync().AsTask().GetAwaiter().GetResult())
        {
            using var cmd = reader.CreateCommand();
            cmd.CommandText = "SELECT v FROM bench_counter WHERE id = 1";
            _ = cmd.ExecuteScalar();
        }
    }

    [GlobalCleanup]
    public void Cleanup()
    {
        if (_readPool is not null)
        {
            _readPool.DisposeAsync().AsTask().GetAwaiter().GetResult();
            _readPool = null;
        }

        if (_writer is not null)
        {
            _writer.DisposeAsync().AsTask().GetAwaiter().GetResult();
            _writer = null;
        }

        if (_directory is { Exists: true })
        {
            _directory.Delete(recursive: true);
            _directory = null;
        }
    }

    [Benchmark]
    public async Task<int> ReadPool_OpenAsync()
    {
        await using var connection = await _readPool!.OpenAsync();
        return connection.DefaultTimeout;
    }

    [Benchmark]
    public Task<long> MainWriter_SingleWrite() =>
        _writer!.ExecuteAsync(static (unit, _) =>
        {
            using var cmd = unit.Connection.CreateCommand();
            cmd.Transaction = unit.Transaction;
            cmd.CommandText = "UPDATE bench_counter SET v = v + 1 WHERE id = 1";
            cmd.ExecuteNonQuery();
            unit.RegisterPostCommitTopic(BenchTopic);
            return ValueTask.FromResult(1L);
        }).AsTask();

    [Benchmark(OperationsPerInvoke = BatchSize)]
    public async Task<long> MainWriter_BatchedWrites_16()
    {
        var writer = _writer!;
        for (int i = 0; i < BatchSize; i++)
        {
            _batchTasks[i] = writer.ExecuteAsync(static (unit, _) =>
            {
                using var cmd = unit.Connection.CreateCommand();
                cmd.Transaction = unit.Transaction;
                cmd.CommandText = "UPDATE bench_counter SET v = v + 1 WHERE id = 1";
                cmd.ExecuteNonQuery();
                unit.RegisterPostCommitTopic(BenchTopic);
                return ValueTask.FromResult(1L);
            }).AsTask();
        }

        long total = 0;
        for (int i = 0; i < BatchSize; i++)
            total += await _batchTasks[i];
        return total;
    }
}
