using System.Text.Json;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Streaming;

namespace Noe.Web.Projections.Live;

/// <summary>
/// What a project bot needs from a person: a decision or a secret. It shows in the bot's chat and in the Inbox. The answer
/// is a message from the person who gives it. A running turn reads it, otherwise it starts the next one.
/// </summary>
internal sealed class LiveUserRequests(SqliteLiveWorkspaceStore store, LiveWorkspaceMutator live, LiveDispatch dispatch, ProjectSecrets secrets,
    IServiceProvider services, ILogger<LiveUserRequests> logger)
{
    /// <summary>More open questions than this mean that the bot does not wait for answers.</summary>
    private const int MaxOpen = 10;

    internal async Task<object> AskAsync(ViewerContext viewer, NoeToolContext context, string question, string? details, string[] options,
        bool urgent, CancellationToken ct) =>
        await OpenAsync(viewer, context, NeedsYouKind.Decision, question, details, options, null, urgent, ct) is { } problem
            ? new { asked = false, reason = problem }
            : new
            {
                asked = true,
                next = "The user sees the question in this chat and in the Inbox. The answer arrives as a message: in this turn if it is still running, " +
                    "otherwise it starts a new turn here. Continue with work that does not depend on it, then finish the turn. Do not guess the answer and do not ask again."
            };

    internal async Task<object> AskForSecretAsync(ViewerContext viewer, NoeToolContext context, string name, string reason, CancellationToken ct)
    {
        if (!ProjectSecrets.IsName(name)) return new { asked = false, reason = "Use letters, digits and underscores for the name, such as DEPLOY_TOKEN." };
        if (!secrets.IsAvailable) return new { asked = false, reason = "This installation has no vault for secrets." };
        return await OpenAsync(viewer, context, NeedsYouKind.Secret, $"Enter the secret {name}", reason, [], name, false, ct) is { } problem
            ? new { asked = false, reason = problem }
            : new
            {
                asked = true,
                next = "The user enters the value on a private form. You never see it. A message tells you when it is saved. Then name it in the secrets " +
                    $"argument of run_command and use it as ${name}. Finish the turn if nothing else is left to do."
            };
    }

    /// <summary>Returns why the bot cannot ask. The ID comes from the content, so a turn that a restart repeats asks once.</summary>
    private async Task<string?> OpenAsync(ViewerContext viewer, NoeToolContext context, NeedsYouKind kind, string title, string? body, string[] options,
        string? secret, bool urgent, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        var id = "ask-" + Sha256Digest.Compute(string.Join('\n', context.Thread.Value, context.Command?.Value, kind, title)).Value[..40];
        var (problem, opened) = store.Write<(string?, bool)>(db =>
        {
            if (db.Thread(context.Thread.Value, context.Workspace) is not { Kind: ThreadKind.Bot }) return ("Only the project's bot can ask the user. Report what you need in your final answer.", false);
            if (db.Text("SELECT id FROM app_needs_you WHERE id=$0", id) is not null) return (null, false);
            if (db.Number("SELECT count(*) FROM app_needs_you WHERE thread_id=$0 AND reply_mode IS NOT NULL AND status IN ('Open','Claimed')", context.Thread.Value) >= MaxOpen)
                return ("Too many questions are open. Wait for the answers.", false);
            db.Execute("""
                INSERT INTO app_needs_you(id,workspace_id,project_id,thread_id,kind,title,body,urgency,status,revision,created_at_ms,updated_at_ms,options_json,secret_name,reply_mode)
                VALUES($0,$1,$2,$3,$4,$5,$6,$7,'Open',1,$8,$8,$9,$10,$11)
                """, id, context.Workspace.Value, context.Project.Value, context.Thread.Value, kind.ToString(), title, body ?? "", urgent, store.Now,
                options.Length == 0 ? null : JsonSerializer.Serialize(options), secret, context.AllowWrites ? "build" : "plan");
            db.Audit(viewer, "needs_you.created", id, store.Now);
            return (null, true);
        });
        if (opened && Find(context.Workspace, new(id)) is { } request) await PublishAsync(request);
        return problem;
    }

    internal NeedsYouSummary? Find(WorkspaceId workspace, RequestId id) =>
        store.Read(db => SqliteNoeProjectionReader.Requests(db, workspace, request: id.Value)).SingleOrDefault();

    /// <summary>Store the outcome of a request and tell the bot that asked.</summary>
    internal async Task<NeedsYouSummary> ResolveAsync(ViewerContext viewer, NeedsYouSummary current, string action, string? answer, CancellationToken ct)
    {
        bool configured = await dispatch.ConfiguredAsync(viewer.WorkspaceId, ct);
        bool busy = current.ThreadId is { } thread && services.GetService<INoeLiveChatDispatcher>()?.HasActiveRun(viewer.WorkspaceId, thread) == true;
        var (request, message) = live.Resolve(viewer, current, action, answer, busy, configured);
        await PublishAsync(request);
        if (message is not { Fresh: true } sent) return request;
        // The answer is stored. Somebody who closes the page now must not stop its delivery.
        var stream = services.GetService<NoeStreamPublisher>();
        var lasting = stream?.ShutdownToken ?? CancellationToken.None;
        if (stream is not null)
            await SafeAsync(() => LiveTranscriptRecorder.PublishMessageAsync(stream, sent.Thread, new(sent.Thread.Id.Value, sent.BlockId, sent.Seq, "user",
                viewer.DisplayName, sent.Text, sent.At, sent.Thread.Slug), lasting).AsTask());
        if (configured && sent.Thread.Holder is null) await dispatch.SubmitAsync(sent.Thread.Id.Value, sent.BlockId, lasting);
        return request;
    }

    /// <summary>Keep the value in the vault. The bot only learns that it is there.</summary>
    internal async Task<NeedsYouSummary> SaveSecretAsync(ViewerContext viewer, NeedsYouSummary current, string value, CancellationToken ct)
    {
        if (viewer.Role is not (WorkspaceRole.Owner or WorkspaceRole.Collaborator)) throw new UnauthorizedAccessException();
        if (current is not { State: NeedsYouState.Open or NeedsYouState.Claimed, SecretName: { } name }) throw new LiveCommandException("already_resolved", 409);
        if (current.ClaimedByUserId is { } other && other != viewer.UserId) throw new LiveCommandException("claimed_by_other", 409);
        await secrets.SaveAsync(current.ProjectId, name, value, ct);
        store.Write(db => { db.Audit(viewer, "secret.saved", current.ProjectId.Value, store.Now, name); return true; });
        return await ResolveAsync(viewer, current, "answer", $"The secret `{name}` is saved.", ct);
    }

    internal async Task PublishAsync(NeedsYouSummary request)
    {
        if (services.GetService<NoeStreamPublisher>() is not { } stream) return;
        var workspace = store.Read(db => db.Text("SELECT workspace_id FROM app_needs_you WHERE id=$0", request.RequestId.Value));
        if (workspace is null) return;
        var open = (int)store.Read(db => db.Number("SELECT count(*) FROM app_needs_you WHERE workspace_id=$0 AND status IN ('Open','Claimed')", workspace));
        await SafeAsync(() => stream.PublishAsync(NoeStreamKinds.NeedsYou,
            new NeedsYouPayload(request.RequestId.Value, request.State.ToString().ToLowerInvariant(), open, request.ProjectSlug, request.ThreadId?.Value),
            NoeStreamingJsonContext.Default.NeedsYouPayload, new WorkspaceId(workspace), ct: stream.ShutdownToken).AsTask());
    }

    private async Task SafeAsync(Func<Task> publish)
    {
        try { await publish(); }
        catch (Exception ex) when (ex is not OutOfMemoryException)
        {
            logger.LogWarning("Could not publish a request ({Kind})", ex.GetType().Name);
        }
    }
}
