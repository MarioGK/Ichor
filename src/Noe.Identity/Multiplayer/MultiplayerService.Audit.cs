using System.Runtime.CompilerServices;
using Noe.Contracts.Policy;
using Noe.Primitives;

namespace Noe.Identity.Multiplayer;

public sealed partial class MultiplayerService
{
    // -------------------------------------------------------------------------
    // Audit log (append-only, filterable, JSONL export)
    // -------------------------------------------------------------------------

    public async ValueTask<NoeResult<AuditLogEntry>> AppendAuditAsync(AuditLogEntry entry, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(entry);
        AuditRecord saved = await _store.AppendAuditAsync(
            new AuditRecord(entry, entry.Target.ProjectId, Summary: null),
            ct).ConfigureAwait(false);
        return NoeResult<AuditLogEntry>.Success(saved.Entry);
    }

    public async ValueTask<NoeResult<AuditLogEntry>> AppendAuditAsync(
        AuditLogEntry entry,
        ProjectId? projectId,
        string? summary,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(entry);
        AuditRecord saved = await _store.AppendAuditAsync(
            new AuditRecord(entry, projectId ?? entry.Target.ProjectId, summary),
            ct).ConfigureAwait(false);
        return NoeResult<AuditLogEntry>.Success(saved.Entry);
    }

    public async IAsyncEnumerable<AuditLogEntry> ReadAuditAsync(
        Principal actor,
        WorkspaceId workspace,
        string? afterAuditId,
        [EnumeratorCancellation] CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(actor);
        if (!CanRead(actor) || !actor.IsInWorkspace(workspace))
        {
            yield break;
        }

        IReadOnlyList<AuditRecord> records = await _store.QueryAuditAsync(
            new AuditQueryFilter(WorkspaceId: workspace, AfterAuditId: afterAuditId),
            ct).ConfigureAwait(false);

        foreach (AuditRecord record in records)
        {
            ct.ThrowIfCancellationRequested();
            yield return record.Entry;
        }
    }

    public async ValueTask<NoeResult<IReadOnlyList<AuditRecord>>> QueryAuditAsync(
        Principal actor,
        AuditQueryFilter filter,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(actor);
        ArgumentNullException.ThrowIfNull(filter);
        if (!CanRead(actor))
        {
            return NoeResult<IReadOnlyList<AuditRecord>>.Failure(
                NoeErrorCode.PolicyDenied,
                "Only workspace members may query the audit log.");
        }

        if (ScopeAuditFilter(actor, filter) is not { } scoped)
        {
            return NoeResult<IReadOnlyList<AuditRecord>>.Failure(
                NoeErrorCode.PolicyDenied,
                "Principal may only query its own workspace's audit log.");
        }

        IReadOnlyList<AuditRecord> records = await _store.QueryAuditAsync(scoped, ct).ConfigureAwait(false);
        return NoeResult<IReadOnlyList<AuditRecord>>.Success(records);
    }

    public async ValueTask<NoeResult<string>> ExportJsonlAsync(
        Principal actor,
        AuditQueryFilter filter,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(actor);
        ArgumentNullException.ThrowIfNull(filter);
        if (!CanRead(actor))
        {
            return NoeResult<string>.Failure(
                NoeErrorCode.PolicyDenied,
                "Only workspace members may export the audit log.");
        }

        if (ScopeAuditFilter(actor, filter) is not { } scoped)
        {
            return NoeResult<string>.Failure(
                NoeErrorCode.PolicyDenied,
                "Principal may only export its own workspace's audit log.");
        }

        string jsonl = await _store.ExportJsonlAsync(scoped, ct).ConfigureAwait(false);
        return NoeResult<string>.Success(jsonl);
    }

    /// <summary>
    /// Restricts an audit query to the caller's workspace. System and instance administrators may query any workspace;
    /// anyone else gets their own workspace filled in, or null when they ask for another one.
    /// </summary>
    private static AuditQueryFilter? ScopeAuditFilter(Principal actor, AuditQueryFilter filter)
    {
        if (actor.Kind == PrincipalKind.System || actor.IsInstanceAdmin)
        {
            return filter;
        }

        if (filter.WorkspaceId is { } requested)
        {
            return actor.IsInWorkspace(requested) ? filter : null;
        }

        return actor.WorkspaceId is { } own && own != default ? filter with { WorkspaceId = own } : null;
    }

    private async ValueTask RecordAuditInternalAsync(
        WorkspaceId workspace,
        ActorAttribution attribution,
        string action,
        ResourceRef target,
        ProjectId? projectId,
        string summary,
        CancellationToken ct)
    {
        await RecordAuditInternalAsync(workspace, attribution, action, target, projectId, summary, summary, ct)
            .ConfigureAwait(false);
    }

    private async ValueTask RecordAuditInternalAsync(
        WorkspaceId workspace,
        ActorAttribution attribution,
        string action,
        ResourceRef target,
        ProjectId? projectId,
        string summary,
        string digestSource,
        CancellationToken ct)
    {
        var entry = new AuditLogEntry(
            AuditId: Guid.CreateVersion7().ToString("D"),
            WorkspaceId: workspace,
            Attribution: attribution,
            Action: action,
            Target: target,
            DetailsDigest: ComputeDigest(digestSource),
            At: _timeProvider.GetUtcNow());

        await _store.AppendAuditAsync(new AuditRecord(entry, projectId, summary), ct).ConfigureAwait(false);
    }
}
