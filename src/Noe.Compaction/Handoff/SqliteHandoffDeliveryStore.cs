using System.Data.Common;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Noe.Abstractions.Queues;

namespace Noe.Compaction.Handoff;

/// <summary>
/// SQLite-backed <see cref="IHandoffDeliveryStore"/> persisting reservations and completion receipts
/// into <c>handoff_delivery_records</c> via <see cref="ISqliteWriteExecutor"/>.
/// </summary>
public sealed class SqliteHandoffDeliveryStore : IHandoffDeliveryStore
{
    public const string TableName = "handoff_delivery_records";

    private const string Schema = """
        CREATE TABLE IF NOT EXISTS handoff_delivery_records (
            native_thread_id TEXT NOT NULL,
            handoff_id TEXT NOT NULL,
            attempt_id TEXT NOT NULL,
            state TEXT NOT NULL CHECK (state IN ('pending', 'injected', 'inline', 'confirmed_unsent')),
            updated_at_ms INTEGER NOT NULL,
            PRIMARY KEY (native_thread_id, handoff_id)
        ) STRICT;
        """;

    private readonly ISqliteWriteExecutor _writer;
    private readonly TimeProvider _timeProvider;
    private bool _initialized;

    public SqliteHandoffDeliveryStore(ISqliteWriteExecutor writer, TimeProvider? timeProvider = null)
    {
        ArgumentNullException.ThrowIfNull(writer);
        _writer = writer;
        _timeProvider = timeProvider ?? TimeProvider.System;
    }

    public async Task EnsureSchemaAsync(CancellationToken cancellationToken = default)
    {
        await _writer.ExecuteAsync((unit, token) =>
        {
            token.ThrowIfCancellationRequested();
            using var cmd = unit.Connection.CreateCommand();
            cmd.Transaction = unit.Transaction;
            Initialize(cmd);
            return ValueTask.FromResult(true);
        }, cancellationToken).ConfigureAwait(false);
        Volatile.Write(ref _initialized, true);
    }

    public Task<HandoffDelivery?> ReadAsync(string nativeThreadId, string handoffId,
        CancellationToken cancellationToken = default) =>
        ExecuteAsync((cmd, _) =>
        {
            cmd.CommandText = """
                SELECT attempt_id, state
                FROM handoff_delivery_records
                WHERE native_thread_id = $thread AND handoff_id = $handoff
                """;
            Add(cmd, "$thread", nativeThreadId);
            Add(cmd, "$handoff", handoffId);
            using var reader = cmd.ExecuteReader();
            if (!reader.Read()) return (HandoffDelivery?)null;
            return new HandoffDelivery(
                nativeThreadId,
                handoffId,
                Guid.Parse(reader.GetString(0)),
                FromDbState(reader.GetString(1)));
        }, cancellationToken);

    public Task<bool> TryBeginAsync(string nativeThreadId, IReadOnlyList<string> handoffIds, Guid attemptId,
        CancellationToken cancellationToken)
    {
        ArgumentNullException.ThrowIfNull(handoffIds);
        var distinctIds = handoffIds.Distinct(StringComparer.Ordinal).ToArray();
        if (distinctIds.Length == 0) return Task.FromResult(true);

        var attemptText = attemptId.ToString("D");
        var nowMs = _timeProvider.GetUtcNow().ToUnixTimeMilliseconds();

        return ExecuteAsync((cmd, token) =>
        {
            foreach (var id in distinctIds)
            {
                token.ThrowIfCancellationRequested();
                cmd.CommandText = """
                    SELECT state
                    FROM handoff_delivery_records
                    WHERE native_thread_id = $thread AND handoff_id = $handoff
                    """;
                cmd.Parameters.Clear();
                Add(cmd, "$thread", nativeThreadId);
                Add(cmd, "$handoff", id);
                if (cmd.ExecuteScalar() is string existingState && existingState != "confirmed_unsent")
                    return false;
            }

            foreach (var id in distinctIds)
            {
                token.ThrowIfCancellationRequested();
                cmd.CommandText = """
                    INSERT INTO handoff_delivery_records(native_thread_id, handoff_id, attempt_id, state, updated_at_ms)
                    VALUES ($thread, $handoff, $attempt, 'pending', $now)
                    ON CONFLICT(native_thread_id, handoff_id) DO UPDATE SET
                        attempt_id = excluded.attempt_id,
                        state = 'pending',
                        updated_at_ms = excluded.updated_at_ms
                    WHERE state = 'confirmed_unsent'
                    """;
                cmd.Parameters.Clear();
                Add(cmd, "$thread", nativeThreadId);
                Add(cmd, "$handoff", id);
                Add(cmd, "$attempt", attemptText);
                Add(cmd, "$now", nowMs);
                if (cmd.ExecuteNonQuery() != 1)
                    throw new InvalidOperationException("Failed to reserve handoff delivery record.");
            }

            return true;
        }, cancellationToken);
    }

    public async Task CompleteAsync(string nativeThreadId, IReadOnlyList<string> handoffIds, Guid attemptId,
        HandoffDeliveryState state, CancellationToken cancellationToken)
    {
        ArgumentNullException.ThrowIfNull(handoffIds);
        if (state == HandoffDeliveryState.Pending) throw new ArgumentOutOfRangeException(nameof(state));
        var distinctIds = handoffIds.Distinct(StringComparer.Ordinal).ToArray();
        if (distinctIds.Length == 0) return;

        var attemptText = attemptId.ToString("D");
        var targetDbState = ToDbState(state);
        var nowMs = _timeProvider.GetUtcNow().ToUnixTimeMilliseconds();

        await ExecuteAsync((cmd, token) =>
        {
            foreach (var id in distinctIds)
            {
                token.ThrowIfCancellationRequested();
                cmd.CommandText = """
                    SELECT attempt_id, state
                    FROM handoff_delivery_records
                    WHERE native_thread_id = $thread AND handoff_id = $handoff
                    """;
                cmd.Parameters.Clear();
                Add(cmd, "$thread", nativeThreadId);
                Add(cmd, "$handoff", id);
                using var reader = cmd.ExecuteReader();
                if (!reader.Read() || !Guid.TryParse(reader.GetString(0), out var currentAttempt) || currentAttempt != attemptId)
                    throw new InvalidOperationException("Stale handoff receipt.");

                var currentState = FromDbState(reader.GetString(1));
                var correction = currentState == HandoffDeliveryState.Inline && state == HandoffDeliveryState.ConfirmedUnsent;
                if (currentState != HandoffDeliveryState.Pending && currentState != state && !correction)
                    throw new InvalidOperationException("Stale or conflicting handoff receipt.");
            }

            foreach (var id in distinctIds)
            {
                token.ThrowIfCancellationRequested();
                cmd.CommandText = """
                    UPDATE handoff_delivery_records
                    SET state = $state, updated_at_ms = $now
                    WHERE native_thread_id = $thread AND handoff_id = $handoff AND attempt_id = $attempt
                    """;
                cmd.Parameters.Clear();
                Add(cmd, "$state", targetDbState);
                Add(cmd, "$now", nowMs);
                Add(cmd, "$thread", nativeThreadId);
                Add(cmd, "$handoff", id);
                Add(cmd, "$attempt", attemptText);
                if (cmd.ExecuteNonQuery() != 1)
                    throw new InvalidOperationException("Stale handoff receipt.");
            }

            return true;
        }, cancellationToken).ConfigureAwait(false);
    }

    private async Task<T> ExecuteAsync<T>(Func<DbCommand, CancellationToken, T> operation, CancellationToken ct)
    {
        var result = await _writer.ExecuteAsync((unit, token) =>
        {
            token.ThrowIfCancellationRequested();
            using var cmd = unit.Connection.CreateCommand();
            cmd.Transaction = unit.Transaction;
            if (!Volatile.Read(ref _initialized)) Initialize(cmd);
            return ValueTask.FromResult(operation(cmd, token));
        }, ct).ConfigureAwait(false);
        Volatile.Write(ref _initialized, true);
        return result;
    }

    private static void Initialize(DbCommand cmd)
    {
        cmd.CommandText = Schema;
        cmd.ExecuteNonQuery();
    }

    private static void Add(DbCommand cmd, string name, object value)
    {
        var parameter = cmd.CreateParameter();
        parameter.ParameterName = name;
        parameter.Value = value;
        cmd.Parameters.Add(parameter);
    }

    private static string ToDbState(HandoffDeliveryState state) => state switch
    {
        HandoffDeliveryState.Pending => "pending",
        HandoffDeliveryState.Injected => "injected",
        HandoffDeliveryState.Inline => "inline",
        HandoffDeliveryState.ConfirmedUnsent => "confirmed_unsent",
        _ => throw new ArgumentOutOfRangeException(nameof(state), state, "Unsupported handoff delivery state.")
    };

    private static HandoffDeliveryState FromDbState(string state) => state switch
    {
        "pending" => HandoffDeliveryState.Pending,
        "injected" => HandoffDeliveryState.Injected,
        "inline" => HandoffDeliveryState.Inline,
        "confirmed_unsent" => HandoffDeliveryState.ConfirmedUnsent,
        _ => throw new InvalidDataException($"Unknown handoff delivery state '{state}'.")
    };
}

public static class NoeCompactionHandoffServiceCollectionExtensions
{
    /// <summary>
    /// Registers <see cref="SqliteHandoffDeliveryStore"/> backed by the host's <see cref="ISqliteWriteExecutor"/>.
    /// </summary>
    public static IServiceCollection AddNoeSqliteHandoffDeliveryStore(this IServiceCollection services)
    {
        ArgumentNullException.ThrowIfNull(services);
        services.TryAddSingleton(TimeProvider.System);
        services.TryAddSingleton<IHandoffDeliveryStore>(sp =>
            new SqliteHandoffDeliveryStore(
                sp.GetRequiredService<ISqliteWriteExecutor>(),
                sp.GetService<TimeProvider>()));
        return services;
    }
}
