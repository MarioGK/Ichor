using System.Data.Common;
using System.Globalization;
using Noe.Contracts.Policy;
using Noe.Primitives;

namespace Noe.Identity.Multiplayer;

public sealed partial class SqliteMultiplayerStore
{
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
                return value is null or DBNull ? (int?)null : Convert.ToInt32(value, CultureInfo.InvariantCulture);
            },
            ct);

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
}
