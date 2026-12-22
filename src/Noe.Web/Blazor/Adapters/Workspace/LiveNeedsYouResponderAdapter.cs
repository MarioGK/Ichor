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
/// persists the Needs You resolution through <see cref="LiveUserRequests"/>, which also answers the bot that asked, and
/// transitions and immediately spawns any gated <see cref="WorkItemStatus.NeedsYou"/> work item upon affirmative approval.
/// </summary>
internal sealed class LiveNeedsYouResponderAdapter : INoeNeedsYouResponder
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
    private readonly LiveUserRequests _requests;
    private readonly INoeWorkboardService? _workboard;
    private readonly ILogger<LiveNeedsYouResponderAdapter>? _logger;

    public LiveNeedsYouResponderAdapter(SqliteLiveWorkspaceStore store, LiveUserRequests requests,
        INoeWorkboardService? workboard = null, ILogger<LiveNeedsYouResponderAdapter>? logger = null)
    {
        _store = store;
        _requests = requests;
        _workboard = workboard;
        _logger = logger;
    }

    public async Task<bool> SaveSecretAsync(ViewerContext viewer, RequestId requestId, string value, CancellationToken ct = default)
    {
        if (!CanRespond(viewer.Role) || FindOpenRequest(_store, viewer.WorkspaceId, requestId) is not { SecretName: not null } current) return false;
        try
        {
            await _requests.SaveSecretAsync(viewer, current, value, ct).ConfigureAwait(false);
            return true;
        }
        catch (LiveCommandException ex)
        {
            _logger?.LogDebug(ex, "Secret for request {RequestId} rejected with code {Code}.", requestId.Value, ex.Message);
            return false;
        }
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

        var current = FindRequest(_store, viewer.WorkspaceId, requestId);
        if (current is null || current.State is not (NeedsYouState.Open or NeedsYouState.Claimed))
            return false;

        if (!TryClassifyAction(current.Kind, trimmed, out var action, out var isApproval))
            return false;

        NeedsYouSummary updated;
        try
        {
            updated = await _requests.ResolveAsync(viewer, current, action, trimmed, ct).ConfigureAwait(false);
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

    private static NeedsYouSummary? FindRequest(SqliteLiveWorkspaceStore store, WorkspaceId workspaceId, RequestId requestId) =>
        store.Read(db => SqliteNoeProjectionReader.Requests(db, workspaceId, request: requestId.Value)).SingleOrDefault();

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
}
