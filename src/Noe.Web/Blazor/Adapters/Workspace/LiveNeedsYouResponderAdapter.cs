using System.Text.Json;
using Microsoft.Extensions.Logging;
using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Primitives.Serialization;
using Noe.Web.Blazor.State;
using Noe.Web.Projections.Live;
using Noe.Web.Streaming;

namespace Noe.Web.Blazor.Adapters;

/// <summary>
/// Live SQLite-backed <see cref="INoeNeedsYouResponder"/> that enforces workspace isolation and role authorization,
/// persists the Needs You resolution through <see cref="LiveWorkspaceMutator"/>, transitions and immediately spawns
/// any gated <see cref="WorkItemStatus.NeedsYou"/> work item upon affirmative approval, and publishes a
/// <c>needs_you</c> update over an optional <see cref="INoeRealtimeBroker"/>.
/// </summary>
public sealed class LiveNeedsYouResponderAdapter : INoeNeedsYouResponder
{
    private const int MaxAnswerChars = 8_000;
    private const string WorkItemRequestPrefix = "req-";

    private static readonly HashSet<string> AffirmativeAnswers = new(StringComparer.OrdinalIgnoreCase)
    {
        "approve", "approved", "yes", "y", "ok", "okay",
        "confirm", "confirmed", "allow", "allowed", "accept", "accepted",
        "proceed", "go", "go ahead", "lgtm", "ship", "ship it",
        "sim", "aprovar", "aprovado"
    };

    private static readonly HashSet<string> RejectionAnswers = new(StringComparer.OrdinalIgnoreCase)
    {
        "deny", "denied", "reject", "rejected", "dismiss", "dismissed",
        "cancel", "cancelled", "canceled", "no", "n", "nope",
        "decline", "declined", "abort", "stop",
        "nao", "não", "rejeitar", "negar", "cancelar"
    };

    private static readonly HashSet<string> ExplicitDismissAnswers = new(StringComparer.OrdinalIgnoreCase)
    {
        "dismiss", "dismissed"
    };

    private readonly SqliteLiveWorkspaceStore _store;
    private readonly LiveWorkspaceMutator _mutator;
    private readonly INoeWorkboardService? _workboard;
    private readonly INoeRealtimeBroker? _broker;
    private readonly ILogger<LiveNeedsYouResponderAdapter>? _logger;

    public LiveNeedsYouResponderAdapter(
        SqliteLiveWorkspaceStore store,
        LiveWorkspaceMutator mutator,
        INoeWorkboardService? workboard = null,
        INoeRealtimeBroker? broker = null,
        ILogger<LiveNeedsYouResponderAdapter>? logger = null)
    {
        _store = store ?? throw new ArgumentNullException(nameof(store));
        _mutator = mutator ?? throw new ArgumentNullException(nameof(mutator));
        _workboard = workboard;
        _broker = broker;
        _logger = logger;
    }

    public async Task<bool> AnswerAsync(ViewerContext viewer, RequestId requestId, string answer, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(viewer);
        ct.ThrowIfCancellationRequested();

        if (!CanRespond(viewer.Role))
            return false;

        var trimmed = (answer ?? string.Empty).Trim();
        if (trimmed.Length == 0 || trimmed.Length > MaxAnswerChars)
            return false;

        var current = FindRequest(viewer.WorkspaceId, requestId);
        if (current is null || current.State is not (NeedsYouState.Open or NeedsYouState.Claimed))
            return false;

        if (!TryClassifyAction(current.Kind, trimmed, out var action, out var isApproval))
            return false;

        NeedsYouSummary updated;
        try
        {
            updated = _mutator.UpdateRequest(viewer, current, action, trimmed);
        }
        catch (LiveCommandException ex)
        {
            _logger?.LogDebug(ex, "Needs You request {RequestId} rejected with code {Code}.", requestId.Value, ex.Message);
            return false;
        }

        if (isApproval && _workboard is not null && TryExtractWorkItemId(requestId, out var workItemId))
        {
            await TryUnblockWorkItemAsync(viewer, updated.ProjectId, workItemId, ct).ConfigureAwait(false);
        }

        if (_broker is not null)
        {
            await PublishNeedsYouAsync(viewer, updated, action, ct).ConfigureAwait(false);
        }

        return true;
    }

    private static bool CanRespond(WorkspaceRole role) =>
        role is WorkspaceRole.Owner or WorkspaceRole.Collaborator;

    private static bool TryClassifyAction(NeedsYouKind kind, string trimmedAnswer, out string action, out bool isApproval)
    {
        var normalized = trimmedAnswer.TrimEnd('.', '!', '?').Trim();

        if (kind is NeedsYouKind.Secret or NeedsYouKind.OAuth)
        {
            if (RejectionAnswers.Contains(normalized))
            {
                action = "dismiss";
                isApproval = false;
                return true;
            }

            action = string.Empty;
            isApproval = false;
            return false;
        }

        if (kind is NeedsYouKind.Approval or NeedsYouKind.Policy or NeedsYouKind.LearningProposal)
        {
            if (RejectionAnswers.Contains(normalized))
            {
                action = "dismiss";
                isApproval = false;
                return true;
            }

            if (AffirmativeAnswers.Contains(normalized))
            {
                action = "approve";
                isApproval = true;
                return true;
            }

            action = "answer";
            isApproval = false;
            return true;
        }

        if (ExplicitDismissAnswers.Contains(normalized))
        {
            action = "dismiss";
            isApproval = false;
            return true;
        }

        action = "answer";
        isApproval = false;
        return true;
    }

    private static bool TryExtractWorkItemId(RequestId requestId, out string workItemId)
    {
        if (requestId.Value.StartsWith(WorkItemRequestPrefix, StringComparison.Ordinal)
            && requestId.Value.Length > WorkItemRequestPrefix.Length)
        {
            workItemId = requestId.Value[WorkItemRequestPrefix.Length..];
            return true;
        }

        workItemId = string.Empty;
        return false;
    }

    internal static NeedsYouSummary? FindOpenRequest(SqliteLiveWorkspaceStore store, WorkspaceId workspaceId, RequestId requestId) =>
        FindRequest(store, workspaceId, requestId) is { State: NeedsYouState.Open or NeedsYouState.Claimed } open ? open : null;

    private NeedsYouSummary? FindRequest(WorkspaceId workspaceId, RequestId requestId) =>
        FindRequest(_store, workspaceId, requestId);

    private static NeedsYouSummary? FindRequest(SqliteLiveWorkspaceStore store, WorkspaceId workspaceId, RequestId requestId)
    {
        using var db = store.Open();
        return db.Query("""
            SELECT n.id,n.project_id,p.slug,n.thread_id,n.kind,n.status,n.title,n.body,n.urgency,n.claimed_by,n.created_at_ms,n.revision
            FROM app_needs_you n
            JOIN app_projects p ON n.project_id=p.project_id AND n.workspace_id=p.workspace_id
            WHERE n.workspace_id=$0 AND n.id=$1
            """,
            r => new NeedsYouSummary(
                new RequestId(r.GetString(0)),
                new ProjectId(r.GetString(1)),
                r.GetString(2),
                r.Optional(3) is { } threadId ? new ThreadId(threadId) : null,
                Enum.Parse<NeedsYouKind>(r.GetString(4)),
                Enum.Parse<NeedsYouState>(r.GetString(5)),
                r.GetString(6),
                r.GetString(7),
                r.GetBoolean(8),
                r.Optional(9) is { } claimedBy ? new UserId(claimedBy) : null,
                r.Date(10),
                Revision: r.GetInt64(11)),
            workspaceId.Value,
            requestId.Value).SingleOrDefault();
    }

    private int CountOpenRequests(WorkspaceId workspaceId)
    {
        using var db = _store.Open();
        return (int)db.Number(
            "SELECT count(*) FROM app_needs_you WHERE workspace_id=$0 AND status IN ('Open','Claimed')",
            workspaceId.Value);
    }

    private async Task TryUnblockWorkItemAsync(ViewerContext viewer, ProjectId projectId, string workItemId, CancellationToken ct)
    {
        try
        {
            var snapshot = await _workboard!.GetWorkboardAsync(viewer, projectId, ct).ConfigureAwait(false);
            var item = snapshot?.Items.FirstOrDefault(i => string.Equals(i.WorkItemId, workItemId, StringComparison.Ordinal));
            if (item is not { Status: WorkItemStatus.NeedsYou })
                return;

            await _workboard.UpdateWorkItemAsync(
                viewer,
                item.WorkItemId,
                new UpdateWorkItemRequest(Status: WorkItemStatus.Queued, ExpectedRevision: item.Revision),
                ct).ConfigureAwait(false);

            await _workboard.SpawnWorkerForWorkItemAsync(viewer, item.WorkItemId, ct).ConfigureAwait(false);
        }
        catch (LiveCommandException ex) when (string.Equals(ex.Message, "dependencies_pending", StringComparison.Ordinal))
        {
            _logger?.LogDebug(ex, "Work item {WorkItemId} approved and queued; waiting on pending dependencies before spawn.", workItemId);
        }
        catch (Exception ex) when (ex is not OutOfMemoryException && !ct.IsCancellationRequested)
        {
            _logger?.LogWarning(ex, "Approved Needs You request for work item {WorkItemId}, but automatic unblock/spawn failed.", workItemId);
        }
    }

    private async Task PublishNeedsYouAsync(ViewerContext viewer, NeedsYouSummary updated, string action, CancellationToken ct)
    {
        try
        {
            var openCount = CountOpenRequests(viewer.WorkspaceId);
            var payload = JsonSerializer.Serialize(new
            {
                requestId = updated.RequestId.Value,
                state = updated.State.ToString().ToLowerInvariant(),
                action,
                count = openCount,
                openCount,
                revision = updated.Revision,
                projectId = updated.ProjectId.Value,
                projectSlug = updated.ProjectSlug,
                threadId = updated.ThreadId?.Value
            }, NoeJsonConventions.Options);

            var evt = new NoeRealtimeEvent(
                Sequence: 0,
                EventName: NoeStreamKinds.NeedsYou,
                WorkspaceId: viewer.WorkspaceId,
                ProjectId: updated.ProjectId,
                ThreadId: updated.ThreadId,
                PayloadJson: payload,
                CreatedAt: DateTimeOffset.FromUnixTimeMilliseconds(_store.Now));

            await _broker!.PublishLocalAsync(evt, ct).ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is not OutOfMemoryException && !ct.IsCancellationRequested)
        {
            _logger?.LogWarning(ex, "Failed to publish realtime needs_you update for request {RequestId}.", updated.RequestId.Value);
        }
    }
}
