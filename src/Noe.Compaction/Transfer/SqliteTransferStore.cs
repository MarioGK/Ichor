using System.Data.Common;
using System.Text.Json;
using Noe.Abstractions.Mesh;
using Noe.Abstractions.Queues;
using Noe.Authority.ModeA;
using Noe.Contracts.Mesh;
using Noe.Contracts.Policy;
using Noe.Contracts.Providers;
using Noe.Ledger;
using Noe.Primitives;
using Noe.Primitives.Serialization;

namespace Noe.Compaction.Transfer;

/// <summary>Uses the D01 thread_transfers and thread_owners mappings. Extra recovery data
/// is kept in a companion row so an existing main database needs no column changes.</summary>
public sealed class SqliteTransferStore(ISqliteWriteExecutor writer, ModeAOptions? modeA = null,
    IAuthorityDispatchGuard? dispatchGuard = null) : ITransferStore
{
    public SqliteTransferStore(ISqliteWriteExecutor writer, ModeAOptions? modeA) : this(writer, modeA, null) { }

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
        CREATE TABLE IF NOT EXISTS transfer_cleanup_obligations (
            transfer_id TEXT PRIMARY KEY REFERENCES thread_transfers(transfer_id),
            prior_state TEXT NOT NULL CHECK(prior_state IN ('source_frozen','package_durable','destination_prepared'))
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
            if (!_initialized)
            {
                Execute(unit, Schema);
                // Earlier replay skipped Requested because there was no frozen journal
                // tip. Normal aborts already performed cleanup before saving rollback.
                Execute(unit, """
                    INSERT OR IGNORE INTO transfer_cleanup_obligations(transfer_id,prior_state)
                    SELECT transfer_id,'source_frozen'
                    FROM thread_transfers JOIN thread_transfer_snapshots USING(transfer_id)
                    WHERE state='rolled_back' AND package_digest IS NULL
                        AND reason GLOB 'Superseded by committed transfer ?*.'
                        AND CASE WHEN json_valid(snapshot_json) THEN
                            json_extract(snapshot_json,'$.frozen') IS NULL
                            AND json_extract(snapshot_json,'$.abortReason') IS NOT reason
                            AND json_extract(snapshot_json,'$.cleanupCompleted') IS NOT 1
                        END
                    """);
            }
            return ValueTask.FromResult(run(unit));
        }, ct);
        _initialized = true;
        return result;
    }

    /// <summary>Install the initial owner once. Missing current ownership is never inferred from a request.</summary>
    public ValueTask<bool> BootstrapOwnershipAsync(ThreadOwnership owner, AuthorityTerm term, DateTimeOffset at,
        CancellationToken ct = default) =>
        ExecuteAsync(unit => Execute(unit, """
            INSERT INTO thread_owners(thread_id,owner_epoch,owner_peer_id,authority_term,authority_log_index,committed_at_ms)
            SELECT $thread,$epoch,$peer,$term,0,$now
            WHERE NOT EXISTS (SELECT 1 FROM thread_owners WHERE thread_id=$thread)
            """, ("$thread", owner.ThreadId.Value), ("$epoch", owner.OwnerEpoch.Value), ("$peer", owner.OwnerPeerId.Value),
            ("$term", term.Value), ("$now", at.ToUnixTimeMilliseconds())) == 1, ct);

    public async ValueTask ValidateFenceAsync(TransferFence fence, CancellationToken ct) =>
        await ExecuteAsync(unit =>
        {
            var current = Read(unit, fence.TransferId);
            if (current?.Record.State == TransferState.RolledBack && fence.Snapshot.AbortReason != null)
                ValidateCleanup(unit, fence, current);
            else
                ValidateFence(unit, fence, current);
            return true;
        }, ct);

    internal ValueTask<List<TransferId>> ListCleanupAsync(CancellationToken ct) =>
        ExecuteAsync(unit =>
        {
            using var query = Command(unit, "SELECT transfer_id FROM transfer_cleanup_obligations ORDER BY transfer_id");
            using var reader = query.ExecuteReader();
            var ids = new List<TransferId>();
            while (reader.Read()) ids.Add(new(reader.GetString(0)));
            return ids;
        }, ct);

    internal ValueTask<TransferSnapshot?> ReadCleanupAsync(TransferSnapshot terminal, CancellationToken ct) =>
        ExecuteAsync(unit => ReadCleanup(unit, terminal), ct);

    private static TransferSnapshot? ReadCleanup(IWriteUnit unit, TransferSnapshot terminal)
    {
        using var query = Command(unit, "SELECT prior_state FROM transfer_cleanup_obligations WHERE transfer_id=$id",
            ("$id", terminal.Record.TransferId.Value));
        if (query.ExecuteScalar() is not string state) return null;
        var prior = state switch
        {
            // The cleanup scope includes a freeze that never returned its journal tip.
            "source_frozen" => terminal.Frozen == null ? TransferState.Requested : TransferState.SourceFrozen,
            "package_durable" => TransferState.PackageDurable,
            "destination_prepared" => TransferState.DestinationPrepared,
            _ => throw new InvalidDataException("Unknown superseded transfer stage.")
        };
        // Use the post-rollback version so a delayed call holding the original
        // preparation or abort fence cannot use this cleanup authorization.
        return terminal with
        {
            Record = terminal.Record with { State = prior, Reason = null },
            AbortReason = terminal.AbortReason ?? terminal.Record.Reason
        };
    }

    private void ValidateCleanup(IWriteUnit unit, TransferFence fence, TransferSnapshot? terminal)
    {
        fence.RequireAuthority(dispatchGuard == null ? unit : null);
        if (dispatchGuard?.CanDispatch(unit, fence.ExpectedTerm) == false)
            throw new TransferFencedException(NoeErrorCode.StaleTerm);
        if (terminal?.Record.State != TransferState.RolledBack || fence.Snapshot.AbortReason == null ||
            fence.Snapshot.CommitPending)
            throw new TransferFencedException(NoeErrorCode.Conflict);
        fence.RequireSnapshot(ReadCleanup(unit, terminal));
        // Only transfer-scoped discard/unfreeze is authorized after the epoch
        // has advanced. Ordinary state writes still require the exact live owner.
        var owner = CurrentOwner(unit, terminal.Record.ThreadId);
        if (owner == null || owner.Owner.OwnerEpoch <= terminal.Record.FromEpoch || owner.Term > fence.ExpectedTerm)
            throw new TransferFencedException(NoeErrorCode.StaleEpoch);
    }

    internal async ValueTask CompleteCleanupAsync(TransferFence fence, CancellationToken ct) =>
        await ExecuteAsync(unit =>
        {
            var terminal = Read(unit, fence.TransferId);
            ValidateCleanup(unit, fence, terminal);
            // A deleted obligation alone is indistinguishable from a legacy omission.
            if (fence.Record.State == TransferState.Requested)
                WriteSnapshot(unit, terminal! with { CleanupCompleted = true });
            return Execute(unit, "DELETE FROM transfer_cleanup_obligations WHERE transfer_id=$id",
                ("$id", fence.TransferId.Value));
        }, ct);

    private static void ValidateFence(IWriteUnit unit, TransferFence fence, TransferSnapshot? current, TransferSnapshot? next = null)
    {
        fence.RequireAuthority(unit);
        fence.RequireSnapshot(current, next);
        if (!OwnerMatches(unit, fence.ExpectedOwner, fence.ExpectedTerm))
            throw new TransferFencedException(NoeErrorCode.StaleEpoch);
    }

    public ValueTask<NoeResult<ThreadTransferRecord>> ReserveAsync(TransferRequest request, AuthorityTerm term, CancellationToken ct) =>
        ReserveAsync(request, term, null, ct);

    internal async ValueTask<NoeResult<ThreadTransferRecord>> ReserveAsync(TransferRequest request, AuthorityTerm term,
        IAuthorityLog? authority, CancellationToken ct)
    {
        // A local leadership ticket alone cannot prove quorum. Never hold the
        // writer while obtaining a read index from the other voters.
        var majority = dispatchGuard as IAsyncAuthorityDispatchGuard ?? authority as IAsyncAuthorityDispatchGuard;
        if (majority != null && !await majority.EnsureCanDispatchAsync(term, ct))
            return NoeResult<ThreadTransferRecord>.Failure(NoeErrorCode.StaleTerm, "Cannot verify transfer authority.");
        return await ExecuteAsync(unit =>
        {
            // Earlier writes in this batch may already have changed the holder
            // even though the log has not yet published its new in-memory state.
            var guard = dispatchGuard ?? authority as IAuthorityDispatchGuard;
            if (guard == null && authority == null)
                return NoeResult<ThreadTransferRecord>.Failure(NoeErrorCode.AuthorityUnavailable, "Cannot verify transfer authority.");
            if ((authority != null && (!authority.IsAuthority || authority.CurrentTerm != term)) ||
                (guard != null && !guard.CanDispatch(unit, term)))
                return NoeResult<ThreadTransferRecord>.Failure(NoeErrorCode.StaleTerm, "Transfer authority changed.");
            var record = ThreadTransferRecord.Start(request, term);
            if (Read(unit, request.TransferId) is { } prior && prior.Request == request)
                return NoeResult<ThreadTransferRecord>.Success(prior.Record);
            if (!OwnerMatches(unit, new(record.ThreadId, record.FromPeer, record.FromEpoch), term))
                return NoeResult<ThreadTransferRecord>.Failure(NoeErrorCode.StaleEpoch, "Source is fenced.");
            if (!TryInsert(unit, request, record))
                return NoeResult<ThreadTransferRecord>.Failure(NoeErrorCode.Conflict, "Transfer already reserved.");
            return NoeResult<ThreadTransferRecord>.Success(record);
        }, ct);
    }

    private static bool TryInsert(IWriteUnit unit, TransferRequest request, ThreadTransferRecord record)
    {
        int inserted = Execute(unit, """
            INSERT INTO thread_transfers(transfer_id,command_id,thread_id,from_peer_id,from_epoch,to_peer_id,
                transfer_trigger,carry_children_as_branches,package_digest,state,authority_term,created_at_ms,updated_at_ms)
            VALUES ($id,$command,$thread,$from,$epoch,$to,$trigger,$children,$digest,$state,$term,$now,$now)
            ON CONFLICT DO NOTHING
            """, ("$id", request.TransferId.Value), ("$command", request.CommandId.Value), ("$thread", request.ThreadId.Value),
            ("$from", request.FromPeer.Value), ("$epoch", request.FromEpoch.Value), ("$to", request.ToPeer.Value),
            ("$trigger", Snake(request.Trigger)), ("$children", request.CarryChildrenAsBranches),
            ("$digest", record.PackageDigest?.Value), ("$state", Snake(record.State)),
            ("$term", record.AuthorityTerm.Value), ("$now", request.RequestedAt.ToUnixTimeMilliseconds()));
        if (inserted == 0) return false;
        WriteSnapshot(unit, new(request, record));
        return true;
    }

    public ValueTask<TransferSnapshot?> ReadAsync(TransferId id, CancellationToken ct) => ExecuteAsync(unit => Read(unit, id), ct);

    // The shared ledger exposes lookup by effect ID only. A replicated transfer
    // has just the intent key and must never create an effect to inspect it.
    internal async ValueTask ValidateFollowerEvidenceAsync(EffectIntent intent, ExternalReceipt evidence,
        EffectRecord? expected, CancellationToken ct) =>
        await ExecuteAsync(unit =>
        {
            using var query = Command(unit, """
                SELECT effect_id, attempts, effect_kind, payload_json, payload_digest, effect_state, receipt_json
                FROM effects WHERE intent_key=$key
                """, ("$key", intent.IntentKey.Value));
            using var reader = query.ExecuteReader();
            if (!reader.Read())
            {
                if (expected != null) throw new EffectIntentConflictException(intent.IntentKey);
                return false;
            }
            if ((expected != null && (reader.GetString(0) != expected.EffectId.Value || reader.GetInt32(1) != expected.Attempts)) ||
                reader.GetString(2) != intent.EffectKind || reader.GetString(3) != intent.PayloadJson ||
                (!reader.IsDBNull(4) && reader.GetString(4) != Sha256Digest.Compute(intent.PayloadJson).Value) ||
                reader.GetString(5) != "confirmed" || reader.IsDBNull(6) || reader.GetString(6) != evidence.ReceiptJson)
                throw new EffectIntentConflictException(intent.IntentKey);
            return true;
        }, ct);

    // Only a co-located, atomic Mode A projection can prove a crash occurred BEFORE
    // submission. Clearing the dispatch reservation fences any late CoCommit callback.
    internal ValueTask<bool> TryCancelUnsubmittedAsync(TransferFence fence, CancellationToken ct)
    {
        if (modeA?.CoCommit != CoCommitAsync) return ValueTask.FromResult(false);
        return ExecuteAsync(unit =>
        {
            var current = Read(unit, fence.TransferId);
            ValidateFence(unit, fence, current);
            if (!current!.CommitPending) return false;
            using var query = Command(unit, """
                SELECT EXISTS(SELECT 1 FROM authority_log WHERE command_id=$id)
                    OR EXISTS(SELECT 1 FROM pending_authority_commands WHERE command_id=$id)
                """, ("$id", current.Request.CommandId.Value));
            if (query.ExecuteScalar() is not 0L) return false;
            Save(unit, current, current with { CommitPending = false }, null);
            return true;
        }, ct);
    }

    public ValueTask<bool> TrySaveAsync(TransferFence fence, TransferSnapshot next, CommittedCommand? commit, CancellationToken ct) =>
        ExecuteAsync(unit =>
        {
            var current = Read(unit, fence.TransferId);
            if (current?.Version != fence.Snapshot.Version || current.Record != fence.Snapshot.Record) return false;
            if (commit == null)
            {
                ValidateFence(unit, fence, current, next);
                Save(unit, current, next, null);
            }
            else
            {
                current.ValidateChange(next, commit);
                Apply(unit, commit, requirePreparation: true);
            }
            return true;
        }, ct);

    /// <summary>Local Mode A submissions must have a matching durable dispatch reservation.</summary>
    public static ValueTask CoCommitAsync(IWriteUnit unit, CommittedCommand entry)
    {
        if (entry.Command.Kind == TransferSnapshot.CommandKind) Apply(unit, entry, requirePreparation: true);
        return ValueTask.CompletedTask;
    }

    internal static bool IsAppliedModeAEntry(IWriteUnit unit, CommittedCommand entry)
    {
        // Catch-up may start behind an existing ownership projection.
        if (entry.Command.Ownership is { } owner && CurrentOwner(unit, owner.ThreadId)?.Index >= entry.Index)
            return true;
        // New local submissions advance this cursor only AFTER the hook succeeds.
        using var query = Command(unit, """
            SELECT CAST(value AS INTEGER) FROM authority_local_state WHERE key='applied_projection_index'
            """);
        return query.ExecuteScalar() is long applied && entry.Index <= applied;
    }

    /// <summary>Replay a verified log entry inside the caller's transaction. Followers need only
    /// their initial ownership and ordered commits, never the source's private preparation.</summary>
    public static void ApplyCommittedTransferProjection(IWriteUnit unit, CommittedCommand entry)
    {
        if (entry.Command.Kind != TransferSnapshot.CommandKind) return;
        Execute(unit, Schema);
        Apply(unit, entry, requirePreparation: false);
    }

    private static void Apply(IWriteUnit unit, CommittedCommand entry, bool requirePreparation)
    {
        var command = entry.Command;
        var payload = command.Payload.Deserialize<TransferCommitPayload>(NoeJsonConventions.Options);
        if (payload == null || payload.TransferId == default || payload.PackageDigest == default ||
            payload.FromEpoch.Value is 0 or long.MaxValue || payload.FromPeer == payload.OwnerPeerId ||
            payload.FromEpoch.Next() != payload.OwnerEpoch || command.PayloadDigest != Sha256Digest.Compute(command.Payload.GetRawText()) ||
            command.Ownership != new ThreadOwnership(payload.ThreadId, payload.OwnerPeerId, payload.OwnerEpoch))
            throw new InvalidDataException("Invalid committed ownership payload.");

        var current = CurrentOwner(unit, payload.ThreadId) ?? throw new InvalidDataException("Missing current ownership.");
        if (current.Index > entry.Index)
        {
            if (requirePreparation) throw new InvalidDataException("Local ownership commit is behind the current owner.");
            return;
        }
        var previous = Read(unit, payload.TransferId);
        if (previous != null && (previous.Request.CommandId != command.CommandId ||
            previous.Record.ThreadId != payload.ThreadId || previous.Record.FromPeer != payload.FromPeer ||
            previous.Record.FromEpoch != payload.FromEpoch || previous.Record.ToPeer != payload.OwnerPeerId))
            throw new InvalidDataException("Committed ownership conflicts with the reserved transfer.");
        if (current.Index == entry.Index)
        {
            if (current.Owner != command.Ownership || current.Term != entry.Term || current.TransferId != payload.TransferId)
                throw new InvalidDataException("Conflicting ownership at the applied log index.");
            // Repair ownership-only projections from older followers on snapshot replay.
            if (previous == null && !requirePreparation)
                InsertCommitted(unit, entry, payload);
            else if (previous == null || !TransferStateMachine.IsCommitted(previous.Record.State) ||
                previous.Record.PackageDigest != payload.PackageDigest)
                throw new InvalidDataException("Conflicting transfer at the applied log index.");
            return;
        }
        if (current.Term > entry.Term || current.Owner.OwnerPeerId != payload.FromPeer || current.Owner.OwnerEpoch != payload.FromEpoch)
            throw new InvalidDataException("Owner changed during transfer.");

        if (!requirePreparation && previous is { CommitPending: false } && previous.Record.AuthorityTerm < entry.Term &&
            TransferStateMachine.CanAbort(previous.Record.State) &&
            (previous.Record.PackageDigest == null || previous.Record.PackageDigest == payload.PackageDigest))
        {
            // A successor can reuse the frozen source and its sealed package. Recovery
            // must activate and retire this transfer, even if a local abort had started.
            var committed = previous.Record with
            {
                State = TransferState.OwnershipCommitted, PackageDigest = payload.PackageDigest,
                AuthorityTerm = entry.Term, UpdatedAt = DateTimeOffset.FromUnixTimeMilliseconds(entry.CommittedAtMs)
            };
            if (previous.Package is { } package && (!package.Matches(committed) || package.Journal != previous.Frozen))
                throw new InvalidDataException("Committed ownership conflicts with the saved package.");
            RecordCleanup(unit, previous.Record);
            Update(unit, previous with { Record = committed, AbortReason = null, CommittedBySuccessor = true });
        }
        else if (previous != null)
            Save(unit, previous, previous.Committed(entry), entry);
        else if (requirePreparation)
            throw new InvalidDataException("Unknown local transfer.");
        else
        {
            // Only commits replicate. A subsequent transfer out of this epoch supersedes
            // its old fence and installs a new one in the same transaction.
            if (current.TransferId is { } priorId && Read(unit, priorId) is { } prior &&
                prior.Record.State is TransferState.OwnershipCommitted or TransferState.DestinationActivated)
            {
                if (prior.Record.ThreadId != payload.ThreadId || prior.Record.DestinationEpoch != payload.FromEpoch ||
                    prior.Record.ToPeer != payload.FromPeer || prior.Record.AuthorityTerm > entry.Term)
                    throw new InvalidDataException("Previous transfer does not match the superseded owner.");
                Update(unit, prior with { Record = prior.Record with { State = TransferState.SourceRetired,
                    AuthorityTerm = entry.Term, UpdatedAt = DateTimeOffset.FromUnixTimeMilliseconds(entry.CommittedAtMs) } });
            }
            InsertCommitted(unit, entry, payload);
        }
        Execute(unit, """
            UPDATE thread_owners SET superseded_at_ms=$now WHERE thread_id=$thread AND superseded_at_ms IS NULL;
            INSERT INTO thread_owners(thread_id,owner_epoch,owner_peer_id,authority_term,authority_log_index,transfer_id,committed_at_ms)
            VALUES ($thread,$epoch,$peer,$term,$idx,$id,$now)
            """, ("$thread", payload.ThreadId.Value), ("$epoch", payload.OwnerEpoch.Value), ("$peer", payload.OwnerPeerId.Value),
            ("$term", entry.Term.Value), ("$idx", entry.Index), ("$id", payload.TransferId.Value), ("$now", entry.CommittedAtMs));
    }

    private static void InsertCommitted(IWriteUnit unit, CommittedCommand entry, TransferCommitPayload payload)
    {
        var committedAt = DateTimeOffset.FromUnixTimeMilliseconds(entry.CommittedAtMs);
        // The unique in-flight index permits one private reservation on a former authority.
        // A pending submission has an unknown outcome and must still block conflicting replay.
        using var reservation = Command(unit, """
            SELECT transfer_id FROM thread_transfers
            WHERE thread_id=$thread AND transfer_id<>$id AND from_epoch<=$epoch AND authority_term<$term
                AND state NOT IN ('source_retired','rolled_back','failed')
            """, ("$thread", payload.ThreadId.Value), ("$id", payload.TransferId.Value),
            ("$epoch", payload.FromEpoch.Value), ("$term", entry.Term.Value));
        if (reservation.ExecuteScalar() is string id && Read(unit, new(id)) is { CommitPending: false } stale &&
            TransferStateMachine.CanAbort(stale.Record.State))
        {
            var rollback = stale.Record.Abort(entry.Term, committedAt, $"Superseded by committed transfer {payload.TransferId}.");
            RecordCleanup(unit, stale.Record);
            Save(unit, stale, stale with { Record = rollback.Value }, null);
        }

        // Preparation-only options are absent from xfer.commit and never used after commit.
        var request = new TransferRequest(payload.TransferId, entry.Command.CommandId, payload.ThreadId, payload.FromPeer,
            payload.FromEpoch, payload.OwnerPeerId, TransferTrigger.UserRequest, false, committedAt);
        var record = ThreadTransferRecord.Start(request, entry.Term) with
        {
            State = TransferState.OwnershipCommitted, PackageDigest = payload.PackageDigest
        };
        if (!TryInsert(unit, request, record))
            throw new InvalidDataException("Conflicting transfer during ownership replay.");
    }

    private static void RecordCleanup(IWriteUnit unit, ThreadTransferRecord row)
    {
        // Admission can freeze before SourceFrozen is saved. Both stages need
        // source cleanup, including on schemas permitting only participant stages.
        var scope = row.State == TransferState.Requested ? TransferState.SourceFrozen : row.State;
        Execute(unit, "INSERT OR IGNORE INTO transfer_cleanup_obligations(transfer_id,prior_state) VALUES ($id,$state)",
            ("$id", row.TransferId.Value), ("$state", Snake(scope)));
    }

    private sealed record AppliedOwner(ThreadOwnership Owner, AuthorityTerm Term, long Index, TransferId? TransferId);

    private static AppliedOwner? CurrentOwner(IWriteUnit unit, ThreadId thread)
    {
        using var query = Command(unit, """
            SELECT owner_peer_id,owner_epoch,authority_term,authority_log_index,transfer_id
            FROM thread_owners WHERE thread_id=$thread AND superseded_at_ms IS NULL
            """, ("$thread", thread.Value));
        using var reader = query.ExecuteReader();
        return reader.Read()
            ? new(new(thread, new(reader.GetString(0)), new(reader.GetInt64(1))), new(reader.GetInt64(2)),
                reader.GetInt64(3), reader.IsDBNull(4) ? null : new TransferId(reader.GetString(4)))
            : null;
    }

    private static bool OwnerMatches(IWriteUnit unit, ThreadOwnership expected, AuthorityTerm term) =>
        CurrentOwner(unit, expected.ThreadId) is { } current && current.Owner == expected && current.Term <= term;

    private static void Save(IWriteUnit unit, TransferSnapshot previous, TransferSnapshot next, CommittedCommand? entry)
    {
        previous.ValidateChange(next, entry);
        Update(unit, next);
    }

    private static void Update(IWriteUnit unit, TransferSnapshot next)
    {
        var row = next.Record;
        Execute(unit, """
            UPDATE thread_transfers SET state=$state, package_digest=$digest, authority_term=$term,
                updated_at_ms=$now, reason=$reason WHERE transfer_id=$id
            """, ("$state", Snake(row.State)), ("$digest", row.PackageDigest?.Value), ("$term", row.AuthorityTerm.Value),
            ("$now", row.UpdatedAt.ToUnixTimeMilliseconds()), ("$reason", row.Reason), ("$id", row.TransferId.Value));
        WriteSnapshot(unit, next with { Version = next.Version + 1 });
        if (row.State == TransferState.SourceRetired)
            Execute(unit, "DELETE FROM transfer_cleanup_obligations WHERE transfer_id=$id", ("$id", row.TransferId.Value));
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
