using System.Data.Common;
using Noe.Primitives;

namespace Noe.Identity.Multiplayer;

public sealed partial class SqliteMultiplayerStore
{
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
}
