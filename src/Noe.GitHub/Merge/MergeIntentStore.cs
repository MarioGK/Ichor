using System.Data.Common;
using Noe.Abstractions.Events;
using Noe.Abstractions.Queues;
using Noe.Contracts.Agents;
using Noe.Contracts.Events;
using Noe.Ledger;
using Noe.Primitives;

namespace Noe.GitHub.Merge;

/// <summary>Uses the main writer and the existing merge_intents mapping. The budget belongs to the PR,
/// not to a delivery, process or verification round. A fresh round can have a completely new head.</summary>
public sealed class MergeIntentStore(ISqliteWriteExecutor writer, TimeProvider clock)
{
    internal ValueTask<int> AttemptsAsync(MergeRequest request, int initial, CancellationToken ct) =>
        writer.ExecuteAsync((unit, _) => ValueTask.FromResult(Attempts(unit, request, initial)), ct);

    private static int Attempts(IWriteUnit unit, MergeRequest request, int initial)
    {
        using var query = Command(unit, """
            SELECT coalesce(max(update_attempts), 0) FROM merge_intents
            WHERE project_id=$project AND repository_id=$repo AND pr_number=$number
            """, ("$project", request.ProjectId.Value), ("$repo", request.RepositoryId),
            ("$number", request.PrNumber));
        return Math.Max(initial, Convert.ToInt32(query.ExecuteScalar()));
    }

    internal ValueTask<int?> ReserveUpdateAsync(MergeRequest request, string method, EffectId effect,
        int initial, int limit, CancellationToken ct) =>
        writer.ExecuteAsync<int?>((unit, _) =>
        {
            var attempts = Attempts(unit, request, initial);
            if (attempts >= limit) return ValueTask.FromResult<int?>(null);
            if (!Write(unit, request, method, effect, attempts + 1, "base_moved"))
                return ValueTask.FromResult<int?>(null);
            return ValueTask.FromResult<int?>(attempts + 1);
        }, ct);

    internal ValueTask<bool> RecordSubmissionAsync(MergeRequest request, string method, EffectId effect,
        int attempts, bool queue, CancellationToken ct) =>
        writer.ExecuteAsync((unit, _) => ValueTask.FromResult(Write(unit, request, method, effect, attempts,
            queue ? "enqueueing" : "merging")), ct);

    internal ValueTask<bool> AbortBeforeSubmissionAsync(MergeRequest request, EffectId effect, string reason) =>
        writer.ExecuteAsync(async (unit, _) =>
        {
            using var abort = Command(unit, """
                UPDATE merge_intents SET status='aborted', reason=$reason, updated_at_ms=$now, completed_at_ms=$now,
                    update_attempts=update_attempts - CASE WHEN status='base_moved' THEN 1 ELSE 0 END
                WHERE round_key=$round AND effect_id=$effect AND status IN ('merging', 'enqueueing', 'base_moved')
                  AND completed_at_ms IS NULL
                """, ("$round", request.RoundKey.Value), ("$effect", effect.Value), ("$reason", reason),
                ("$now", clock.GetUtcNow().ToUnixTimeMilliseconds()));
            if (abort.ExecuteNonQuery() != 1)
                throw new InvalidOperationException("The dispatch no longer owns the merge intent.");

            // FailAsync also appends the immutable attempt. Run it on this transaction so a
            // failure rolls back both changes and the actor never waits on its own queue.
            var ledger = new SqliteExecutionLedger(new TransactionWriter(unit), [], clock, () => request.AuthorityTerm);
            await ledger.FailAsync(effect, new(reason), CancellationToken.None);
            return true;
        });

    private sealed class TransactionWriter(IWriteUnit unit) : ISqliteWriteExecutor
    {
        public ValueTask<T> ExecuteAsync<T>(Func<IWriteUnit, CancellationToken, ValueTask<T>> operation,
            CancellationToken ct = default) => operation(unit, ct);
    }

    internal ValueTask<Submission?> SubmissionAsync(MergeRequest request, CancellationToken ct) =>
        writer.ExecuteAsync<Submission?>((unit, _) =>
        {
            using var query = Command(unit, """
                SELECT effect_id, status FROM merge_intents WHERE round_key=$round AND base_branch=$base
                  AND expected_head_sha=$head AND status IN ('merging', 'enqueueing')
                """, ("$round", request.RoundKey.Value), ("$base", request.BaseBranch), ("$head", request.ExpectedHeadSha.Value));
            using var row = query.ExecuteReader();
            Submission? result = row.Read() ? new(new(row.GetString(0)), row.GetString(1) == "enqueueing") : null;
            return ValueTask.FromResult(result);
        }, ct);

    internal ValueTask<bool> RecordMergeAsync(RoundKey round, EffectId effect, GitRevision commit) =>
        writer.ExecuteAsync((unit, _) =>
        {
            using var update = Command(unit, """
                UPDATE merge_intents SET status='merged', merge_commit_sha=$commit, updated_at_ms=$now
                WHERE round_key=$round AND effect_id=$effect AND status IN ('merging', 'enqueueing')
                """, ("$round", round.Value), ("$effect", effect.Value), ("$commit", commit.Value),
                ("$now", clock.GetUtcNow().ToUnixTimeMilliseconds()));
            return ValueTask.FromResult(update.ExecuteNonQuery() == 1);
        });

    private bool Write(IWriteUnit unit, MergeRequest request, string method, EffectId effect, int attempts, string status)
    {
        using var insert = Command(unit, """
            INSERT INTO merge_intents (merge_intent_id, request_id, round_key, project_id, repository_id,
                pr_number, base_branch, expected_head_sha, expected_base_sha, policy_digest, method,
                is_merge_group, status, update_attempts, effect_id, requested_by_user_id,
                authority_term, created_at_ms, updated_at_ms)
            VALUES ($round, $request, $round, $project, $repo, $number, $base, $head, $baseSha, $policy,
                $method, 0, $status, $attempts, $effect, $actor, $term, $now, $now)
            ON CONFLICT(merge_intent_id) DO UPDATE SET status=excluded.status, effect_id=excluded.effect_id,
                update_attempts=excluded.update_attempts, updated_at_ms=excluded.updated_at_ms
            WHERE merge_intents.status='merging' AND excluded.status='base_moved'
                AND merge_intents.base_branch=excluded.base_branch
            """, ("$round", request.RoundKey.Value), ("$request", request.RequestId.Value),
            ("$project", request.ProjectId.Value), ("$repo", request.RepositoryId), ("$number", request.PrNumber),
            ("$base", request.BaseBranch), ("$head", request.ExpectedHeadSha.Value), ("$baseSha", request.ExpectedBaseSha.Value),
            ("$policy", request.PolicyDigest.Value), ("$method", method), ("$status", status),
            ("$attempts", attempts), ("$effect", effect.Value),
            ("$actor", request.RequestedByUserId?.Value), ("$term", request.AuthorityTerm.Value),
            ("$now", clock.GetUtcNow().ToUnixTimeMilliseconds()));
        return insert.ExecuteNonQuery() == 1;
    }

    internal ValueTask<RecordedMerge?> FindAsync(ProjectId project, string repository, int number, GitRevision head,
        string baseBranch, CancellationToken ct) =>
        writer.ExecuteAsync<RecordedMerge?>((unit, _) =>
        {
            using var query = Command(unit, """
                SELECT round_key, merge_commit_sha, effect_id, completed_at_ms FROM merge_intents
                WHERE project_id=$project AND repository_id=$repo AND pr_number=$number AND base_branch=$base
                  AND expected_head_sha=$head AND status='merged' AND merge_commit_sha IS NOT NULL
                """, ("$project", project.Value), ("$repo", repository), ("$number", number),
                ("$base", baseBranch), ("$head", head.Value));
            using var row = query.ExecuteReader();
            RecordedMerge? result = row.Read() ? new(new(row.GetString(0)), new(row.GetString(1)),
                row.IsDBNull(2) ? null : new EffectId(row.GetString(2)), !row.IsDBNull(3)) : null;
            return ValueTask.FromResult(result);
        }, ct);

    internal ValueTask<bool> CompleteAsync(RecordedMerge merge, IEventBus bus, NoeEventEnvelope envelope, CancellationToken ct) =>
        writer.ExecuteAsync((unit, _) =>
        {
            using var update = Command(unit, """
                UPDATE merge_intents SET completed_at_ms=$now, updated_at_ms=$now
                WHERE round_key=$round AND status='merged' AND merge_commit_sha=$commit AND completed_at_ms IS NULL
                """, ("$now", clock.GetUtcNow().ToUnixTimeMilliseconds()), ("$round", merge.Round.Value),
                ("$commit", merge.Commit.Value));
            if (update.ExecuteNonQuery() == 0) return ValueTask.FromResult(false);
            // The event and settlement marker commit together, including on recovery after a crash.
            bus.Publish(unit, envelope);
            return ValueTask.FromResult(true);
        }, ct);

    private static DbCommand Command(IWriteUnit unit, string sql, params ReadOnlySpan<(string Name, object? Value)> parameters)
    {
        var command = unit.Connection.CreateCommand();
        command.Transaction = unit.Transaction;
        command.CommandText = sql;
        foreach (var (name, value) in parameters)
        {
            var parameter = command.CreateParameter();
            parameter.ParameterName = name;
            parameter.Value = value ?? DBNull.Value;
            command.Parameters.Add(parameter);
        }
        return command;
    }
}

internal sealed record RecordedMerge(RoundKey Round, GitRevision Commit, EffectId? EffectId, bool Completed);
internal sealed record Submission(EffectId EffectId, bool Queued);
