using System.Data.Common;
using Noe.Abstractions.Queues;
using Noe.Contracts.Providers;
using Noe.Contracts.Queues;
using Noe.Primitives;

namespace Noe.Execution.Events;

/// <summary>Terminal metadata captured inside a durable pending event before fallible stages execute.</summary>
public sealed record ExecutionPendingTerminalState(
    RunStatus Status,
    FaultKind? Fault,
    ProviderFailureKind? FailureKind,
    TokenUsage Usage,
    int ToolCallCount,
    int CompactionCount,
    ProviderGeneration Generation);

/// <summary>Serializable snapshot of an in-progress provider event across sink processing stages.</summary>
public sealed record ExecutionPendingEventSnapshot(
    RunAttemptId? AttemptId,
    long Sequence,
    long IngestSeq,
    DateTimeOffset OccurredAt,
    int CompletedStages,
    ExecutionPendingTerminalState? Terminal,
    IReadOnlyList<JournalFrameDraft> UnwrittenFrames,
    IReadOnlyList<StreamAppend> PendingAppends,
    int NextAppendIndex,
    IReadOnlyList<OutboxEffectRequest> PlannedEffects,
    int NextEffectIndex);

/// <summary>Durable per-run cursor and unfinished event stage snapshot for <see cref="ExecutionEventSink"/>.</summary>
public sealed record ExecutionRunStateSnapshot(
    ThreadId ThreadId,
    RunId RunId,
    OwnerEpoch OwnerEpoch,
    RunAttemptId? AttemptId,
    long LastSequence,
    long LastIngestSeq,
    bool IsTerminal,
    ExecutionPendingEventSnapshot? Pending,
    DateTimeOffset UpdatedAt);

/// <summary>Persistence abstraction for <see cref="ExecutionEventSink"/> run cursors and unfinished event stages.</summary>
public interface IExecutionPendingEventStore
{
    ValueTask<ExecutionRunStateSnapshot?> GetAsync(ThreadId threadId, RunId runId, CancellationToken ct);
    ValueTask SaveAsync(ExecutionRunStateSnapshot snapshot, CancellationToken ct);
}

/// <summary>No-op pending event store used when running purely in-memory without SQLite durability.</summary>
public sealed class NullExecutionPendingEventStore : IExecutionPendingEventStore
{
    public static NullExecutionPendingEventStore Instance { get; } = new();

    public ValueTask<ExecutionRunStateSnapshot?> GetAsync(ThreadId threadId, RunId runId, CancellationToken ct) =>
        ValueTask.FromResult<ExecutionRunStateSnapshot?>(null);

    public ValueTask SaveAsync(ExecutionRunStateSnapshot snapshot, CancellationToken ct) =>
        ValueTask.CompletedTask;
}

/// <summary>
/// Durable SQLite-backed execution state store implementing <see cref="IRunAttemptStore"/>,
/// <see cref="IRunFactStore"/>, and <see cref="IExecutionPendingEventStore"/> on the single writer.
/// </summary>
public sealed partial class SqliteExecutionEventStateStore : IRunAttemptStore, IRunFactStore, IExecutionPendingEventStore
{
    public const string SchemaSql = ExecutionEventStateSchemaSql.SchemaSql;

    private readonly Lazy<ISqliteWriteExecutor> _writer;
    private readonly TimeProvider _time;
    private volatile bool _initialized;

    public SqliteExecutionEventStateStore(
        ISqliteWriteExecutor writer,
        TimeProvider? timeProvider = null)
        : this(WrapWriter(writer), timeProvider)
    {
    }

    public SqliteExecutionEventStateStore(
        Func<ISqliteWriteExecutor> writerResolver,
        TimeProvider? timeProvider = null)
    {
        ArgumentNullException.ThrowIfNull(writerResolver);
        _writer = new Lazy<ISqliteWriteExecutor>(
            () => writerResolver() ?? throw new InvalidOperationException("ISqliteWriteExecutor resolver returned null."),
            LazyThreadSafetyMode.PublicationOnly);
        _time = timeProvider ?? TimeProvider.System;
    }

    private static Func<ISqliteWriteExecutor> WrapWriter(ISqliteWriteExecutor writer)
    {
        ArgumentNullException.ThrowIfNull(writer);
        return () => writer;
    }

    public async ValueTask InitializeAsync(CancellationToken ct = default)
    {
        if (_initialized)
            return;
        await ExecuteAsync(_ => true, ct).ConfigureAwait(false);
    }

    private async ValueTask<T> ExecuteAsync<T>(Func<IWriteUnit, T> work, CancellationToken ct)
    {
        var result = await _writer.Value.ExecuteAsync((unit, token) =>
        {
            token.ThrowIfCancellationRequested();
            if (!_initialized)
                ExecuteNonQuery(unit, SchemaSql);
            return ValueTask.FromResult(work(unit));
        }, ct).ConfigureAwait(false);
        _initialized = true;
        return result;
    }

    private static int ExecuteNonQuery(IWriteUnit unit, string sql, params ReadOnlySpan<(string Name, object? Value)> args)
    {
        using var cmd = Command(unit, sql, args);
        return cmd.ExecuteNonQuery();
    }

    private static DbCommand Command(IWriteUnit unit, string sql, params ReadOnlySpan<(string Name, object? Value)> args)
    {
        var command = unit.Connection.CreateCommand();
        command.Transaction = unit.Transaction;
        command.CommandText = sql;
        foreach (var (name, value) in args)
        {
            var parameter = command.CreateParameter();
            parameter.ParameterName = name;
            parameter.Value = value ?? DBNull.Value;
            command.Parameters.Add(parameter);
        }
        return command;
    }

    private static DbCommand Command(IWriteUnit unit, string sql, IReadOnlyList<(string Name, object? Value)> args)
    {
        var command = unit.Connection.CreateCommand();
        command.Transaction = unit.Transaction;
        command.CommandText = sql;
        for (int i = 0; i < args.Count; i++)
        {
            var parameter = command.CreateParameter();
            parameter.ParameterName = args[i].Name;
            parameter.Value = args[i].Value ?? DBNull.Value;
            command.Parameters.Add(parameter);
        }
        return command;
    }
}
