using System.Data.Common;
using System.Text.Json;
using Microsoft.Extensions.Hosting;
using Noe.Abstractions.Queues;
using Noe.Contracts.Providers;
using Noe.Primitives;
using Noe.Queues.Engine;

namespace Noe.Execution.Admission;

public static class CommandReceiptSchemaSql
{
    public static string SchemaSql { get; } = ForDatabase("main");

    internal static string ForDatabase(string database) => $"""
        CREATE TABLE IF NOT EXISTS {database}.command_receipts (
            command_id TEXT PRIMARY KEY,
            thread_id TEXT NOT NULL,
            owner_peer_id TEXT NOT NULL,
            owner_epoch INTEGER NOT NULL,
            payload_digest TEXT NOT NULL,
            admission TEXT NOT NULL,
            result_json TEXT,
            authority_term INTEGER NOT NULL,
            created_at_ms INTEGER NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS {database}.ix_command_receipts_thread_created
            ON command_receipts(thread_id, created_at_ms);
        """;
}

/// <summary>
/// Receipts live on the same single writer as effects. Initialize once before admitting work
/// (performed at host startup by AddNoeCommandAdmission).
/// </summary>
public class SqliteCommandReceiptStore : IHostedService
{
    private readonly ISqliteWriteExecutor _writer;
    private readonly string _database;
    private bool _entityLayout;
    private string Timestamp => _entityLayout ? "recorded_at_ms" : "created_at_ms";

    public SqliteCommandReceiptStore(ISqliteWriteExecutor writer) : this(writer, "main") { }

    private protected SqliteCommandReceiptStore(ISqliteWriteExecutor writer, string database)
    {
        _writer = writer;
        _database = database;
    }

    public async ValueTask InitializeAsync(CancellationToken ct = default)
    {
        await _writer.ExecuteAsync((unit, _) =>
        {
            using var setup = Command(unit, QueueSchemaSql.SchemaSql);
            setup.ExecuteNonQuery();
            if (_database == "command_memory")
            {
                setup.CommandText = "SELECT 1 FROM pragma_database_list WHERE name = 'command_memory'";
                if (setup.ExecuteScalar() is null)
                {
                    setup.CommandText = "ATTACH DATABASE ':memory:' AS command_memory";
                    setup.ExecuteNonQuery();
                }
            }

            // A database provisioned by Noe.Data's CommandReceiptEntityConfiguration already
            // carries kind and an indexed recorded_at_ms. Preserve that layout and its rows.
            setup.CommandText = $"""
                SELECT 1 FROM pragma_table_info('command_receipts', '{_database}')
                WHERE name = 'recorded_at_ms'
                """;
            _entityLayout = setup.ExecuteScalar() is not null;
            if (!_entityLayout)
            {
                setup.CommandText = CommandReceiptSchemaSql.ForDatabase(_database);
                setup.ExecuteNonQuery();
            }
            return ValueTask.FromResult(true);
        }, ct);
    }

    Task IHostedService.StartAsync(CancellationToken cancellationToken) => InitializeAsync(cancellationToken).AsTask();
    Task IHostedService.StopAsync(CancellationToken cancellationToken) => Task.CompletedTask;

    public CommandReceipt? Find(IWriteUnit unit, CommandId id)
    {
        using var query = Command(unit, $"""
            SELECT thread_id, owner_peer_id, owner_epoch, payload_digest, admission, result_json, authority_term, {Timestamp}
            FROM {_database}.command_receipts WHERE command_id = $id
            """, ("$id", id.Value));
        using var row = query.ExecuteReader();
        if (!row.Read()) return null;
        return new(id, new(row.GetString(0)), new(row.GetString(1)), new(row.GetInt64(2)), new(row.GetString(3)),
            ReadOutcome(row.GetString(4)), row.IsDBNull(5) ? null : row.GetString(5),
            new(row.GetInt64(6)), DateTimeOffset.FromUnixTimeMilliseconds(row.GetInt64(7)));
    }

    private static AdmissionOutcome ReadOutcome(string admission) => admission switch
    {
        "admitted" => AdmissionOutcome.Admitted,
        "replayed" => AdmissionOutcome.Replayed,
        "rejected_stale_epoch" => AdmissionOutcome.RejectedStaleEpoch,
        "rejected_digest_mismatch" => AdmissionOutcome.RejectedDigestMismatch,
        "rejected_no_permit" => AdmissionOutcome.RejectedNoPermit,
        "rejected_not_owner" => AdmissionOutcome.RejectedNotOwner,
        "rejected_policy" => AdmissionOutcome.RejectedPolicy,
        _ => throw new InvalidDataException("Unknown stored command admission.")
    };

    /// <summary>The insert's rowid supplies a durable ordinal in writer order, including within one batch.</summary>
    public bool TryRecord(IWriteUnit unit, CommandReceipt receipt, ThreadCommandKind kind, out long admissionSequence)
    {
        if (receipt.Admission != AdmissionOutcome.Admitted)
            throw new ArgumentException("Only admitted commands receive a receipt.", nameof(receipt));

        using var insert = Command(unit, $"""
            INSERT INTO {_database}.command_receipts (command_id, thread_id, owner_peer_id, owner_epoch,
                payload_digest, admission, result_json, authority_term, {Timestamp}{(_entityLayout ? ", kind" : "")})
            VALUES ($id, $thread, $peer, $epoch, $digest, 'admitted', $result, $term, $at{(_entityLayout ? ", $kind" : "")})
            ON CONFLICT(command_id) DO NOTHING RETURNING rowid
            """, ("$id", receipt.CommandId.Value), ("$thread", receipt.ThreadId.Value), ("$peer", receipt.OwnerPeerId.Value),
            ("$epoch", receipt.OwnerEpoch.Value), ("$digest", receipt.PayloadDigest.Value), ("$result", receipt.ResultJson),
            ("$term", receipt.AuthorityTerm.Value), ("$at", receipt.RecordedAt.ToUnixTimeMilliseconds()),
            ("$kind", JsonNamingPolicy.SnakeCaseLower.ConvertName(kind.ToString())));
        admissionSequence = (long?)insert.ExecuteScalar() ?? 0;
        return admissionSequence != 0;
    }

    public ValueTask<CommandReceipt?> GetReceiptAsync(CommandId id, CancellationToken ct = default) =>
        _writer.ExecuteAsync((unit, _) => ValueTask.FromResult(Find(unit, id)), ct);

    /// <summary>First completion wins, including when a worker loses its lease after submitting.</summary>
    public ValueTask<NoeResult<CommandReceipt>> UpdateResultAsync(CommandId id, string resultJson, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(resultJson);
        try { using var parsed = JsonDocument.Parse(resultJson, new() { AllowDuplicateProperties = false }); }
        catch (JsonException)
        {
            return ValueTask.FromResult(NoeResult<CommandReceipt>.Failure(NoeErrorCode.ValidationFailed, "Invalid result JSON."));
        }

        return _writer.ExecuteAsync((unit, _) =>
        {
            using var update = Command(unit, $"""
                UPDATE {_database}.command_receipts SET result_json = $result
                WHERE command_id = $id AND result_json IS NULL
                """, ("$id", id.Value), ("$result", resultJson));
            update.ExecuteNonQuery();
            var stored = Find(unit, id);
            return ValueTask.FromResult(stored switch
            {
                null => NoeResult<CommandReceipt>.Failure(NoeErrorCode.NotFound, "Command receipt not found."),
                _ when stored.ResultJson != resultJson =>
                    NoeResult<CommandReceipt>.Failure(NoeErrorCode.IdempotencyConflict, "Command already has a different result."),
                _ => NoeResult<CommandReceipt>.Success(stored)
            });
        }, ct);
    }

    internal static DbCommand Command(IWriteUnit unit, string sql, params ReadOnlySpan<(string Name, object? Value)> args)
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
}

/// <summary>Ephemeral receipts on the writer connection, sharing the queue transaction and its savepoint rollback.</summary>
public sealed class InMemoryCommandReceiptStore(ISqliteWriteExecutor writer)
    : SqliteCommandReceiptStore(writer, "command_memory");
