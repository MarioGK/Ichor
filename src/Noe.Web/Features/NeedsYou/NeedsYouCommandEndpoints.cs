using System.Globalization;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.DependencyInjection;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Projections.Live;
using Noe.Web.Streaming;

namespace Noe.Web.Endpoints;

public static partial class NoeAppEndpoints
{
    private const int MaxAnswerChars = 8_000;

    private static void MapNeedsYouCommands(IEndpointRouteBuilder endpoints)
    {
        foreach (string action in (string[])["claim", "release", "answer", "approve", "dismiss"])
            Command(endpoints, "/cmd/needs-you/{requestId}/" + action, c => NeedsYouAsync(c, action), WorkspaceRole.Collaborator);
    }

    private static void MapLiveNeedsYouCommands(IEndpointRouteBuilder endpoints)
    {
        Command(endpoints, "/cmd/needs-you", CreateRequestAsync, WorkspaceRole.Collaborator);
        Command(endpoints, "/cmd/needs-you/create", CreateRequestAsync, WorkspaceRole.Collaborator);
    }

    /// <summary>
    /// Which actions each request kind accepts. Secret and OAuth requests are fulfilled only through the vault
    /// (<c>/cmd/secrets/request-fulfill</c>); claim, release and dismiss apply to every kind.
    /// </summary>
    private static bool NeedsYouActionAllowed(NeedsYouKind kind, string action) => action switch
    {
        "claim" or "release" or "dismiss" => true,
        "approve" => kind is NeedsYouKind.Approval or NeedsYouKind.Policy or NeedsYouKind.LearningProposal,
        "answer" => kind is NeedsYouKind.Decision or NeedsYouKind.Error or NeedsYouKind.Takeover,
        _ => false,
    };

    private static async ValueTask<CommandReply> NeedsYouAsync(CommandContext c, string action)
    {
        if (!RequestId.TryParse(c.Route("requestId"), out RequestId requestId))
            return CommandReply.NotFound;
        if (c.Live is null && c.Mutator is null)
            return CommandReply.Unavailable;

        string? answer = null;
        if (action == "answer")
        {
            answer = (c.Input.Get("answer") ?? c.Input.Get("text") ?? c.Input.Get("answerText") ?? string.Empty).Trim();
            if (answer.Length == 0)
                return CommandReply.Error(StatusCodes.Status400BadRequest, "empty_answer");
            if (answer.Length > MaxAnswerChars)
                return CommandReply.Error(StatusCodes.Status413PayloadTooLarge, "answer_too_long");
        }

        long? expectedRevision = null;
        if ((c.Input.Get("expectedRevision") ?? c.Input.Get("revision") ?? c.Query("revision")) is { } rawRevision)
        {
            if (!long.TryParse(rawRevision, NumberStyles.None, CultureInfo.InvariantCulture, out long parsed))
                return CommandReply.Error(StatusCodes.Status400BadRequest, "bad_revision");
            expectedRevision = parsed;
        }

        // Check-then-act under one gate per request: two answers racing for the same request cannot both succeed.
        NeedsYouSummary? updated;
        SemaphoreSlim gate = c.Demo.RequestGate(requestId);
        await gate.WaitAsync(c.Ct).ConfigureAwait(false);
        try
        {
            var sidebar = await c.Reader.GetSidebarAsync(c.WorkspaceId, c.Ct).ConfigureAwait(false);
            if (sidebar.NeedsYou.FirstOrDefault(item => item.RequestId == requestId) is not { } current)
                return CommandReply.NotFound;
            if (current.Kind is (NeedsYouKind.Secret or NeedsYouKind.OAuth) && action is ("answer" or "approve"))
                return CommandReply.Error(StatusCodes.Status400BadRequest, "vault_required");
            if (!NeedsYouActionAllowed(current.Kind, action))
                return CommandReply.Error(StatusCodes.Status400BadRequest, "action_not_allowed_for_kind");
            if (current.State is NeedsYouState.Answered or NeedsYouState.Dismissed or NeedsYouState.Expired)
                return NeedsYouConflict("already_resolved", current);
            if (expectedRevision is { } expected && current.Revision != expected)
                return NeedsYouConflict("stale_revision", current);
            if (action == "release" && current.ClaimedByUserId is { } claimant && claimant != c.UserId
                && c.Viewer.Role != WorkspaceRole.Owner)
            {
                return NeedsYouConflict("claimed_by_other", current);
            }

            if (c.Live is not null)
            {
                updated = await c.Services.GetRequiredService<LiveUserRequests>().ResolveAsync(c.Viewer, current, action, answer, c.Ct).ConfigureAwait(false);
            }
            else
            {
                var mutator = c.Mutator!;
                string? error;
                bool applied;
                switch (action)
                {
                    case "claim":
                        applied = mutator.TryClaimNeedsYou(requestId, c.UserId, out updated, out error);
                        break;
                    case "release":
                        applied = mutator.TryReleaseNeedsYou(requestId, c.UserId, out updated, out error);
                        break;
                    case "answer":
                        applied = mutator.TryAnswerNeedsYou(requestId, c.UserId, answer!, out updated, out error);
                        break;
                    case "approve":
                        applied = mutator.TryAnswerNeedsYou(requestId, c.UserId, "Approved.", out updated, out error);
                        break;
                    default: // dismiss: a state transition of its own, never a synthetic answer
                        applied = mutator.DismissNeedsYou(requestId, c.UserId, out updated, out error);
                        break;
                }

                if (!applied || updated is null)
                    return NeedsYouFailure(error);
            }
        }
        finally
        {
            gate.Release();
        }

        NeedsYouSummary resolved = updated;
        CommandReply reply = CommandReply.Accepted(bodyJson: Json(w =>
        {
            w.WriteString("requestId", resolved.RequestId.Value);
            w.WriteString("state", StateName(resolved.State));
            w.WriteNumber("revision", resolved.Revision);
        }));
        return c.Live is not null ? c.Commit(reply)
            : await c.PublishCommittedAsync(reply, ct => PublishNeedsYouAsync(c, resolved, ct)).ConfigureAwait(false);
    }

    private static async ValueTask<CommandReply> CreateRequestAsync(CommandContext c)
    {
        if (await LiveProjectAsync(c).ConfigureAwait(false) is not { } project) return CommandReply.NotFound;
        if (!Enum.TryParse<NeedsYouKind>(c.Input.Get("kind") ?? "decision", true, out var kind) || !Enum.IsDefined(kind)
            || kind is NeedsYouKind.Secret or NeedsYouKind.OAuth) return CommandReply.Error(400, "invalid_kind");
        var id = c.Live!.CreateRequest(c.Viewer, project, c.Input.Get("threadId") ?? project.BotThreadId.Value, kind, c.Input.Get("title"),
            c.Input.Get("body") ?? c.Input.Get("summary"), c.Input.GetBool("urgent") == true || c.Input.Get("urgency") == "urgent");
        var item = (await c.Reader.GetSidebarAsync(c.WorkspaceId, c.Ct).ConfigureAwait(false)).NeedsYou.Single(n => n.RequestId == id);
        return await c.PublishCommittedAsync(new(201, Json(w =>
        {
            w.WriteString("requestId", id.Value);
            w.WriteString("state", "open");
            w.WriteNumber("revision", item.Revision);
        })), ct => PublishNeedsYouAsync(c, item, ct)).ConfigureAwait(false);
    }

    private static CommandReply NeedsYouConflict(string code, NeedsYouSummary current) =>
        new(StatusCodes.Status409Conflict, Json(w =>
        {
            w.WriteString("error", code);
            w.WriteString("state", StateName(current.State));
            w.WriteNumber("revision", current.Revision);
        }));

    private static CommandReply NeedsYouFailure(string? error) =>
        error is null || error.Contains("not found", StringComparison.OrdinalIgnoreCase)
            ? CommandReply.NotFound
            : new CommandReply(StatusCodes.Status409Conflict, Json(w =>
            {
                w.WriteString("error", "conflict");
                w.WriteString("message", error);
            }));

    private static ValueTask PublishNeedsYouAsync(CommandContext c, NeedsYouSummary updated, CancellationToken ct) =>
        PublishNeedsYouAsync(c, updated.RequestId.Value, StateName(updated.State), updated.ProjectSlug, updated.ThreadId?.Value, ct);

    private static async ValueTask PublishNeedsYouAsync(CommandContext c, string requestId, string state, string? projectSlug,
        string? threadId, CancellationToken ct)
    {
        ShellProjection shell = await c.Reader.GetShellAsync(c.WorkspaceId, ct).ConfigureAwait(false);
        var payload = new NeedsYouPayload(requestId, state, shell.OpenNeedsYouCount, projectSlug, threadId);
        await c.Publisher.PublishAsync(NoeStreamKinds.NeedsYou, payload, NoeStreamingJsonContext.Default.NeedsYouPayload,
            c.WorkspaceId, ct: ct).ConfigureAwait(false);
    }

    private static string StateName(NeedsYouState state) => state.ToString().ToLowerInvariant();
}
