using System.Data.Common;
using System.Globalization;
using Noe.Abstractions.Queues;
using Noe.Contracts.Policy;
using Noe.Primitives;

namespace Noe.Identity.Multiplayer;

public sealed partial class SqliteMultiplayerStore
{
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

                    afterSeq = Convert.ToInt64(seqValue, CultureInfo.InvariantCulture);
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
}
