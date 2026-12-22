using System.Data.Common;
using Microsoft.Data.Sqlite;
using Noe.Abstractions.Queues;
using Noe.Contracts.Policy;
using Noe.Primitives;

namespace Noe.Identity.Multiplayer;

public sealed partial class SqliteMultiplayerStore
{
    public async ValueTask UpsertNeedsYouRequestAsync(NeedsYouRequestRecord request, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(request);
        await _writeExecutor.ExecuteAsync(
            async (unit, token) =>
            {
                await using DbCommand cmd = CreateCommand(unit, """
                    INSERT INTO needs_you
                      (request_id, workspace_id, project_id, thread_id, kind, state, title, summary, options_json,
                       urgent, version, claimed_by_user_id, claimed_at_ms, answered_by_user_id, answer_ref,
                       authority_term, created_at_ms, updated_at_ms, expires_at_ms, resolved_at_ms)
                    VALUES
                      (@request_id, @workspace_id, @project_id, @thread_id, @kind, @state, @title, @summary, @options_json,
                       @urgent, @version, @claimed_by_user_id, @claimed_at_ms, @answered_by_user_id, @answer_ref,
                       @authority_term, @created_at_ms, @updated_at_ms, @expires_at_ms, @resolved_at_ms)
                    ON CONFLICT (request_id) DO UPDATE SET
                      workspace_id = excluded.workspace_id,
                      project_id = excluded.project_id,
                      thread_id = excluded.thread_id,
                      kind = excluded.kind,
                      state = excluded.state,
                      title = excluded.title,
                      summary = excluded.summary,
                      options_json = excluded.options_json,
                      urgent = excluded.urgent,
                      version = excluded.version,
                      claimed_by_user_id = excluded.claimed_by_user_id,
                      claimed_at_ms = excluded.claimed_at_ms,
                      answered_by_user_id = excluded.answered_by_user_id,
                      answer_ref = excluded.answer_ref,
                      authority_term = excluded.authority_term,
                      updated_at_ms = excluded.updated_at_ms,
                      expires_at_ms = excluded.expires_at_ms,
                      resolved_at_ms = excluded.resolved_at_ms;
                    """);
                AddParam(cmd, "@request_id", request.RequestId.Value);
                AddParam(cmd, "@workspace_id", request.WorkspaceId.Value);
                AddParam(cmd, "@project_id", request.ProjectId.Value);
                AddParam(cmd, "@thread_id", request.ThreadId?.Value);
                AddParam(cmd, "@kind", request.Kind.ToString());
                AddParam(cmd, "@state", request.State.ToString());
                AddParam(cmd, "@title", request.Title);
                AddParam(cmd, "@summary", request.Summary);
                AddParam(cmd, "@options_json", request.OptionsJson);
                AddParam(cmd, "@urgent", request.Urgent ? 1 : 0);
                AddParam(cmd, "@version", request.Version);
                AddParam(cmd, "@claimed_by_user_id", request.ClaimedByUserId?.Value);
                AddParam(cmd, "@claimed_at_ms", request.ClaimedAt?.ToUnixTimeMilliseconds());
                AddParam(cmd, "@answered_by_user_id", request.AnsweredByUserId?.Value);
                AddParam(cmd, "@answer_ref", request.AnswerRef);
                AddParam(cmd, "@authority_term", request.AuthorityTerm.Value);
                AddParam(cmd, "@created_at_ms", request.CreatedAt.ToUnixTimeMilliseconds());
                AddParam(cmd, "@updated_at_ms", request.UpdatedAt.ToUnixTimeMilliseconds());
                AddParam(cmd, "@expires_at_ms", request.ExpiresAt?.ToUnixTimeMilliseconds());
                AddParam(cmd, "@resolved_at_ms", request.ResolvedAt?.ToUnixTimeMilliseconds());
                await cmd.ExecuteNonQueryAsync(token).ConfigureAwait(false);

                if (request.State == NeedsYouState.Claimed
                    && request.ClaimedByUserId is { } claimant
                    && request.ClaimedAt is { } claimedAt
                    && request.ClaimExpiresAt is { } claimExpiresAt)
                {
                    await using DbCommand claimUpsert = CreateCommand(unit, """
                        INSERT INTO needs_you_claims
                          (claim_id, request_id, claimed_by_user_id, authority_term, claimed_at_ms, expires_at_ms, released_at_ms)
                        VALUES
                          (@claim_id, @request_id, @claimed_by_user_id, @authority_term, @claimed_at_ms, @expires_at_ms, NULL)
                        ON CONFLICT (request_id) DO UPDATE SET
                          claimed_by_user_id = excluded.claimed_by_user_id,
                          authority_term = excluded.authority_term,
                          claimed_at_ms = excluded.claimed_at_ms,
                          expires_at_ms = excluded.expires_at_ms,
                          released_at_ms = NULL;
                        """);
                    AddParam(claimUpsert, "@claim_id", Guid.CreateVersion7().ToString("D"));
                    AddParam(claimUpsert, "@request_id", request.RequestId.Value);
                    AddParam(claimUpsert, "@claimed_by_user_id", claimant.Value);
                    AddParam(claimUpsert, "@authority_term", request.AuthorityTerm.Value);
                    AddParam(claimUpsert, "@claimed_at_ms", claimedAt.ToUnixTimeMilliseconds());
                    AddParam(claimUpsert, "@expires_at_ms", claimExpiresAt.ToUnixTimeMilliseconds());
                    await claimUpsert.ExecuteNonQueryAsync(token).ConfigureAwait(false);
                }
                else
                {
                    await using DbCommand deleteClaim = CreateCommand(unit, "DELETE FROM needs_you_claims WHERE request_id = @request_id;");
                    AddParam(deleteClaim, "@request_id", request.RequestId.Value);
                    await deleteClaim.ExecuteNonQueryAsync(token).ConfigureAwait(false);
                }

                return 0;
            },
            ct).ConfigureAwait(false);
    }

    public ValueTask<NeedsYouRequestRecord?> GetNeedsYouRequestAsync(RequestId requestId, CancellationToken ct) =>
        ReadAsync(
            (conn, tx, token) => ReadNeedsYouRequestAsync(conn, tx, requestId, token),
            ct);

    public ValueTask<NeedsYouMutationResult> TryClaimNeedsYouAsync(
        RequestId requestId,
        UserId claimantUserId,
        long expectedVersion,
        AuthorityTerm authorityTerm,
        DateTimeOffset now,
        DateTimeOffset expiresAt,
        CancellationToken ct,
        INoeQueue? queue = null) =>
        _writeExecutor.ExecuteAsync(
            async (unit, token) =>
            {
                long nowMs = now.ToUnixTimeMilliseconds();
                long expiresAtMs = expiresAt.ToUnixTimeMilliseconds();
                // Compare, return and enqueue exactly the timestamp stored by SQLite.
                var storedExpiry = DateTimeOffset.FromUnixTimeMilliseconds(expiresAtMs);

                NeedsYouRequestRecord? request = await ReadNeedsYouRequestAsync(unit.Connection, unit.Transaction, requestId, token)
                    .ConfigureAwait(false);
                if (request is null)
                {
                    return new NeedsYouMutationResult(
                        NeedsYouMutationStatus.NotFound,
                        Message: $"NeedsYou request '{requestId.Value}' was not found.");
                }

                if (request.State is NeedsYouState.Answered or NeedsYouState.Dismissed or NeedsYouState.Expired)
                {
                    return new NeedsYouMutationResult(
                        NeedsYouMutationStatus.InvalidState,
                        Kind: request.Kind,
                        WorkspaceId: request.WorkspaceId,
                        ProjectId: request.ProjectId,
                        Message: $"NeedsYou request '{requestId.Value}' cannot be claimed in state '{request.State}'.");
                }

                ClaimRow? existingClaim = await ReadClaimRowAsync(unit.Connection, unit.Transaction, requestId, token)
                    .ConfigureAwait(false);

                if (existingClaim is not null && existingClaim.ReleasedAtMs is null && existingClaim.ExpiresAtMs > nowMs)
                {
                    if (string.Equals(existingClaim.ClaimedByUserId, claimantUserId.Value, StringComparison.Ordinal))
                    {
                        if (expectedVersion > 0 && request.Version != expectedVersion)
                        {
                            return new NeedsYouMutationResult(
                                NeedsYouMutationStatus.VersionConflict,
                                Kind: request.Kind,
                                WorkspaceId: request.WorkspaceId,
                                ProjectId: request.ProjectId,
                                Message: $"Version mismatch for request '{requestId.Value}': expected {expectedVersion}, actual {request.Version}.");
                        }

                        long renewedVersion = request.Version + 1;
                        await using (DbCommand renewClaim = CreateCommand(unit, """
                            UPDATE needs_you_claims
                            SET expires_at_ms = @expires_at_ms, authority_term = @authority_term
                            WHERE request_id = @request_id AND claimed_by_user_id = @claimed_by_user_id AND released_at_ms IS NULL;
                            """))
                        {
                            AddParam(renewClaim, "@expires_at_ms", expiresAtMs);
                            AddParam(renewClaim, "@authority_term", authorityTerm.Value);
                            AddParam(renewClaim, "@request_id", requestId.Value);
                            AddParam(renewClaim, "@claimed_by_user_id", claimantUserId.Value);
                            await renewClaim.ExecuteNonQueryAsync(token).ConfigureAwait(false);
                        }

                        await using (DbCommand renewReq = CreateCommand(unit, """
                            UPDATE needs_you
                            SET version = @next_version, authority_term = @authority_term, updated_at_ms = @updated_at_ms
                            WHERE request_id = @request_id AND version = @current_version;
                            """))
                        {
                            AddParam(renewReq, "@next_version", renewedVersion);
                            AddParam(renewReq, "@authority_term", authorityTerm.Value);
                            AddParam(renewReq, "@updated_at_ms", nowMs);
                            AddParam(renewReq, "@request_id", requestId.Value);
                            AddParam(renewReq, "@current_version", request.Version);
                            int rows = await renewReq.ExecuteNonQueryAsync(token).ConfigureAwait(false);
                            if (rows != 1)
                            {
                                throw new InvalidOperationException($"Failed to advance needs_you row '{requestId.Value}' after renewing claim.");
                            }
                        }

                        var claimedAt = DateTimeOffset.FromUnixTimeMilliseconds(existingClaim.ClaimedAtMs);
                        return await CommitClaimAsync(claimedAt, renewed: true).ConfigureAwait(false);
                    }

                    var winner = new UserId(existingClaim.ClaimedByUserId);
                    return new NeedsYouMutationResult(
                        NeedsYouMutationStatus.AlreadyClaimed,
                        Claim: new NeedsYouClaimResult(
                            requestId,
                            NeedsYouState.Claimed,
                            request.Version,
                            winner,
                            DateTimeOffset.FromUnixTimeMilliseconds(existingClaim.ClaimedAtMs),
                            DateTimeOffset.FromUnixTimeMilliseconds(existingClaim.ExpiresAtMs)),
                        ExistingClaimant: winner,
                        Kind: request.Kind,
                        WorkspaceId: request.WorkspaceId,
                        ProjectId: request.ProjectId,
                        Message: $"{MultiplayerConstants.AlreadyClaimedPrefix}: request '{requestId.Value}' is claimed by '{winner.Value}'.");
                }

                if (expectedVersion > 0 && request.Version != expectedVersion)
                {
                    return new NeedsYouMutationResult(
                        NeedsYouMutationStatus.VersionConflict,
                        Kind: request.Kind,
                        WorkspaceId: request.WorkspaceId,
                        ProjectId: request.ProjectId,
                        Message: $"Version mismatch for request '{requestId.Value}': expected {expectedVersion}, actual {request.Version}.");
                }

                if (existingClaim is not null)
                {
                    await using DbCommand deleteExpired = CreateCommand(unit, """
                        DELETE FROM needs_you_claims
                        WHERE request_id = @request_id AND (released_at_ms IS NOT NULL OR expires_at_ms <= @now_ms);
                        """);
                    AddParam(deleteExpired, "@request_id", requestId.Value);
                    AddParam(deleteExpired, "@now_ms", nowMs);
                    await deleteExpired.ExecuteNonQueryAsync(token).ConfigureAwait(false);
                }

                try
                {
                    await using DbCommand insertClaim = CreateCommand(unit, """
                        INSERT INTO needs_you_claims
                          (claim_id, request_id, claimed_by_user_id, authority_term, claimed_at_ms, expires_at_ms, released_at_ms)
                        VALUES
                          (@claim_id, @request_id, @claimed_by_user_id, @authority_term, @claimed_at_ms, @expires_at_ms, NULL);
                        """);
                    AddParam(insertClaim, "@claim_id", Guid.CreateVersion7().ToString("D"));
                    AddParam(insertClaim, "@request_id", requestId.Value);
                    AddParam(insertClaim, "@claimed_by_user_id", claimantUserId.Value);
                    AddParam(insertClaim, "@authority_term", authorityTerm.Value);
                    AddParam(insertClaim, "@claimed_at_ms", nowMs);
                    AddParam(insertClaim, "@expires_at_ms", expiresAtMs);
                    await insertClaim.ExecuteNonQueryAsync(token).ConfigureAwait(false);
                }
                catch (SqliteException ex) when (ex.SqliteErrorCode == SqliteConstraintErrorCode)
                {
                    ClaimRow? winnerRow = await ReadClaimRowAsync(unit.Connection, unit.Transaction, requestId, token)
                        .ConfigureAwait(false);
                    UserId? winnerId = winnerRow is null ? null : new UserId(winnerRow.ClaimedByUserId);
                    return new NeedsYouMutationResult(
                        NeedsYouMutationStatus.AlreadyClaimed,
                        ExistingClaimant: winnerId,
                        Kind: request.Kind,
                        WorkspaceId: request.WorkspaceId,
                        ProjectId: request.ProjectId,
                        Message: $"{MultiplayerConstants.AlreadyClaimedPrefix}: request '{requestId.Value}' is claimed by '{winnerId?.Value}'.");
                }

                long nextVersion = request.Version + 1;
                await using (DbCommand updateReq = CreateCommand(unit, """
                    UPDATE needs_you
                    SET state = @state,
                        claimed_by_user_id = @claimed_by_user_id,
                        claimed_at_ms = @claimed_at_ms,
                        version = @next_version,
                        authority_term = @authority_term,
                        updated_at_ms = @updated_at_ms
                    WHERE request_id = @request_id AND version = @current_version;
                    """))
                {
                    AddParam(updateReq, "@state", NeedsYouState.Claimed.ToString());
                    AddParam(updateReq, "@claimed_by_user_id", claimantUserId.Value);
                    AddParam(updateReq, "@claimed_at_ms", nowMs);
                    AddParam(updateReq, "@next_version", nextVersion);
                    AddParam(updateReq, "@authority_term", authorityTerm.Value);
                    AddParam(updateReq, "@updated_at_ms", nowMs);
                    AddParam(updateReq, "@request_id", requestId.Value);
                    AddParam(updateReq, "@current_version", request.Version);
                    int updated = await updateReq.ExecuteNonQueryAsync(token).ConfigureAwait(false);
                    if (updated != 1)
                    {
                        throw new InvalidOperationException($"Failed to advance needs_you row '{requestId.Value}' after acquiring claim.");
                    }
                }

                return await CommitClaimAsync(now, renewed: false).ConfigureAwait(false);

                async ValueTask<NeedsYouMutationResult> CommitClaimAsync(DateTimeOffset claimedAt, bool renewed)
                {
                    long version = request.Version + 1;
                    var audit = NeedsYouClaimAudit.Create(request, claimantUserId, authorityTerm, now, storedExpiry, renewed);
                    await AppendAuditAsync(unit, audit, token).ConfigureAwait(false);
                    queue?.Enqueue(unit, NeedsYouClaimDeadline.Queue,
                        new NeedsYouClaimDeadline(requestId, version, storedExpiry).ToEnqueueRequest(claimantUserId, authorityTerm));
                    unit.RegisterPostCommitTopic(new TopicKey($"needs_you:{requestId.Value}"));
                    return new NeedsYouMutationResult(
                        renewed ? NeedsYouMutationStatus.Renewed : NeedsYouMutationStatus.Succeeded,
                        Claim: new NeedsYouClaimResult(requestId, NeedsYouState.Claimed, version, claimantUserId, claimedAt, storedExpiry),
                        ExistingClaimant: renewed ? claimantUserId : null,
                        Kind: request.Kind,
                        WorkspaceId: request.WorkspaceId,
                        ProjectId: request.ProjectId);
                }
            },
            ct);

    public ValueTask<NeedsYouMutationResult> TryReleaseNeedsYouAsync(
        RequestId requestId,
        UserId actorUserId,
        bool isOwnerOverride,
        long expectedVersion,
        AuthorityTerm authorityTerm,
        DateTimeOffset now,
        CancellationToken ct) =>
        _writeExecutor.ExecuteAsync(
            async (unit, token) =>
            {
                NeedsYouRequestRecord? request = await ReadNeedsYouRequestAsync(unit.Connection, unit.Transaction, requestId, token)
                    .ConfigureAwait(false);
                if (request is null)
                {
                    return new NeedsYouMutationResult(
                        NeedsYouMutationStatus.NotFound,
                        Message: $"NeedsYou request '{requestId.Value}' was not found.");
                }

                ClaimRow? claim = await ReadClaimRowAsync(unit.Connection, unit.Transaction, requestId, token)
                    .ConfigureAwait(false);
                if (request.State != NeedsYouState.Claimed || claim is null || claim.ReleasedAtMs is not null || claim.ExpiresAtMs <= now.ToUnixTimeMilliseconds())
                {
                    return new NeedsYouMutationResult(
                        NeedsYouMutationStatus.InvalidState,
                        Kind: request.Kind,
                        WorkspaceId: request.WorkspaceId,
                        ProjectId: request.ProjectId,
                        Message: $"NeedsYou request '{requestId.Value}' is not currently claimed.");
                }

                if (!string.Equals(claim.ClaimedByUserId, actorUserId.Value, StringComparison.Ordinal) && !isOwnerOverride)
                {
                    return new NeedsYouMutationResult(
                        NeedsYouMutationStatus.Forbidden,
                        ExistingClaimant: new UserId(claim.ClaimedByUserId),
                        Kind: request.Kind,
                        WorkspaceId: request.WorkspaceId,
                        ProjectId: request.ProjectId,
                        Message: $"Only claimant '{claim.ClaimedByUserId}' or a workspace owner may release request '{requestId.Value}'.");
                }

                if (expectedVersion > 0 && request.Version != expectedVersion)
                {
                    return new NeedsYouMutationResult(
                        NeedsYouMutationStatus.VersionConflict,
                        Kind: request.Kind,
                        WorkspaceId: request.WorkspaceId,
                        ProjectId: request.ProjectId,
                        Message: $"Version mismatch for request '{requestId.Value}': expected {expectedVersion}, actual {request.Version}.");
                }

                await ReopenAsync(unit, request, authorityTerm, now, token).ConfigureAwait(false);
                var audit = NeedsYouClaimAudit.Create(request, actorUserId, authorityTerm, now, expiresAt: null);
                await AppendAuditAsync(unit, audit, token).ConfigureAwait(false);
                return new NeedsYouMutationResult(
                    NeedsYouMutationStatus.Succeeded,
                    Claim: new NeedsYouClaimResult(requestId, NeedsYouState.Open, request.Version + 1, null, null, null),
                    Kind: request.Kind,
                    WorkspaceId: request.WorkspaceId,
                    ProjectId: request.ProjectId);
            },
            ct);

    public ValueTask<bool> TryReopenExpiredClaimAsync(
        RequestId requestId,
        long expectedVersion,
        DateTimeOffset expectedExpiresAtUtc,
        DateTimeOffset now,
        AuthorityTerm authorityTerm,
        CancellationToken ct) =>
        _writeExecutor.ExecuteAsync(
            async (unit, token) =>
            {
                var request = await ReadNeedsYouRequestAsync(unit.Connection, unit.Transaction, requestId, token)
                    .ConfigureAwait(false);
                if (request is not { State: NeedsYouState.Claimed } || request.Version != expectedVersion
                    || request.ClaimExpiresAt != expectedExpiresAtUtc || now < expectedExpiresAtUtc)
                {
                    return false;
                }

                await ReopenAsync(unit, request, authorityTerm, now, token).ConfigureAwait(false);
                return true;
            },
            ct);

    private static async ValueTask ReopenAsync(IWriteUnit unit, NeedsYouRequestRecord request,
        AuthorityTerm authorityTerm, DateTimeOffset now, CancellationToken token)
    {
        RequestId requestId = request.RequestId;
        await using (DbCommand releaseClaim = CreateCommand(unit, """
            DELETE FROM needs_you_claims WHERE request_id = @request_id;
            """))
        {
            AddParam(releaseClaim, "@request_id", requestId.Value);
            await releaseClaim.ExecuteNonQueryAsync(token).ConfigureAwait(false);
        }

        long nextVersion = request.Version + 1;
        await using (DbCommand updateReq = CreateCommand(unit, """
            UPDATE needs_you
            SET state = @state,
                claimed_by_user_id = NULL,
                claimed_at_ms = NULL,
                version = @next_version,
                authority_term = @authority_term,
                updated_at_ms = @updated_at_ms
            WHERE request_id = @request_id AND version = @current_version;
            """))
        {
            AddParam(updateReq, "@state", NeedsYouState.Open.ToString());
            AddParam(updateReq, "@next_version", nextVersion);
            AddParam(updateReq, "@authority_term", authorityTerm.Value);
            AddParam(updateReq, "@updated_at_ms", now.ToUnixTimeMilliseconds());
            AddParam(updateReq, "@request_id", requestId.Value);
            AddParam(updateReq, "@current_version", request.Version);
            if (await updateReq.ExecuteNonQueryAsync(token).ConfigureAwait(false) != 1)
            {
                throw new InvalidOperationException($"Failed to reopen needs_you row '{requestId.Value}'.");
            }
        }

        unit.RegisterPostCommitTopic(new TopicKey($"needs_you:{requestId.Value}"));
    }

    public ValueTask<NeedsYouMutationResult> TryAnswerNeedsYouAsync(
        RequestId requestId,
        UserId actorUserId,
        bool isOwnerOverride,
        long expectedVersion,
        string answerRef,
        AuthorityTerm authorityTerm,
        DateTimeOffset now,
        CancellationToken ct) =>
        _writeExecutor.ExecuteAsync(
            async (unit, token) =>
            {
                long nowMs = now.ToUnixTimeMilliseconds();
                NeedsYouRequestRecord? request = await ReadNeedsYouRequestAsync(unit.Connection, unit.Transaction, requestId, token)
                    .ConfigureAwait(false);
                if (request is null)
                {
                    return new NeedsYouMutationResult(
                        NeedsYouMutationStatus.NotFound,
                        Message: $"NeedsYou request '{requestId.Value}' was not found.");
                }

                if (request.State is NeedsYouState.Answered or NeedsYouState.Dismissed or NeedsYouState.Expired)
                {
                    return new NeedsYouMutationResult(
                        NeedsYouMutationStatus.InvalidState,
                        Kind: request.Kind,
                        WorkspaceId: request.WorkspaceId,
                        ProjectId: request.ProjectId,
                        Message: $"NeedsYou request '{requestId.Value}' is already in terminal state '{request.State}'.");
                }

                ClaimRow? claim = await ReadClaimRowAsync(unit.Connection, unit.Transaction, requestId, token)
                    .ConfigureAwait(false);
                bool hasActiveClaim = claim is not null && claim.ReleasedAtMs is null && claim.ExpiresAtMs > nowMs;
                if (!hasActiveClaim && !isOwnerOverride)
                {
                    return new NeedsYouMutationResult(
                        NeedsYouMutationStatus.Forbidden,
                        Kind: request.Kind,
                        WorkspaceId: request.WorkspaceId,
                        ProjectId: request.ProjectId,
                        Message: $"NeedsYou request '{requestId.Value}' must be actively claimed before answering.");
                }

                if (hasActiveClaim && !string.Equals(claim!.ClaimedByUserId, actorUserId.Value, StringComparison.Ordinal) && !isOwnerOverride)
                {
                    return new NeedsYouMutationResult(
                        NeedsYouMutationStatus.Forbidden,
                        ExistingClaimant: new UserId(claim.ClaimedByUserId),
                        Kind: request.Kind,
                        WorkspaceId: request.WorkspaceId,
                        ProjectId: request.ProjectId,
                        Message: $"Only active claimant '{claim.ClaimedByUserId}' or a workspace owner may answer request '{requestId.Value}'.");
                }

                if (expectedVersion > 0 && request.Version != expectedVersion)
                {
                    return new NeedsYouMutationResult(
                        NeedsYouMutationStatus.VersionConflict,
                        Kind: request.Kind,
                        WorkspaceId: request.WorkspaceId,
                        ProjectId: request.ProjectId,
                        Message: $"Version mismatch for request '{requestId.Value}': expected {expectedVersion}, actual {request.Version}.");
                }

                await using (DbCommand releaseClaim = CreateCommand(unit, """
                    UPDATE needs_you_claims SET released_at_ms = @now_ms WHERE request_id = @request_id;
                    """))
                {
                    AddParam(releaseClaim, "@now_ms", nowMs);
                    AddParam(releaseClaim, "@request_id", requestId.Value);
                    await releaseClaim.ExecuteNonQueryAsync(token).ConfigureAwait(false);
                }

                long nextVersion = request.Version + 1;
                await using (DbCommand updateReq = CreateCommand(unit, """
                    UPDATE needs_you
                    SET state = @state,
                        answered_by_user_id = @answered_by_user_id,
                        answer_ref = @answer_ref,
                        version = @next_version,
                        authority_term = @authority_term,
                        updated_at_ms = @now_ms,
                        resolved_at_ms = @now_ms
                    WHERE request_id = @request_id AND version = @current_version;
                    """))
                {
                    AddParam(updateReq, "@state", NeedsYouState.Answered.ToString());
                    AddParam(updateReq, "@answered_by_user_id", actorUserId.Value);
                    AddParam(updateReq, "@answer_ref", answerRef);
                    AddParam(updateReq, "@next_version", nextVersion);
                    AddParam(updateReq, "@authority_term", authorityTerm.Value);
                    AddParam(updateReq, "@now_ms", nowMs);
                    AddParam(updateReq, "@request_id", requestId.Value);
                    AddParam(updateReq, "@current_version", request.Version);
                    await updateReq.ExecuteNonQueryAsync(token).ConfigureAwait(false);
                }

                unit.RegisterPostCommitTopic(new TopicKey($"needs_you:{requestId.Value}"));
                return new NeedsYouMutationResult(
                    NeedsYouMutationStatus.Succeeded,
                    Claim: new NeedsYouClaimResult(requestId, NeedsYouState.Answered, nextVersion, request.ClaimedByUserId, request.ClaimedAt, null),
                    Kind: request.Kind,
                    WorkspaceId: request.WorkspaceId,
                    ProjectId: request.ProjectId);
            },
            ct);

    private sealed record ClaimRow(string ClaimedByUserId, long AuthorityTerm, long ClaimedAtMs, long ExpiresAtMs, long? ReleasedAtMs);

    private static async ValueTask<ClaimRow?> ReadClaimRowAsync(
        DbConnection conn,
        DbTransaction? tx,
        RequestId requestId,
        CancellationToken ct)
    {
        await using DbCommand cmd = CreateCommand(conn, tx, """
            SELECT claimed_by_user_id, authority_term, claimed_at_ms, expires_at_ms, released_at_ms
            FROM needs_you_claims
            WHERE request_id = @request_id;
            """);
        AddParam(cmd, "@request_id", requestId.Value);
        await using DbDataReader reader = await cmd.ExecuteReaderAsync(ct).ConfigureAwait(false);
        if (!await reader.ReadAsync(ct).ConfigureAwait(false))
        {
            return null;
        }

        return new ClaimRow(
            reader.GetString(0),
            reader.GetInt64(1),
            reader.GetInt64(2),
            reader.GetInt64(3),
            reader.IsDBNull(4) ? null : reader.GetInt64(4));
    }

    private static async ValueTask<NeedsYouRequestRecord?> ReadNeedsYouRequestAsync(
        DbConnection conn,
        DbTransaction? tx,
        RequestId requestId,
        CancellationToken ct)
    {
        await using DbCommand cmd = CreateCommand(conn, tx, """
            SELECT r.request_id, r.workspace_id, r.project_id, r.thread_id, r.kind, r.state, r.title,
                   r.summary, r.options_json, r.urgent, r.version, r.claimed_by_user_id, r.claimed_at_ms,
                   r.answered_by_user_id, r.answer_ref, r.authority_term, r.created_at_ms, r.updated_at_ms,
                   r.expires_at_ms, r.resolved_at_ms, c.expires_at_ms
            FROM needs_you r
            LEFT JOIN needs_you_claims c ON c.request_id = r.request_id AND c.released_at_ms IS NULL
            WHERE r.request_id = @request_id;
            """);
        AddParam(cmd, "@request_id", requestId.Value);
        await using DbDataReader reader = await cmd.ExecuteReaderAsync(ct).ConfigureAwait(false);
        if (!await reader.ReadAsync(ct).ConfigureAwait(false))
        {
            return null;
        }

        return new NeedsYouRequestRecord(
            RequestId: new RequestId(reader.GetString(0)),
            WorkspaceId: new WorkspaceId(reader.GetString(1)),
            ProjectId: new ProjectId(reader.GetString(2)),
            ThreadId: reader.IsDBNull(3) ? null : new ThreadId(reader.GetString(3)),
            Kind: Enum.Parse<NeedsYouKind>(reader.GetString(4), ignoreCase: true),
            State: Enum.Parse<NeedsYouState>(reader.GetString(5), ignoreCase: true),
            Title: reader.GetString(6),
            Summary: reader.IsDBNull(7) ? null : reader.GetString(7),
            OptionsJson: reader.IsDBNull(8) ? null : reader.GetString(8),
            Urgent: reader.GetInt64(9) != 0,
            Version: reader.GetInt64(10),
            ClaimedByUserId: reader.IsDBNull(11) ? null : new UserId(reader.GetString(11)),
            ClaimedAt: reader.IsDBNull(12) ? null : DateTimeOffset.FromUnixTimeMilliseconds(reader.GetInt64(12)),
            AnsweredByUserId: reader.IsDBNull(13) ? null : new UserId(reader.GetString(13)),
            AnswerRef: reader.IsDBNull(14) ? null : reader.GetString(14),
            AuthorityTerm: new AuthorityTerm(reader.GetInt64(15)),
            CreatedAt: DateTimeOffset.FromUnixTimeMilliseconds(reader.GetInt64(16)),
            UpdatedAt: DateTimeOffset.FromUnixTimeMilliseconds(reader.GetInt64(17)),
            ExpiresAt: reader.IsDBNull(18) ? null : DateTimeOffset.FromUnixTimeMilliseconds(reader.GetInt64(18)),
            ResolvedAt: reader.IsDBNull(19) ? null : DateTimeOffset.FromUnixTimeMilliseconds(reader.GetInt64(19)),
            ClaimExpiresAt: reader.IsDBNull(20) ? null : DateTimeOffset.FromUnixTimeMilliseconds(reader.GetInt64(20)));
    }
}
