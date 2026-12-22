using System.Data.Common;
using Noe.Primitives;

namespace Noe.Identity.Multiplayer;

public sealed partial class SqliteMultiplayerStore
{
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
}
