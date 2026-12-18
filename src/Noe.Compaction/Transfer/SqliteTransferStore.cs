using System.Data.Common;
using System.Text.Json;
using Noe.Abstractions.Queues;
using Noe.Authority.ModeA;
using Noe.Contracts.Mesh;
using Noe.Contracts.Providers;
using Noe.Primitives;
using Noe.Primitives.Serialization;

namespace Noe.Compaction.Transfer;

/// <summary>Uses the D01 thread_transfers and thread_owners mappings. Extra recovery data
/// is kept in a companion row so an existing main database needs no column changes.</summary>
public sealed class SqliteTransferStore(ISqliteWriteExecutor writer, ModeAOptions? modeA = null) : ITransferStore
{
    private const string Schema = """
        CREATE TABLE IF NOT EXISTS thread_transfers (
            transfer_id TEXT PRIMARY KEY, command_id TEXT NOT NULL, thread_id TEXT NOT NULL,
            from_peer_id TEXT NOT NULL, from_epoch INTEGER NOT NULL, to_peer_id TEXT NOT NULL,
            transfer_trigger TEXT NOT NULL, carry_children_as_branches INTEGER NOT NULL,
            package_digest TEXT, state TEXT NOT NULL, authority_term INTEGER NOT NULL, reason TEXT,
            created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL, CHECK(from_peer_id <> to_peer_id)
        ) STRICT;
        CREATE UNIQUE INDEX IF NOT EXISTS ux_thread_transfers_command ON thread_transfers(command_id);
        CREATE UNIQUE INDEX IF NOT EXISTS ux_thread_transfers_in_flight ON thread_transfers(thread_id)
            WHERE state NOT IN ('source_retired','rolled_back','failed');
        CREATE TABLE IF NOT EXISTS thread_transfer_snapshots (
            transfer_id TEXT PRIMARY KEY REFERENCES thread_transfers(transfer_id), snapshot_json TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS thread_owners (
            thread_id TEXT NOT NULL, owner_epoch INTEGER NOT NULL CHECK(owner_epoch > 0),
            owner_peer_id TEXT NOT NULL, authority_term INTEGER NOT NULL, authority_log_index INTEGER NOT NULL,
            transfer_id TEXT, committed_at_ms INTEGER NOT NULL, superseded_at_ms INTEGER,
            PRIMARY KEY(thread_id,owner_epoch)
        ) STRICT;
        CREATE UNIQUE INDEX IF NOT EXISTS ux_thread_owners_current ON thread_owners(thread_id)
            WHERE superseded_at_ms IS NULL;
        """;

    private volatile bool _initialized;

    private async ValueTask<T> ExecuteAsync<T>(Func<IWriteUnit, T> run, CancellationToken ct)
    {
        var result = await writer.ExecuteAsync((unit, token) =>
        {
            token.ThrowIfCancellationRequested();
            if (!_initialized) Execute(unit, Schema);
            return ValueTask.FromResult(run(unit));
        }, ct);
        _initialized = true;
        return result;
    }

    public ValueTask<NoeResult<ThreadTransferRecord>> ReserveAsync(TransferRequest request, AuthorityTerm term, CancellationToken ct) =>
        ExecuteAsync(unit =>
        {
            var record = ThreadTransferRecord.Start(request, term);
            if (Read(unit, request.TransferId) is { } prior && prior.Request == request)
                return NoeResult<ThreadTransferRecord>.Success(prior.Record);
            if (!OwnerMatches(unit, record))
                return NoeResult<ThreadTransferRecord>.Failure(NoeErrorCode.StaleEpoch, "Source is fenced.");
            int inserted = Execute(unit, """
                INSERT INTO thread_transfers(transfer_id,command_id,thread_id,from_peer_id,from_epoch,to_peer_id,
                    transfer_trigger,carry_children_as_branches,state,authority_term,created_at_ms,updated_at_ms)
                VALUES ($id,$command,$thread,$from,$epoch,$to,$trigger,$children,'requested',$term,$now,$now)
                ON CONFLICT DO NOTHING
                """, ("$id", request.TransferId.Value), ("$command", request.CommandId.Value), ("$thread", request.ThreadId.Value),
                ("$from", request.FromPeer.Value), ("$epoch", request.FromEpoch.Value), ("$to", request.ToPeer.Value),
                ("$trigger", Snake(request.Trigger)), ("$children", request.CarryChildrenAsBranches),
                ("$term", term.Value), ("$now", request.RequestedAt.ToUnixTimeMilliseconds()));
            if (inserted == 0)
                return NoeResult<ThreadTransferRecord>.Failure(NoeErrorCode.Conflict, "Transfer already reserved.");
            WriteSnapshot(unit, new(request, record));
            return NoeResult<ThreadTransferRecord>.Success(record);
        }, ct);

    public ValueTask<TransferSnapshot?> ReadAsync(TransferId id, CancellationToken ct) => ExecuteAsync(unit => Read(unit, id), ct);

    // Only a co-located, atomic Mode A projection can prove a crash occurred BEFORE
    // submission. Clearing the dispatch reservation fences any late CoCommit callback.
    internal ValueTask<bool> TryCancelUnsubmittedAsync(TransferSnapshot previous, CancellationToken ct)
    {
        if (modeA?.CoCommit != CoCommitAsync) return ValueTask.FromResult(false);
        return ExecuteAsync(unit =>
        {
            var current = Read(unit, previous.Record.TransferId);
            if (current?.Version != previous.Version || !current.CommitPending) return false;
            using var query = Command(unit, """
                SELECT EXISTS(SELECT 1 FROM authority_log WHERE command_id=$id)
                    OR EXISTS(SELECT 1 FROM pending_authority_commands WHERE command_id=$id)
                """, ("$id", current.Request.CommandId.Value));
            if (query.ExecuteScalar() is not 0L) return false;
            Save(unit, current, current with { CommitPending = false }, null);
            return true;
        }, ct);
    }

    public ValueTask<bool> TrySaveAsync(TransferSnapshot previous, TransferSnapshot next, CommittedCommand? commit, CancellationToken ct) =>
        ExecuteAsync(unit =>
        {
            var current = Read(unit, previous.Record.TransferId);
            if (current?.Version != previous.Version || current.Record != previous.Record) return false;
            Save(unit, current, next, commit);
            return true;
        }, ct);

    /// <summary>Use as ModeAOptions.CoCommit to commit the ownership projection and log in
    /// the very same FULL transaction. Never re-enter the SQLite writer from here.</summary>
    public static ValueTask CoCommitAsync(IWriteUnit unit, CommittedCommand entry)
    {
        if (entry.Command.Kind == TransferSnapshot.CommandKind)
        {
            var id = entry.Command.Payload.GetProperty("transferId").Deserialize<TransferId>(NoeJsonConventions.Options);
            var previous = Read(unit, id) ?? throw new InvalidOperationException("Unknown transfer.");
            Save(unit, previous, previous.Committed(entry), entry);
        }
        return ValueTask.CompletedTask;
    }

    private static bool OwnerMatches(IWriteUnit unit, ThreadTransferRecord row)
    {
        using var query = Command(unit, """
            SELECT owner_peer_id,owner_epoch FROM thread_owners WHERE thread_id=$thread AND superseded_at_ms IS NULL
            """, ("$thread", row.ThreadId.Value));
        using var reader = query.ExecuteReader();
        return !reader.Read() || (reader.GetString(0) == row.FromPeer.Value && reader.GetInt64(1) == row.FromEpoch.Value);
    }

    private static void Save(IWriteUnit unit, TransferSnapshot previous, TransferSnapshot next, CommittedCommand? entry)
    {
        previous.ValidateChange(next, entry);
        var row = next.Record;
        if (entry != null)
        {
            if (!OwnerMatches(unit, row)) throw new InvalidOperationException("Owner changed during transfer.");
            Execute(unit, """
                UPDATE thread_owners SET superseded_at_ms=$now WHERE thread_id=$thread AND superseded_at_ms IS NULL;
                INSERT INTO thread_owners(thread_id,owner_epoch,owner_peer_id,authority_term,authority_log_index,transfer_id,committed_at_ms)
                VALUES ($thread,$epoch,$peer,$term,$idx,$id,$now)
                """, ("$thread", row.ThreadId.Value), ("$epoch", row.DestinationEpoch.Value), ("$peer", row.ToPeer.Value),
                ("$term", entry.Term.Value), ("$idx", entry.Index), ("$id", row.TransferId.Value), ("$now", entry.CommittedAtMs));
        }
        Execute(unit, """
            UPDATE thread_transfers SET state=$state, package_digest=$digest, authority_term=$term,
                updated_at_ms=$now, reason=$reason WHERE transfer_id=$id
            """, ("$state", Snake(row.State)), ("$digest", row.PackageDigest?.Value), ("$term", row.AuthorityTerm.Value),
            ("$now", row.UpdatedAt.ToUnixTimeMilliseconds()), ("$reason", row.Reason), ("$id", row.TransferId.Value));
        WriteSnapshot(unit, next with { Version = previous.Version + 1 });
    }

    private static void WriteSnapshot(IWriteUnit unit, TransferSnapshot snapshot) =>
        Execute(unit, """
            INSERT INTO thread_transfer_snapshots(transfer_id,snapshot_json) VALUES ($id,$json)
            ON CONFLICT(transfer_id) DO UPDATE SET snapshot_json=excluded.snapshot_json
            """, ("$id", snapshot.Record.TransferId.Value), ("$json", JsonSerializer.Serialize(snapshot, NoeJsonConventions.Options)));

    private static TransferSnapshot? Read(IWriteUnit unit, TransferId id)
    {
        using var query = Command(unit, """
            SELECT snapshot_json,state,authority_term,package_digest,thread_id,command_id,from_peer_id,from_epoch,to_peer_id
            FROM thread_transfers LEFT JOIN thread_transfer_snapshots USING(transfer_id) WHERE transfer_id=$id
            """, ("$id", id.Value));
        using var reader = query.ExecuteReader();
        if (!reader.Read()) return null;
        var snapshot = JsonSerializer.Deserialize<TransferSnapshot>(reader.GetString(0), NoeJsonConventions.Options)!;
        var row = snapshot.Record;
        if (row.TransferId != id || Snake(row.State) != reader.GetString(1) || row.AuthorityTerm.Value != reader.GetInt64(2) ||
            row.PackageDigest?.Value != (reader.IsDBNull(3) ? null : reader.GetString(3)) ||
            row.ThreadId.Value != reader.GetString(4) || snapshot.Request.CommandId.Value != reader.GetString(5) ||
            row.FromPeer.Value != reader.GetString(6) || row.FromEpoch.Value != reader.GetInt64(7) || row.ToPeer.Value != reader.GetString(8))
            throw new InvalidDataException("Transfer snapshot diverged from its authoritative row.");
        return snapshot;
    }

    private static string Snake(Enum value) => JsonNamingPolicy.SnakeCaseLower.ConvertName(value.ToString());

    private static int Execute(IWriteUnit unit, string sql, params (string, object?)[] args)
    {
        using var command = Command(unit, sql, args);
        return command.ExecuteNonQuery();
    }

    private static DbCommand Command(IWriteUnit unit, string sql, params (string, object?)[] args)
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
