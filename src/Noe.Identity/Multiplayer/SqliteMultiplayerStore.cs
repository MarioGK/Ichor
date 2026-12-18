using System.Data.Common;
using Microsoft.Data.Sqlite;
using Noe.Abstractions.Queues;
using Noe.Contracts.Policy;
using Noe.Data.Writers;
using Noe.Primitives;

namespace Noe.Identity.Multiplayer;

/// <summary>
/// SQLite implementation of <see cref="IMultiplayerStore"/> backed by <see cref="ISqliteWriteExecutor"/> (D04).
/// Enforces atomic first-responder <c>Needs you</c> claims via <c>UNIQUE(request_id)</c> on
/// <c>needs_you_claims</c> inside the serialized <c>BEGIN IMMEDIATE</c> write transaction.
/// </summary>
public sealed class SqliteMultiplayerStore : IMultiplayerStore
{
    private const int SqliteConstraintErrorCode = 19;

    private readonly ISqliteWriteExecutor _writeExecutor;
    private readonly string? _readConnectionString;

    public SqliteMultiplayerStore(ISqliteWriteExecutor writeExecutor, string? databasePath = null)
    {
        _writeExecutor = writeExecutor ?? throw new ArgumentNullException(nameof(writeExecutor));

        string? resolvedPath = databasePath ?? (writeExecutor as SqliteWriterActor)?.DatabasePath;
        if (!string.IsNullOrWhiteSpace(resolvedPath))
        {
            _readConnectionString = new SqliteConnectionStringBuilder
            {
                DataSource = Path.GetFullPath(resolvedPath),
                Mode = SqliteOpenMode.ReadOnly,
                Pooling = true,
                DefaultTimeout = 5
            }.ToString();
        }
    }

    public ValueTask InitializeAsync(CancellationToken ct = default) =>
        MultiplayerSchemaInitializer.InitializeAsync(_writeExecutor, ct);

    public async ValueTask UpsertProviderGrantAsync(ProviderGrantRecord grant, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(grant);
        await _writeExecutor.ExecuteAsync(
            async (unit, token) =>
            {
                await using DbCommand cmd = CreateCommand(unit, """
                    INSERT INTO provider_grants
                      (grant_id, provider_account_id, owner_user_id, grantee, scope, project_id, created_at_ms, expires_at_ms, revoked_at_ms)
                    VALUES
                      (@grant_id, @provider_account_id, @owner_user_id, @grantee, @scope, @project_id, @created_at_ms, @expires_at_ms, @revoked_at_ms)
                    ON CONFLICT (grant_id) DO UPDATE SET
                      provider_account_id = excluded.provider_account_id,
                      owner_user_id = excluded.owner_user_id,
                      grantee = excluded.grantee,
                      scope = excluded.scope,
                      project_id = excluded.project_id,
                      expires_at_ms = excluded.expires_at_ms,
                      revoked_at_ms = excluded.revoked_at_ms;
                    """);
                AddParam(cmd, "@grant_id", grant.GrantId.Value);
                AddParam(cmd, "@provider_account_id", grant.ProviderAccountId.Value);
                AddParam(cmd, "@owner_user_id", grant.OwnerUserId.Value);
                AddParam(cmd, "@grantee", grant.Grantee);
                AddParam(cmd, "@scope", grant.Scope);
                AddParam(cmd, "@project_id", grant.ProjectId?.Value);
                AddParam(cmd, "@created_at_ms", grant.CreatedAt.ToUnixTimeMilliseconds());
                AddParam(cmd, "@expires_at_ms", grant.ExpiresAt?.ToUnixTimeMilliseconds());
                AddParam(cmd, "@revoked_at_ms", grant.RevokedAt?.ToUnixTimeMilliseconds());
                await cmd.ExecuteNonQueryAsync(token).ConfigureAwait(false);
                return 0;
            },
            ct).ConfigureAwait(false);
    }

    public ValueTask<ProviderGrantRecord?> GetProviderGrantAsync(GrantId grantId, CancellationToken ct) =>
        ReadAsync(
            async (conn, tx, token) =>
            {
                await using DbCommand cmd = CreateCommand(conn, tx, """
                    SELECT grant_id, provider_account_id, owner_user_id, grantee, scope, project_id, created_at_ms, expires_at_ms, revoked_at_ms
                    FROM provider_grants
                    WHERE grant_id = @grant_id;
                    """);
                AddParam(cmd, "@grant_id", grantId.Value);
                await using DbDataReader reader = await cmd.ExecuteReaderAsync(token).ConfigureAwait(false);
                return await reader.ReadAsync(token).ConfigureAwait(false) ? ReadProviderGrant(reader) : null;
            },
            ct);

    public ValueTask<ProviderGrantRecord?> RevokeProviderGrantAsync(GrantId grantId, DateTimeOffset revokedAt, CancellationToken ct) =>
        _writeExecutor.ExecuteAsync(
            async (unit, token) =>
            {
                await using DbCommand update = CreateCommand(unit, """
                    UPDATE provider_grants
                    SET revoked_at_ms = COALESCE(revoked_at_ms, @revoked_at_ms)
                    WHERE grant_id = @grant_id;
                    """);
                AddParam(update, "@grant_id", grantId.Value);
                AddParam(update, "@revoked_at_ms", revokedAt.ToUnixTimeMilliseconds());
                int affected = await update.ExecuteNonQueryAsync(token).ConfigureAwait(false);
                if (affected == 0)
                {
                    return (ProviderGrantRecord?)null;
                }

                await using DbCommand select = CreateCommand(unit, """
                    SELECT grant_id, provider_account_id, owner_user_id, grantee, scope, project_id, created_at_ms, expires_at_ms, revoked_at_ms
                    FROM provider_grants
                    WHERE grant_id = @grant_id;
                    """);
                AddParam(select, "@grant_id", grantId.Value);
                await using DbDataReader reader = await select.ExecuteReaderAsync(token).ConfigureAwait(false);
                return await reader.ReadAsync(token).ConfigureAwait(false) ? ReadProviderGrant(reader) : null;
            },
            ct);

    public ValueTask<IReadOnlyList<ProviderGrantRecord>> ListProviderGrantsAsync(UserId ownerUserId, CancellationToken ct) =>
        ReadAsync<IReadOnlyList<ProviderGrantRecord>>(
            async (conn, tx, token) =>
            {
                await using DbCommand cmd = CreateCommand(conn, tx, """
                    SELECT grant_id, provider_account_id, owner_user_id, grantee, scope, project_id, created_at_ms, expires_at_ms, revoked_at_ms
                    FROM provider_grants
                    WHERE owner_user_id = @owner_user_id
                    ORDER BY created_at_ms ASC;
                    """);
                AddParam(cmd, "@owner_user_id", ownerUserId.Value);
                await using DbDataReader reader = await cmd.ExecuteReaderAsync(token).ConfigureAwait(false);
                List<ProviderGrantRecord> list = [];
                while (await reader.ReadAsync(token).ConfigureAwait(false))
                {
                    list.Add(ReadProviderGrant(reader));
                }

                return list;
            },
            ct);

    public async ValueTask InsertAsideMessageAsync(AsideMessageRecord message, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(message);
        await _writeExecutor.ExecuteAsync(
            async (unit, token) =>
            {
                await using DbCommand cmd = CreateCommand(unit, """
                    INSERT INTO aside_messages
                      (event_id, thread_id, workspace_id, author_user_id, text, created_at_ms,
                       is_aside, wakes_bot, exclude_from_model_context, exclude_from_shared_snapshots,
                       promoted_event_id, promoted_by_user_id, promoted_at_ms)
                    VALUES
                      (@event_id, @thread_id, @workspace_id, @author_user_id, @text, @created_at_ms,
                       @is_aside, @wakes_bot, @exclude_from_model_context, @exclude_from_shared_snapshots,
                       @promoted_event_id, @promoted_by_user_id, @promoted_at_ms);
                    """);
                AddParam(cmd, "@event_id", message.EventId.Value);
                AddParam(cmd, "@thread_id", message.ThreadId.Value);
                AddParam(cmd, "@workspace_id", message.WorkspaceId.Value);
                AddParam(cmd, "@author_user_id", message.AuthorUserId.Value);
                AddParam(cmd, "@text", message.Text);
                AddParam(cmd, "@created_at_ms", message.CreatedAt.ToUnixTimeMilliseconds());
                AddParam(cmd, "@is_aside", message.IsAside ? 1 : 0);
                AddParam(cmd, "@wakes_bot", message.WakesBot ? 1 : 0);
                AddParam(cmd, "@exclude_from_model_context", message.ExcludeFromModelContext ? 1 : 0);
                AddParam(cmd, "@exclude_from_shared_snapshots", message.ExcludeFromSharedSnapshots ? 1 : 0);
                AddParam(cmd, "@promoted_event_id", message.PromotedEventId?.Value);
                AddParam(cmd, "@promoted_by_user_id", message.PromotedByUserId?.Value);
                AddParam(cmd, "@promoted_at_ms", message.PromotedAt?.ToUnixTimeMilliseconds());
                await cmd.ExecuteNonQueryAsync(token).ConfigureAwait(false);
                unit.RegisterPostCommitTopic(new TopicKey($"thread:{message.ThreadId.Value}"));
                return 0;
            },
            ct).ConfigureAwait(false);
    }

    public ValueTask<AsideMessageRecord?> GetAsideMessageAsync(EventId eventId, CancellationToken ct) =>
        ReadAsync(
            async (conn, tx, token) =>
            {
                await using DbCommand cmd = CreateCommand(conn, tx, """
                    SELECT event_id, thread_id, workspace_id, author_user_id, text, created_at_ms,
                           is_aside, wakes_bot, exclude_from_model_context, exclude_from_shared_snapshots,
                           promoted_event_id, promoted_by_user_id, promoted_at_ms
                    FROM aside_messages
                    WHERE event_id = @event_id;
                    """);
                AddParam(cmd, "@event_id", eventId.Value);
                await using DbDataReader reader = await cmd.ExecuteReaderAsync(token).ConfigureAwait(false);
                return await reader.ReadAsync(token).ConfigureAwait(false) ? ReadAsideMessage(reader) : null;
            },
            ct);

    public ValueTask<IReadOnlyList<AsideMessageRecord>> ListAsideMessagesAsync(ThreadId threadId, CancellationToken ct) =>
        ReadAsync<IReadOnlyList<AsideMessageRecord>>(
            async (conn, tx, token) =>
            {
                await using DbCommand cmd = CreateCommand(conn, tx, """
                    SELECT event_id, thread_id, workspace_id, author_user_id, text, created_at_ms,
                           is_aside, wakes_bot, exclude_from_model_context, exclude_from_shared_snapshots,
                           promoted_event_id, promoted_by_user_id, promoted_at_ms
                    FROM aside_messages
                    WHERE thread_id = @thread_id
                    ORDER BY seq ASC;
                    """);
                AddParam(cmd, "@thread_id", threadId.Value);
                await using DbDataReader reader = await cmd.ExecuteReaderAsync(token).ConfigureAwait(false);
                List<AsideMessageRecord> list = [];
                while (await reader.ReadAsync(token).ConfigureAwait(false))
                {
                    list.Add(ReadAsideMessage(reader));
                }

                return list;
            },
            ct);

    public ValueTask<PromotedMessageRecord?> PromoteAsideMessageAsync(
        ThreadId threadId,
        EventId asideEventId,
        EventId promotedEventId,
        UserId promotedByUserId,
        DateTimeOffset promotedAt,
        CancellationToken ct) =>
        _writeExecutor.ExecuteAsync(
            async (unit, token) =>
            {
                await using DbCommand selectAside = CreateCommand(unit, """
                    SELECT event_id, thread_id, workspace_id, author_user_id, text, created_at_ms,
                           is_aside, wakes_bot, exclude_from_model_context, exclude_from_shared_snapshots,
                           promoted_event_id, promoted_by_user_id, promoted_at_ms
                    FROM aside_messages
                    WHERE event_id = @event_id AND thread_id = @thread_id;
                    """);
                AddParam(selectAside, "@event_id", asideEventId.Value);
                AddParam(selectAside, "@thread_id", threadId.Value);
                AsideMessageRecord? aside;
                await using (DbDataReader reader = await selectAside.ExecuteReaderAsync(token).ConfigureAwait(false))
                {
                    aside = await reader.ReadAsync(token).ConfigureAwait(false) ? ReadAsideMessage(reader) : null;
                }

                if (aside is null)
                {
                    return (PromotedMessageRecord?)null;
                }

                if (aside.PromotedEventId is { } existingId)
                {
                    await using DbCommand selectExisting = CreateCommand(unit, """
                        SELECT event_id, thread_id, source_aside_event_id, promoted_by_user_id, text, created_at_ms
                        FROM promoted_messages
                        WHERE event_id = @event_id;
                        """);
                    AddParam(selectExisting, "@event_id", existingId.Value);
                    await using DbDataReader reader = await selectExisting.ExecuteReaderAsync(token).ConfigureAwait(false);
                    if (await reader.ReadAsync(token).ConfigureAwait(false))
                    {
                        return ReadPromotedMessage(reader);
                    }
                }

                await using DbCommand insert = CreateCommand(unit, """
                    INSERT INTO promoted_messages
                      (event_id, thread_id, source_aside_event_id, promoted_by_user_id, text, created_at_ms)
                    VALUES
                      (@event_id, @thread_id, @source_aside_event_id, @promoted_by_user_id, @text, @created_at_ms);
                    """);
                AddParam(insert, "@event_id", promotedEventId.Value);
                AddParam(insert, "@thread_id", threadId.Value);
                AddParam(insert, "@source_aside_event_id", asideEventId.Value);
                AddParam(insert, "@promoted_by_user_id", promotedByUserId.Value);
                AddParam(insert, "@text", aside.Text);
                AddParam(insert, "@created_at_ms", promotedAt.ToUnixTimeMilliseconds());
                await insert.ExecuteNonQueryAsync(token).ConfigureAwait(false);

                await using DbCommand update = CreateCommand(unit, """
                    UPDATE aside_messages
                    SET promoted_event_id = @promoted_event_id,
                        promoted_by_user_id = @promoted_by_user_id,
                        promoted_at_ms = @promoted_at_ms
                    WHERE event_id = @event_id;
                    """);
                AddParam(update, "@promoted_event_id", promotedEventId.Value);
                AddParam(update, "@promoted_by_user_id", promotedByUserId.Value);
                AddParam(update, "@promoted_at_ms", promotedAt.ToUnixTimeMilliseconds());
                AddParam(update, "@event_id", asideEventId.Value);
                await update.ExecuteNonQueryAsync(token).ConfigureAwait(false);

                unit.RegisterPostCommitTopic(new TopicKey($"thread:{threadId.Value}"));
                return new PromotedMessageRecord(promotedEventId, threadId, asideEventId, promotedByUserId, aside.Text, promotedAt);
            },
            ct);

    public ValueTask<IReadOnlyList<PromotedMessageRecord>> ListPromotedMessagesAsync(ThreadId threadId, CancellationToken ct) =>
        ReadAsync<IReadOnlyList<PromotedMessageRecord>>(
            async (conn, tx, token) =>
            {
                await using DbCommand cmd = CreateCommand(conn, tx, """
                    SELECT event_id, thread_id, source_aside_event_id, promoted_by_user_id, text, created_at_ms
                    FROM promoted_messages
                    WHERE thread_id = @thread_id
                    ORDER BY seq ASC;
                    """);
                AddParam(cmd, "@thread_id", threadId.Value);
                await using DbDataReader reader = await cmd.ExecuteReaderAsync(token).ConfigureAwait(false);
                List<PromotedMessageRecord> list = [];
                while (await reader.ReadAsync(token).ConfigureAwait(false))
                {
                    list.Add(ReadPromotedMessage(reader));
                }

                return list;
            },
            ct);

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

    public ValueTask<UserNoteRecord?> GetUserNoteAsync(UserId ownerUserId, ProjectId projectId, CancellationToken ct) =>
        ReadAsync(
            async (conn, tx, token) =>
            {
                await using DbCommand cmd = CreateCommand(conn, tx, """
                    SELECT user_id, project_id, content, content_digest, version, updated_at_ms
                    FROM user_notes
                    WHERE user_id = @user_id AND project_id = @project_id;
                    """);
                AddParam(cmd, "@user_id", ownerUserId.Value);
                AddParam(cmd, "@project_id", projectId.Value);
                await using DbDataReader reader = await cmd.ExecuteReaderAsync(token).ConfigureAwait(false);
                return await reader.ReadAsync(token).ConfigureAwait(false)
                    ? new UserNoteRecord(
                        new UserId(reader.GetString(0)),
                        new ProjectId(reader.GetString(1)),
                        reader.GetString(2),
                        new Sha256Digest(reader.GetString(3)),
                        reader.GetInt64(4),
                        DateTimeOffset.FromUnixTimeMilliseconds(reader.GetInt64(5)))
                    : null;
            },
            ct);

    public ValueTask<UserNoteSaveResult> SaveUserNoteAsync(
        UserId ownerUserId,
        ProjectId projectId,
        string content,
        Sha256Digest contentDigest,
        long? expectedVersion,
        DateTimeOffset now,
        CancellationToken ct) =>
        _writeExecutor.ExecuteAsync(
            async (unit, token) =>
            {
                await using DbCommand select = CreateCommand(unit, """
                    SELECT content, content_digest, version, updated_at_ms
                    FROM user_notes
                    WHERE user_id = @user_id AND project_id = @project_id;
                    """);
                AddParam(select, "@user_id", ownerUserId.Value);
                AddParam(select, "@project_id", projectId.Value);

                UserNoteRecord? existing = null;
                await using (DbDataReader reader = await select.ExecuteReaderAsync(token).ConfigureAwait(false))
                {
                    if (await reader.ReadAsync(token).ConfigureAwait(false))
                    {
                        existing = new UserNoteRecord(
                            ownerUserId,
                            projectId,
                            reader.GetString(0),
                            new Sha256Digest(reader.GetString(1)),
                            reader.GetInt64(2),
                            DateTimeOffset.FromUnixTimeMilliseconds(reader.GetInt64(3)));
                    }
                }

                long currentVersion = existing?.Version ?? 0;
                if (expectedVersion.HasValue && expectedVersion.Value != currentVersion)
                {
                    return new UserNoteSaveResult(
                        false,
                        existing,
                        $"Private note version conflict: expected {expectedVersion.Value}, actual {currentVersion}.");
                }

                long nextVersion = currentVersion + 1;
                await using DbCommand upsert = CreateCommand(unit, """
                    INSERT INTO user_notes (user_id, project_id, content, content_digest, version, updated_at_ms)
                    VALUES (@user_id, @project_id, @content, @content_digest, @version, @updated_at_ms)
                    ON CONFLICT (user_id, project_id) DO UPDATE SET
                      content = excluded.content,
                      content_digest = excluded.content_digest,
                      version = excluded.version,
                      updated_at_ms = excluded.updated_at_ms;
                    """);
                AddParam(upsert, "@user_id", ownerUserId.Value);
                AddParam(upsert, "@project_id", projectId.Value);
                AddParam(upsert, "@content", content);
                AddParam(upsert, "@content_digest", contentDigest.Value);
                AddParam(upsert, "@version", nextVersion);
                AddParam(upsert, "@updated_at_ms", now.ToUnixTimeMilliseconds());
                await upsert.ExecuteNonQueryAsync(token).ConfigureAwait(false);

                return new UserNoteSaveResult(true, new UserNoteRecord(ownerUserId, projectId, content, contentDigest, nextVersion, now));
            },
            ct);

    public async ValueTask InsertLearningProposalAsync(LearningProposalRecord record, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(record);
        DriveLearningProposal p = record.Proposal;
        await _writeExecutor.ExecuteAsync(
            async (unit, token) =>
            {
                await using DbCommand cmd = CreateCommand(unit, """
                    INSERT INTO drive_learning_proposals
                      (proposal_id, project_id, path, base_version, patch, proposed_by_user_id, source_thread_id, state, decided_by, decided_at_ms, created_at_ms, workspace_id)
                    VALUES
                      (@proposal_id, @project_id, @path, @base_version, @patch, @proposed_by_user_id, @source_thread_id, @state, @decided_by, @decided_at_ms, @created_at_ms, @workspace_id);
                    """);
                AddParam(cmd, "@proposal_id", p.ProposalId);
                AddParam(cmd, "@project_id", p.ProjectId.Value);
                AddParam(cmd, "@path", p.Path);
                AddParam(cmd, "@base_version", p.BaseVersion);
                AddParam(cmd, "@patch", p.Patch);
                AddParam(cmd, "@proposed_by_user_id", p.ProposedByUserId.Value);
                AddParam(cmd, "@source_thread_id", p.SourceThreadId?.Value);
                AddParam(cmd, "@state", p.State.ToString().ToLowerInvariant());
                AddParam(cmd, "@decided_by", p.DecidedBy?.Value);
                AddParam(cmd, "@decided_at_ms", p.DecidedAt?.ToUnixTimeMilliseconds());
                AddParam(cmd, "@created_at_ms", record.CreatedAt.ToUnixTimeMilliseconds());
                // default(WorkspaceId).Value is "", the legacy/unbound marker (R-RET15A H1).
                AddParam(cmd, "@workspace_id", record.WorkspaceId.Value);
                await cmd.ExecuteNonQueryAsync(token).ConfigureAwait(false);
                return 0;
            },
            ct).ConfigureAwait(false);
    }

    public ValueTask<LearningProposalRecord?> GetLearningProposalAsync(string proposalId, CancellationToken ct) =>
        ReadAsync(
            async (conn, tx, token) =>
            {
                await using DbCommand cmd = CreateCommand(conn, tx, """
                    SELECT proposal_id, project_id, path, base_version, patch, proposed_by_user_id, source_thread_id, state, decided_by, decided_at_ms, created_at_ms, workspace_id
                    FROM drive_learning_proposals
                    WHERE proposal_id = @proposal_id;
                    """);
                AddParam(cmd, "@proposal_id", proposalId);
                await using DbDataReader reader = await cmd.ExecuteReaderAsync(token).ConfigureAwait(false);
                return await reader.ReadAsync(token).ConfigureAwait(false) ? ReadLearningProposal(reader) : null;
            },
            ct);

    public ValueTask<IReadOnlyList<LearningProposalRecord>> ListLearningProposalsAsync(ProjectId projectId, CancellationToken ct) =>
        ReadAsync<IReadOnlyList<LearningProposalRecord>>(
            async (conn, tx, token) =>
            {
                await using DbCommand cmd = CreateCommand(conn, tx, """
                    SELECT proposal_id, project_id, path, base_version, patch, proposed_by_user_id, source_thread_id, state, decided_by, decided_at_ms, created_at_ms, workspace_id
                    FROM drive_learning_proposals
                    WHERE project_id = @project_id
                    ORDER BY created_at_ms ASC;
                    """);
                AddParam(cmd, "@project_id", projectId.Value);
                await using DbDataReader reader = await cmd.ExecuteReaderAsync(token).ConfigureAwait(false);
                List<LearningProposalRecord> list = [];
                while (await reader.ReadAsync(token).ConfigureAwait(false))
                {
                    list.Add(ReadLearningProposal(reader));
                }

                return list;
            },
            ct);

    public ValueTask<LearningProposalDecisionResult> TryDecideLearningProposalAsync(
        string proposalId,
        UserId decidedByUserId,
        bool approve,
        DateTimeOffset decidedAt,
        CancellationToken ct) =>
        _writeExecutor.ExecuteAsync(
            async (unit, token) =>
            {
                await using DbCommand select = CreateCommand(unit, """
                    SELECT proposal_id, project_id, path, base_version, patch, proposed_by_user_id, source_thread_id, state, decided_by, decided_at_ms, created_at_ms, workspace_id
                    FROM drive_learning_proposals
                    WHERE proposal_id = @proposal_id;
                    """);
                AddParam(select, "@proposal_id", proposalId);
                LearningProposalRecord? existing;
                await using (DbDataReader reader = await select.ExecuteReaderAsync(token).ConfigureAwait(false))
                {
                    existing = await reader.ReadAsync(token).ConfigureAwait(false) ? ReadLearningProposal(reader) : null;
                }

                if (existing is null)
                {
                    return new LearningProposalDecisionResult(
                        NeedsYouMutationStatus.NotFound,
                        Message: $"Drive learning proposal '{proposalId}' was not found.");
                }

                if (existing.Proposal.State != LearningProposalState.Open)
                {
                    return new LearningProposalDecisionResult(
                        NeedsYouMutationStatus.InvalidState,
                        existing.Proposal,
                        $"Drive learning proposal '{proposalId}' is already in state '{existing.Proposal.State}'.");
                }

                LearningProposalState newState = approve ? LearningProposalState.Approved : LearningProposalState.Rejected;
                await using DbCommand update = CreateCommand(unit, """
                    UPDATE drive_learning_proposals
                    SET state = @state, decided_by = @decided_by, decided_at_ms = @decided_at_ms
                    WHERE proposal_id = @proposal_id AND state = 'open';
                    """);
                AddParam(update, "@state", newState.ToString().ToLowerInvariant());
                AddParam(update, "@decided_by", decidedByUserId.Value);
                AddParam(update, "@decided_at_ms", decidedAt.ToUnixTimeMilliseconds());
                AddParam(update, "@proposal_id", proposalId);
                int affected = await update.ExecuteNonQueryAsync(token).ConfigureAwait(false);
                if (affected != 1)
                {
                    return new LearningProposalDecisionResult(
                        NeedsYouMutationStatus.InvalidState,
                        existing.Proposal,
                        $"Drive learning proposal '{proposalId}' was concurrently decided.");
                }

                DriveLearningProposal decided = existing.Proposal with
                {
                    State = newState,
                    DecidedBy = decidedByUserId,
                    DecidedAt = decidedAt
                };
                return new LearningProposalDecisionResult(NeedsYouMutationStatus.Succeeded, decided);
            },
            ct);

    public async ValueTask SetWorkspaceMemberCountAsync(WorkspaceId workspaceId, int memberCount, CancellationToken ct)
    {
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(memberCount);
        await _writeExecutor.ExecuteAsync(
            async (unit, token) =>
            {
                await using DbCommand cmd = CreateCommand(unit, """
                    INSERT INTO workspace_member_counts (workspace_id, member_count)
                    VALUES (@workspace_id, @member_count)
                    ON CONFLICT (workspace_id) DO UPDATE SET member_count = excluded.member_count;
                    """);
                AddParam(cmd, "@workspace_id", workspaceId.Value);
                AddParam(cmd, "@member_count", memberCount);
                await cmd.ExecuteNonQueryAsync(token).ConfigureAwait(false);
                return 0;
            },
            ct).ConfigureAwait(false);
    }

    public ValueTask<int?> GetWorkspaceMemberCountAsync(WorkspaceId workspaceId, CancellationToken ct) =>
        ReadAsync(
            async (conn, tx, token) =>
            {
                await using DbCommand cmd = CreateCommand(conn, tx, """
                    SELECT member_count FROM workspace_member_counts WHERE workspace_id = @workspace_id;
                    """);
                AddParam(cmd, "@workspace_id", workspaceId.Value);
                object? value = await cmd.ExecuteScalarAsync(token).ConfigureAwait(false);
                return value is null or DBNull ? (int?)null : Convert.ToInt32(value, System.Globalization.CultureInfo.InvariantCulture);
            },
            ct);

    public ValueTask<AuditRecord> AppendAuditAsync(AuditRecord record, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(record);
        return _writeExecutor.ExecuteAsync((unit, token) => AppendAuditAsync(unit, record, token), ct);
    }

    private static async ValueTask<AuditRecord> AppendAuditAsync(IWriteUnit unit, AuditRecord record, CancellationToken token)
    {
        AuditLogEntry e = record.Entry;
        await using (DbCommand insert = CreateCommand(unit, """
            INSERT INTO audit_log
              (audit_id, workspace_id, actor_user_id, run_as_user_id, run_as_policy, grant_id,
               authority_term, action, target_kind, target_id, details_digest, created_at_ms)
            VALUES
              (@audit_id, @workspace_id, @actor_user_id, @run_as_user_id, @run_as_policy, @grant_id,
               @authority_term, @action, @target_kind, @target_id, @details_digest, @created_at_ms);
            """))
        {
            AddParam(insert, "@audit_id", e.AuditId);
            AddParam(insert, "@workspace_id", e.WorkspaceId.Value);
            AddParam(insert, "@actor_user_id", e.Attribution.ActorUserId?.Value);
            AddParam(insert, "@run_as_user_id", e.Attribution.RunAsUserId?.Value);
            AddParam(insert, "@run_as_policy", AuditJsonlFormatter.ToPolicyDbValue(e.Attribution.RunAsPolicy));
            AddParam(insert, "@grant_id", e.Attribution.GrantId?.Value);
            AddParam(insert, "@authority_term", e.Attribution.AuthorityTerm.Value);
            AddParam(insert, "@action", e.Action);
            AddParam(insert, "@target_kind", e.Target.Kind);
            AddParam(insert, "@target_id", e.Target.Id);
            AddParam(insert, "@details_digest", e.DetailsDigest.Value);
            AddParam(insert, "@created_at_ms", e.At.ToUnixTimeMilliseconds());
            await insert.ExecuteNonQueryAsync(token).ConfigureAwait(false);
        }

        await using (DbCommand meta = CreateCommand(unit, """
            INSERT INTO audit_log_meta (audit_id, project_id, summary)
            VALUES (@audit_id, @project_id, @summary);
            """))
        {
            AddParam(meta, "@audit_id", e.AuditId);
            AddParam(meta, "@project_id", record.ProjectId?.Value ?? e.Target.ProjectId?.Value);
            AddParam(meta, "@summary", record.Summary);
            await meta.ExecuteNonQueryAsync(token).ConfigureAwait(false);
        }

        unit.RegisterPostCommitTopic(new TopicKey($"audit:{e.WorkspaceId.Value}"));
        return record;
    }

    public ValueTask<IReadOnlyList<AuditRecord>> QueryAuditAsync(AuditQueryFilter filter, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(filter);
        int limit = filter.Limit <= 0 ? 500 : filter.Limit;

        return ReadAsync<IReadOnlyList<AuditRecord>>(
            async (conn, tx, token) =>
            {
                long? afterSeq = null;
                if (!string.IsNullOrEmpty(filter.AfterAuditId))
                {
                    await using DbCommand seqCmd = CreateCommand(conn, tx, """
                        SELECT seq FROM audit_log_meta WHERE audit_id = @audit_id;
                        """);
                    AddParam(seqCmd, "@audit_id", filter.AfterAuditId);
                    object? seqValue = await seqCmd.ExecuteScalarAsync(token).ConfigureAwait(false);
                    if (seqValue is null or DBNull)
                    {
                        return [];
                    }

                    afterSeq = Convert.ToInt64(seqValue, System.Globalization.CultureInfo.InvariantCulture);
                }

                List<string> clauses = [];
                await using DbCommand cmd = conn.CreateCommand();
                cmd.Transaction = tx;

                if (afterSeq.HasValue)
                {
                    clauses.Add("m.seq > @after_seq");
                    AddParam(cmd, "@after_seq", afterSeq.Value);
                }

                if (filter.WorkspaceId is { } ws)
                {
                    clauses.Add("a.workspace_id = @workspace_id");
                    AddParam(cmd, "@workspace_id", ws.Value);
                }

                if (filter.ActorUserId is { } actor)
                {
                    clauses.Add("a.actor_user_id = @actor_user_id");
                    AddParam(cmd, "@actor_user_id", actor.Value);
                }

                if (filter.ProjectId is { } project)
                {
                    clauses.Add("m.project_id = @project_id");
                    AddParam(cmd, "@project_id", project.Value);
                }

                if (!string.IsNullOrEmpty(filter.Action))
                {
                    clauses.Add("a.action = @action");
                    AddParam(cmd, "@action", filter.Action);
                }

                if (!string.IsNullOrEmpty(filter.TargetKind))
                {
                    clauses.Add("a.target_kind = @target_kind");
                    AddParam(cmd, "@target_kind", filter.TargetKind);
                }

                string where = clauses.Count == 0 ? string.Empty : "WHERE " + string.Join(" AND ", clauses);
                cmd.CommandText = $"""
                    SELECT a.audit_id, a.workspace_id, a.actor_user_id, a.run_as_user_id, a.run_as_policy, a.grant_id,
                           a.authority_term, a.action, a.target_kind, a.target_id, a.details_digest, a.created_at_ms,
                           m.project_id, m.summary
                    FROM audit_log a
                    INNER JOIN audit_log_meta m ON m.audit_id = a.audit_id
                    {where}
                    ORDER BY m.seq ASC
                    LIMIT @limit;
                    """;
                AddParam(cmd, "@limit", limit);

                await using DbDataReader reader = await cmd.ExecuteReaderAsync(token).ConfigureAwait(false);
                List<AuditRecord> results = [];
                while (await reader.ReadAsync(token).ConfigureAwait(false))
                {
                    ProjectId? projectId = reader.IsDBNull(12) ? null : new ProjectId(reader.GetString(12));
                    string? summary = reader.IsDBNull(13) ? null : reader.GetString(13);
                    var workspaceId = new WorkspaceId(reader.GetString(1));
                    var entry = new AuditLogEntry(
                        AuditId: reader.GetString(0),
                        WorkspaceId: workspaceId,
                        Attribution: new ActorAttribution(
                            ActorUserId: reader.IsDBNull(2) ? null : new UserId(reader.GetString(2)),
                            RunAsUserId: reader.IsDBNull(3) ? null : new UserId(reader.GetString(3)),
                            RunAsPolicy: AuditJsonlFormatter.ParsePolicyDbValue(reader.GetString(4)),
                            AuthorityTerm: new AuthorityTerm(reader.GetInt64(6)),
                            GrantId: reader.IsDBNull(5) ? null : new GrantId(reader.GetString(5))),
                        Action: reader.GetString(7),
                        Target: new ResourceRef(reader.GetString(8), reader.GetString(9), projectId, workspaceId),
                        DetailsDigest: new Sha256Digest(reader.GetString(10)),
                        At: DateTimeOffset.FromUnixTimeMilliseconds(reader.GetInt64(11)));
                    results.Add(new AuditRecord(entry, projectId, summary));
                }

                return results;
            },
            ct);
    }

    public async ValueTask<string> ExportJsonlAsync(AuditQueryFilter filter, CancellationToken ct)
    {
        IReadOnlyList<AuditRecord> records = await QueryAuditAsync(filter, ct).ConfigureAwait(false);
        return AuditJsonlFormatter.FormatJsonl(records);
    }

    private async ValueTask<T> ReadAsync<T>(
        Func<DbConnection, DbTransaction?, CancellationToken, ValueTask<T>> query,
        CancellationToken ct)
    {
        if (_readConnectionString is not null)
        {
            await using var conn = new SqliteConnection(_readConnectionString);
            await conn.OpenAsync(ct).ConfigureAwait(false);
            await using (DbCommand pragma = conn.CreateCommand())
            {
                pragma.CommandText = "PRAGMA busy_timeout=5000;";
                await pragma.ExecuteNonQueryAsync(ct).ConfigureAwait(false);
            }

            return await query(conn, null, ct).ConfigureAwait(false);
        }

        return await _writeExecutor.ExecuteAsync(
            (unit, token) => query(unit.Connection, unit.Transaction, token),
            ct).ConfigureAwait(false);
    }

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

    private static ProviderGrantRecord ReadProviderGrant(DbDataReader reader) =>
        new(
            GrantId: new GrantId(reader.GetString(0)),
            ProviderAccountId: new ProviderInstanceId(reader.GetString(1)),
            OwnerUserId: new UserId(reader.GetString(2)),
            Grantee: reader.GetString(3),
            Scope: reader.GetString(4),
            ProjectId: reader.IsDBNull(5) ? null : new ProjectId(reader.GetString(5)),
            CreatedAt: DateTimeOffset.FromUnixTimeMilliseconds(reader.GetInt64(6)),
            ExpiresAt: reader.IsDBNull(7) ? null : DateTimeOffset.FromUnixTimeMilliseconds(reader.GetInt64(7)),
            RevokedAt: reader.IsDBNull(8) ? null : DateTimeOffset.FromUnixTimeMilliseconds(reader.GetInt64(8)));

    private static AsideMessageRecord ReadAsideMessage(DbDataReader reader) =>
        new(
            EventId: new EventId(reader.GetString(0)),
            ThreadId: new ThreadId(reader.GetString(1)),
            WorkspaceId: new WorkspaceId(reader.GetString(2)),
            AuthorUserId: new UserId(reader.GetString(3)),
            Text: reader.GetString(4),
            CreatedAt: DateTimeOffset.FromUnixTimeMilliseconds(reader.GetInt64(5)),
            IsAside: reader.GetInt64(6) != 0,
            WakesBot: reader.GetInt64(7) != 0,
            ExcludeFromModelContext: reader.GetInt64(8) != 0,
            ExcludeFromSharedSnapshots: reader.GetInt64(9) != 0,
            PromotedEventId: reader.IsDBNull(10) ? null : new EventId(reader.GetString(10)),
            PromotedByUserId: reader.IsDBNull(11) ? null : new UserId(reader.GetString(11)),
            PromotedAt: reader.IsDBNull(12) ? null : DateTimeOffset.FromUnixTimeMilliseconds(reader.GetInt64(12)));

    private static PromotedMessageRecord ReadPromotedMessage(DbDataReader reader) =>
        new(
            EventId: new EventId(reader.GetString(0)),
            ThreadId: new ThreadId(reader.GetString(1)),
            SourceAsideEventId: new EventId(reader.GetString(2)),
            PromotedByUserId: new UserId(reader.GetString(3)),
            Text: reader.GetString(4),
            CreatedAt: DateTimeOffset.FromUnixTimeMilliseconds(reader.GetInt64(5)));

    private static LearningProposalRecord ReadLearningProposal(DbDataReader reader)
    {
        var proposal = new DriveLearningProposal(
            ProposalId: reader.GetString(0),
            ProjectId: new ProjectId(reader.GetString(1)),
            Path: reader.GetString(2),
            BaseVersion: reader.GetInt64(3),
            Patch: reader.GetString(4),
            ProposedByUserId: new UserId(reader.GetString(5)),
            SourceThreadId: reader.IsDBNull(6) ? null : new ThreadId(reader.GetString(6)),
            State: Enum.Parse<LearningProposalState>(reader.GetString(7), ignoreCase: true),
            DecidedBy: reader.IsDBNull(8) ? null : new UserId(reader.GetString(8)),
            DecidedAt: reader.IsDBNull(9) ? null : DateTimeOffset.FromUnixTimeMilliseconds(reader.GetInt64(9)));
        string? workspaceText = reader.IsDBNull(11) ? null : reader.GetString(11);
        WorkspaceId workspaceId = WorkspaceId.TryParse(workspaceText, out WorkspaceId parsed) ? parsed : default;
        return new LearningProposalRecord(proposal, DateTimeOffset.FromUnixTimeMilliseconds(reader.GetInt64(10)), workspaceId);
    }

    private static DbCommand CreateCommand(IWriteUnit unit, string sql) =>
        CreateCommand(unit.Connection, unit.Transaction, sql);

    private static DbCommand CreateCommand(DbConnection conn, DbTransaction? tx, string sql)
    {
        DbCommand cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = sql;
        return cmd;
    }

    private static void AddParam(DbCommand cmd, string name, object? value)
    {
        DbParameter param = cmd.CreateParameter();
        param.ParameterName = name;
        param.Value = value ?? DBNull.Value;
        cmd.Parameters.Add(param);
    }
}
