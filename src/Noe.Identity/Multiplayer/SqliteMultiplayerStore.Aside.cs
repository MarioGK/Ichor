using System.Data.Common;
using Noe.Primitives;

namespace Noe.Identity.Multiplayer;

public sealed partial class SqliteMultiplayerStore
{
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
}
