using System.Globalization;
using System.Net;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;
using Noe.Data.Journals;
using Noe.Primitives;
using Noe.Queues.Stream;
using Noe.Web.Projections;
using Noe.Web.Projections.Live;
using Noe.Web.Streaming;

namespace Noe.Web.Endpoints;

public static partial class NoeAppEndpoints
{
    private const int MaxMessageChars = 32_000;

    private static void MapChatCommands(IEndpointRouteBuilder endpoints)
    {
        Command(endpoints, "/cmd/threads/{threadId}/messages", PostMessageAsync, WorkspaceRole.Collaborator);
        Command(endpoints, "/cmd/threads/{threadId}/queue/{messageId}/discard", DiscardQueuedAsync, WorkspaceRole.Collaborator);
        Command(endpoints, "/cmd/threads/{threadId}/typing", TypingAsync, WorkspaceRole.Collaborator);
        Command(endpoints, "/cmd/threads/{threadId}/takeover", static c => TakeoverAsync(c, takeOver: true), WorkspaceRole.Collaborator);
        Command(endpoints, "/cmd/threads/{threadId}/handback", static c => TakeoverAsync(c, takeOver: false), WorkspaceRole.Collaborator);
        Command(endpoints, "/cmd/threads/{threadId}/compact", CompactAsync, WorkspaceRole.Collaborator);
        Command(endpoints, "/cmd/threads/{threadId}/settle", SettleThreadAsync, WorkspaceRole.Collaborator);
    }

    private static void MapLiveChatCommands(IEndpointRouteBuilder endpoints)
    {
        const WorkspaceRole write = WorkspaceRole.Collaborator;
        Command(endpoints, "/cmd/projects", CreateAsync, write);
        Command(endpoints, "/cmd/projects/{slug}/threads", CreateAsync, write);
        foreach (string action in (string[])["steer", "interrupt", "cancel", "queue", "promote"])
            Command(endpoints, "/cmd/threads/{threadId}/" + action, c => LiveThreadActionAsync(c, action), write);
        Command(endpoints, "/cmd/threads/{threadId}/queue/{messageId}/promote", c => LiveThreadActionAsync(c, "promote"), write);
        Command(endpoints, "/cmd/threads/{threadId}/swarm/cancel", c => LiveControlAsync(c, "cancel"), write);
    }

    private static async ValueTask<CommandReply> PostMessageAsync(CommandContext c)
    {
        if (!ThreadId.TryParse(c.Route("threadId"), out ThreadId thread))
            return CommandReply.NotFound;

        string mode = c.Input.Get("mode")?.Trim().ToLowerInvariant() ?? "send";
        if (mode is not ("queue" or "queued" or "send" or "steer" or "aside" or "interrupt"))
            return CommandReply.Error(400, "bad_mode");
        if (c.Live is not null)
            return await LiveMessageAsync(c, thread, mode).ConfigureAwait(false);
        // Interrupting needs a turn runtime that can stop a running turn; only the demo reply loop is cancellable here.
        if (mode == "interrupt" && !c.IsDemo)
            return CommandReply.Error(StatusCodes.Status503ServiceUnavailable, "interrupt_unavailable");
        string text = c.Input.Get("text")?.Trim() ?? string.Empty;
        if (text.Length > MaxMessageChars)
            return CommandReply.Error(413, "message_too_long");
        if (c.Mutator is not { } mutator)
            return CommandReply.Unavailable;
        if (await FindThreadProjectAsync(c, thread).ConfigureAwait(false) is not { } project)
            return CommandReply.NotFound;

        if (await ResolveAttachmentsAsync(c, thread).ConfigureAwait(false) is not { } attachments)
            return CommandReply.Error(400, "invalid_attachment");
        bool aside = mode == "aside" || c.Input.GetBool("aside") == true;
        string? messageId = c.ClientCommandId ?? c.Input.Get("messageId");
        if (IsQueued(c.Input))
        {
            if (text.Length == 0 && attachments.Count == 0)
                return CommandReply.Error(400, "empty_message");
            messageId ??= Guid.CreateVersion7().ToString("N", CultureInfo.InvariantCulture);
            if (messageId.Length is 0 or > MaxClientCommandIdLength)
                return CommandReply.Error(400, "bad_message_id");
            return c.Demo.TryQueue(c.WorkspaceId, c.UserId, thread, messageId, new(text, aside, attachments)) switch
            {
                NoeDemoState.QueueResult.Queued => c.Commit(CommandReply.Accepted(bodyJson: Json(w =>
                {
                    w.WriteString("status", "queued");
                    w.WriteString("clientCommandId", messageId);
                    w.WriteString("expiresAt", c.Services.GetRequiredService<TimeProvider>().GetUtcNow().Add(NoeDemoState.QueuedDraftTtl));
                }))),
                NoeDemoState.QueueResult.Duplicate => CommandReply.Error(409, "queue_conflict"),
                _ => CommandReply.Error(StatusCodes.Status429TooManyRequests, "queue_full"),
            };
        }

        string? promote = c.Input.Get("promoteFromCommandId") ?? c.Input.Get("queuedId") ?? c.Input.Get("messageId");
        if ((promote ?? messageId) is { } from)
        {
            var draft = c.Demo.TakeQueued(c.WorkspaceId, c.UserId, thread, from);
            if (draft is null && promote is not null)
                return CommandReply.Error(409, "not_queued");
            if (draft is not null)
            {
                if (text.Length == 0)
                    text = draft.Text;
                if (attachments.Count == 0)
                    attachments = draft.Attachments;
                aside |= draft.Aside;
            }
        }
        if (text.Length == 0 && attachments.Count == 0)
            return CommandReply.Error(400, "empty_message");

        bool interrupted = mode == "interrupt" && c.Demo.InterruptReply(c.WorkspaceId, thread);

        // The seeded message contract has only Markdown. Persist validated content addresses alongside the names.
        foreach (var attachment in attachments)
            text += $"\n\nAttachment: {WebUtility.HtmlEncode(attachment.Name)} (sha256:{attachment.Digest})";
        MessageBlockProjection block = mutator.AppendMessage(project.ProjectId, thread, "user", c.Viewer.DisplayName, text, aside);
        var payload = new MessageCreatedPayload(
            thread.Value,
            block.BlockId,
            block.Seq,
            block.AuthorRole,
            block.AuthorLabel,
            block.ContentMarkdown,
            block.CreatedAt,
            project.Slug,
            IsAside: block.IsAside,
            ClientCommandId: c.ClientCommandId);
        CommandReply reply = new(StatusCodes.Status202Accepted, Json(w =>
        {
            w.WriteString("blockId", block.BlockId);
            w.WriteNumber("seq", block.Seq);
            if (c.ClientCommandId is { } id)
                w.WriteString("clientCommandId", id);
            if (mode == "interrupt")
                w.WriteBoolean("interrupted", interrupted);
        }));

        // The message is appended: commit before publishing so a failed or cancelled publication never re-appends it.
        reply = await c.PublishCommittedAsync(reply, async ct =>
        {
            await c.Publisher.PublishAsync(NoeStreamKinds.MessageCreated, payload, NoeStreamingJsonContext.Default.MessageCreatedPayload,
                c.WorkspaceId, project.ProjectId, thread, ct: ct).ConfigureAwait(false);
        }).ConfigureAwait(false);

        if (!aside && c.Services.GetRequiredService<IOptions<NoeWebStreamingOptions>>().Value.DemoBotReplies)
            StartDemoReply(c, mutator, project, thread);

        return reply;
    }

    /// <summary>Discards one queued draft (the composer's discard button); idempotent for an already-gone draft.</summary>
    private static async ValueTask<CommandReply> DiscardQueuedAsync(CommandContext c)
    {
        string? messageId = c.Route("messageId");
        if (!ThreadId.TryParse(c.Route("threadId"), out ThreadId thread) || messageId is not { Length: > 0 and <= MaxClientCommandIdLength }
            || await FindThreadProjectAsync(c, thread).ConfigureAwait(false) is null)
        {
            return CommandReply.NotFound;
        }

        bool removed = c.Live?.Discard(c.Viewer, thread.Value, messageId) ?? c.Demo.CancelQueued(c.WorkspaceId, c.UserId, thread, messageId);
        return c.Commit(CommandReply.Accepted(bodyJson: Json(w =>
        {
            w.WriteString("status", removed ? "discarded" : "absent");
            w.WriteString("clientCommandId", messageId);
        })));
    }

    private static bool IsQueued(CommandInput input) => input.Get("mode")?.Trim().ToLowerInvariant() is "queued" or "queue";

    private static async ValueTask<IReadOnlyList<NoeDemoState.Attachment>?> ResolveAttachmentsAsync(CommandContext c, ThreadId thread)
    {
        if (!c.Input.TryGetProperty("attachments", out var items))
            return c.Input.Get("attachments") is null ? [] : null;
        if (items.ValueKind != JsonValueKind.Array || items.GetArrayLength() > 16)
            return null;

        List<NoeDemoState.Attachment> attachments = [];
        foreach (JsonElement item in items.EnumerateArray())
        {
            if (item.ValueKind != JsonValueKind.Object)
                return null;
            string? Field(string key) => item.TryGetProperty(key, out var field) && field.ValueKind == JsonValueKind.String
                ? field.GetString() : null;
            string? id = Field("attachmentId") ?? Field("id");
            string? digest = Field("sha256") ?? Field("digest");
            if (id is null && Sha256Digest.TryParse(digest, out var parsed))
                id = "att-" + parsed.Value[..24];
            if (id is null || Field("name") is not { } name
                || c.Demo.FindUpload(c.WorkspaceId, c.UserId, thread, id, name, c.Services.GetService<AttachmentCasStore>()?.CasRootPath) is not { } upload
                || (digest is not null && digest != upload.Digest)
                || (Field("id") is { } alias && alias != id))
                return null;

            if (c.Services.GetService<AttachmentCasStore>() is { } store)
            {
                if (!(await store.VerifyIntegrityAsync(new Sha256Digest(upload.Digest), c.Ct).ConfigureAwait(false)).IsValid)
                    return null;
            }
            else if (!c.IsDemo || !c.Demo.HasDemoContent(upload.Digest))
                return null;
            attachments.Add(upload);
        }
        return attachments;
    }

    private static async ValueTask<CommandReply> TypingAsync(CommandContext c)
    {
        if (!ThreadId.TryParse(c.Route("threadId"), out ThreadId thread)
            || await FindThreadProjectAsync(c, thread).ConfigureAwait(false) is not { } project)
        {
            return CommandReply.NotFound;
        }

        var payload = new TypingPayload(thread.Value, c.UserId.Value, c.Viewer.DisplayName, c.Input.GetBool("typing") ?? true, c.Input.GetBool("aside") ?? false);
        if (c.Live is not null && c.Services.GetService<SqliteEventStream>() is { } stream)
        {
            var now = c.Services.GetRequiredService<TimeProvider>().GetUtcNow();
            await stream.UpdatePresenceAsync(new PresenceEntry(c.WorkspaceId, c.UserId, c.Actor.SessionId?.Value ?? c.UserId.Value,
                payload.Typing ? PresenceState.Typing : PresenceState.Online, now, project.ProjectId, thread,
                payload.Typing ? now.AddSeconds(6) : null), c.Ct).ConfigureAwait(false);
        }
        await c.Publisher.PublishAsync(NoeStreamKinds.Typing, payload, NoeStreamingJsonContext.Default.TypingPayload,
            c.WorkspaceId, project.ProjectId, thread, ct: c.Ct).ConfigureAwait(false);
        return new CommandReply(StatusCodes.Status204NoContent);
    }

    private static async ValueTask<CommandReply> TakeoverAsync(CommandContext c, bool takeOver)
    {
        if (c.Live is not null)
            return await LiveControlAsync(c, takeOver ? "takeover" : "handback").ConfigureAwait(false);
        // Takeover is simulated in-process; without a turn runtime that honours it, claiming success would be a lie.
        if (!c.IsDemo)
            return CommandReply.Error(StatusCodes.Status503ServiceUnavailable, "takeover_unavailable");
        if (!ThreadId.TryParse(c.Route("threadId"), out ThreadId thread)
            || await FindThreadProjectAsync(c, thread).ConfigureAwait(false) is not { } project)
        {
            return CommandReply.NotFound;
        }

        c.Demo.SetTakeover(thread, c.UserId, takeOver);
        var payload = new SwarmStatusPayload(ThreadId: thread.Value, Status: takeOver ? "taken-over" : "bot");
        return await c.PublishCommittedAsync(CommandReply.Accepted(), async ct =>
            await c.Publisher.PublishAsync(NoeStreamKinds.Status, payload, NoeStreamingJsonContext.Default.SwarmStatusPayload,
                c.WorkspaceId, project.ProjectId, thread, ct: ct).ConfigureAwait(false)).ConfigureAwait(false);
    }

    private static async ValueTask<CommandReply> CompactAsync(CommandContext c)
    {
        if (c.Live is not null)
            return await LiveControlAsync(c, "compact").ConfigureAwait(false);
        // Only the demo simulates compaction (a status flash); a real host has no compactor wired to this command.
        if (!c.IsDemo)
            return CommandReply.Error(StatusCodes.Status503ServiceUnavailable, "compact_unavailable");
        if (!ThreadId.TryParse(c.Route("threadId"), out ThreadId thread)
            || await FindThreadProjectAsync(c, thread).ConfigureAwait(false) is not { } project)
        {
            return CommandReply.NotFound;
        }

        var payload = new SwarmStatusPayload(ThreadId: thread.Value, Status: "compacting");
        await c.Publisher.PublishAsync(NoeStreamKinds.Status, payload, NoeStreamingJsonContext.Default.SwarmStatusPayload,
            c.WorkspaceId, project.ProjectId, thread, ct: c.Ct).ConfigureAwait(false);
        return CommandReply.Accepted();
    }

    /// <summary>
    /// <c>POST /cmd/threads/{threadId}/settle</c>: moves a thread of the viewer's workspace to the settled list. The demo
    /// acknowledges it on the stream (202); a host without a thread lifecycle service answers 503.
    /// </summary>
    private static async ValueTask<CommandReply> SettleThreadAsync(CommandContext c)
    {
        if (c.Live is not null)
            return await LiveControlAsync(c, "settle").ConfigureAwait(false);
        if (!ThreadId.TryParse(c.Route("threadId"), out ThreadId thread))
            return CommandReply.NotFound;
        if (!c.IsDemo)
            return CommandReply.Unavailable;
        if (await FindThreadProjectAsync(c, thread).ConfigureAwait(false) is not { } project)
            return CommandReply.NotFound;

        string json = Json(w =>
        {
            w.WriteString("action", "thread.settle");
            w.WriteString("threadId", thread.Value);
            w.WriteString("projectSlug", project.Slug);
        });
        return await c.PublishCommittedAsync(
                CommandReply.Accepted(bodyJson: Json(static w => w.WriteString("status", "simulated"))),
                async ct => await c.PublishAsync("thread.settle", json, ct, project.ProjectId, thread).ConfigureAwait(false))
            .ConfigureAwait(false);
    }

    /// <summary>Demo-only canned Project Bot reply, streamed through the coalescers like a real turn.</summary>
    private static void StartDemoReply(CommandContext c, ISeededDemoMutator mutator, ProjectBotSummary project, ThreadId thread)
    {
        NoeStreamPublisher publisher = c.Publisher;
        TimeProvider time = c.Services.GetRequiredService<TimeProvider>();
        ILogger logger = c.Services.GetRequiredService<ILoggerFactory>().CreateLogger(typeof(NoeAppEndpoints).FullName!);
        WorkspaceId workspace = c.WorkspaceId;

        NoeDemoState demo = c.Demo;
        CancellationTokenSource running = demo.BeginReply(workspace, thread, publisher.ShutdownToken);

        _ = Task.Run(async () =>
        {
            CancellationToken ct = running.Token;
            string? blockId = null;
            var streamed = new StringBuilder();
            try
            {
                const string Reply = "On it. I'll work through this in the sandbox and post the proof of work here when it verifies.";
                MessageBlockProjection block = mutator.AppendMessage(project.ProjectId, thread, "assistant", project.Name, Reply);
                blockId = block.BlockId;
                await publisher.PublishAsync(
                    NoeStreamKinds.MessageCreated,
                    new MessageCreatedPayload(thread.Value, block.BlockId, block.Seq, "assistant", project.Name, null, block.CreatedAt,
                        project.Slug, IsStreaming: true, AccentHex: project.AccentColor),
                    NoeStreamingJsonContext.Default.MessageCreatedPayload,
                    workspace, project.ProjectId, thread, ct: ct).ConfigureAwait(false);

                foreach (string word in Reply.Split(' '))
                {
                    publisher.AppendDelta(workspace, project.ProjectId, thread, block.BlockId, word + " ");
                    streamed.Append(word).Append(' ');
                    await Task.Delay(TimeSpan.FromMilliseconds(25), time, ct).ConfigureAwait(false);
                }

                await publisher.FinalizeBlockAsync(workspace, project.ProjectId, thread, block.BlockId, Reply, ct).ConfigureAwait(false);
                await publisher.CompleteTurnAsync(workspace, project.ProjectId, thread, ct: ct).ConfigureAwait(false);
            }
            catch (OperationCanceledException) when (!publisher.ShutdownToken.IsCancellationRequested)
            {
                // Interrupted by a newer message: close the partial block and the turn so viewers stop streaming.
                try
                {
                    CancellationToken shutdown = publisher.ShutdownToken;
                    if (blockId is not null)
                    {
                        await publisher.FinalizeBlockAsync(workspace, project.ProjectId, thread, blockId,
                            streamed.ToString().TrimEnd() + " — interrupted", shutdown).ConfigureAwait(false);
                    }
                    await publisher.CompleteTurnAsync(workspace, project.ProjectId, thread, ct: shutdown).ConfigureAwait(false);
                }
                catch (Exception ex) when (ex is OperationCanceledException or InvalidOperationException or KeyNotFoundException or IOException)
                {
                    logger.LogDebug(ex, "Closing the interrupted demo reply for thread {ThreadId} failed.", thread.Value);
                }
            }
            catch (OperationCanceledException)
            {
                // Host shutting down.
            }
            catch (Exception ex) when (ex is InvalidOperationException or KeyNotFoundException or IOException)
            {
                logger.LogWarning(ex, "Demo reply for thread {ThreadId} failed.", thread.Value);
            }
            finally
            {
                demo.EndReply(workspace, thread, running);
            }
        });
    }

    private static async ValueTask<CommandReply> CreateAsync(CommandContext c)
    {
        var live = c.Live ?? throw new KeyNotFoundException();
        if (!c.Actor.IsInstanceAdmin && !string.IsNullOrWhiteSpace(c.Input.Get("repoPath")))
            return CommandReply.Error(403, "instance_admin_required");
        string fingerprint = RequestFingerprint(c.Http.Request, c.Input);
        var t = c.Route("slug") is { } slug
            ? live.CreateThread(c.Viewer, slug, c.Input.Get("title"), c.ClientCommandId, fingerprint)
            : live.CreateProject(c.Viewer, c.Input.Get("name"), c.Input.Get("slug"), c.Input.Get("repoPath"), c.Input.Get("accent"), c.ClientCommandId, fingerprint);
        string url = "/p/" + t.Slug + (t.Kind == ThreadKind.Bot ? "" : "/t/" + t.Id.Value);
        string json = Json(w =>
        {
            w.WriteBoolean("ok", true);
            w.WriteString("projectSlug", t.Slug);
            w.WriteString("projectId", t.Project.Value);
            w.WriteString("threadId", t.Id.Value);
            w.WriteString("redirectUrl", url);
        });
        return await c.PublishCommittedAsync(new(201, json), async ct =>
            await c.PublishAsync(t.Kind == ThreadKind.Bot ? "project.created" : "thread.created", json, ct).ConfigureAwait(false)).ConfigureAwait(false);
    }

    private static ValueTask<CommandReply> LiveThreadActionAsync(CommandContext c, string action) =>
        !ThreadId.TryParse(c.Route("threadId"), out var thread) ? ValueTask.FromResult(CommandReply.NotFound)
        : action is "cancel" or "interrupt" ? LiveControlAsync(c, action)
        : LiveMessageAsync(c, thread, action == "promote" ? "send" : action);

    private static LiveTurnOptions ReadTurnOptions(CommandInput input)
    {
        string[]? ids = null;
        if (input.TryGetProperty("voiceSnippetIds", out var snippets))
        {
            if (snippets.ValueKind != JsonValueKind.Array) throw new LiveCommandException("invalid_voice_snippet");
            ids = snippets.EnumerateArray().Select(id => id.ValueKind == JsonValueKind.String
                ? id.GetString()! : throw new LiveCommandException("invalid_voice_snippet")).ToArray();
        }
        string? Selection(string name) => string.IsNullOrWhiteSpace(input.Get(name)) ? null :
            LiveWorkspaceMutator.Required(input.Get(name), name, 512);
        return new(Selection("providerId"), Selection("modelId"), ids, input.GetBool("autoTriage"), VoiceTier: Selection("voiceTier"),
            ReasoningEffort: LiveTurnOptions.Effort(input.Get("reasoningEffort")),
            InteractionMode: LiveTurnOptions.Mode(input.Get("interactionMode")));
    }

    [GeneratedRegex(@"^(?:[-*+•]|\d+[.)])\s+")]
    private static partial Regex StepMarker();

    [GeneratedRegex(@"^(?:please\s+)?(?:add|build|change|check|create|debug|delete|deploy|document|drop|fix|implement|investigate|merge|migrate|push|refactor|release|remove|research|review|rotate|run|test|update|verify|write|corrija|crie|adicione|implemente|revise|teste|atualize)\b",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex TaskVerb();

    // Keep conversation, standing instructions and already checked items out of worker assignments.
    private static string? MissionPrompt(string prompt, bool? autoTriage)
    {
        if (autoTriage == false || prompt.Length == 0) return null;
        if (autoTriage == true) return prompt;
        List<string> steps = [];
        string? heading = null;
        bool fenced = false;
        foreach (var line in prompt.Split(['\r', '\n', ';'], StringSplitOptions.TrimEntries | StringSplitOptions.RemoveEmptyEntries))
        {
            if (line.StartsWith("~~~") || line.StartsWith("```")) { fenced = !fenced; continue; }
            if (fenced || line.StartsWith('>') || line.EndsWith('?')) continue;
            var marker = StepMarker().Match(line);
            string task = line[marker.Length..].Trim();
            if (task.StartsWith("[x]", StringComparison.OrdinalIgnoreCase)) continue;
            bool checkbox = task.StartsWith("[ ]", StringComparison.Ordinal);
            if (checkbox) task = task[3..].Trim();
            if (task.Length == 0 || !RuleIntentDetector.Scan(task).IsEmpty) continue;
            if (steps.Count == 0 && line.EndsWith(':')) { heading = line; continue; }
            if (marker.Success || checkbox || TaskVerb().IsMatch(task)) steps.Add(task);
        }
        if (steps.Count == 0) return null;
        if (heading is not null) steps.Insert(0, heading);
        return string.Join('\n', steps);
    }

    private static async Task<string?> CaptureAsync(CommandContext c, LiveWorkspaceMutator.Posted posted, CancellationToken ct)
    {
        var t = posted.Thread;
        string? json = null;
        try
        {
            var capture = await c.Services.GetRequiredService<INoeBotIntelligenceService>()
                .InspectAndCaptureFromMessageAsync(c.Viewer, t.Project, posted.Prompt, ct).ConfigureAwait(false);
            if (!capture.HasCaptures) return null;
            json = JsonSerializer.Serialize(new
            {
                projectId = t.Project.Value, threadId = t.Id.Value, blockId = posted.BlockId,
                capturedRules = capture.CapturedRules.Select(r => new { ruleId = r.RuleId, ruleText = r.RuleText, triggerPhrase = r.TriggerPhrase }),
                createdRoutines = capture.CreatedRoutines.Select(r => new { routineId = r.RoutineId, name = r.Name }),
                createdSkills = capture.CreatedSkills.Select(s => new { skillId = s.SkillId, name = s.Name, slug = s.Slug })
            });
            c.Live!.SaveCaptures(posted.BlockId, json);
            if (c.Services.GetService<INoeRealtimeBroker>() is { } broker)
                await broker.PublishLocalAsync(new(0, "bot.soul.captured", t.Workspace, t.Project, t.Id, json, posted.At), ct).ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is not OutOfMemoryException && !ct.IsCancellationRequested)
        {
            c.Services.GetRequiredService<ILogger<LiveWorkspaceMutator>>().LogWarning(ex,
                "Bot capture or notification failed for block {Block}", posted.BlockId);
        }
        return json;
    }

    private static async ValueTask<CommandReply> LiveMessageAsync(CommandContext c, ThreadId thread, string mode)
    {
        var live = c.Live ?? throw new KeyNotFoundException();
        string text = (c.Input.Get("text") ?? c.Input.Get("markdown") ?? c.Input.Get("content") ?? "").Trim();
        if (text.Length > MaxMessageChars) return CommandReply.Error(413, "message_too_long");
        if (await ResolveAttachmentsAsync(c, thread).ConfigureAwait(false) is not { } attachments) return CommandReply.Error(400, "invalid_attachment");
        bool queue = mode is "queue" or "queued";
        bool aside = mode == "aside" || c.Input.GetBool("aside") == true;
        var options = ReadTurnOptions(c.Input);
        if (mode == "interrupt" && text.Length == 0 && attachments.Count == 0 && options.VoiceSnippetIds is not { Length: > 0 })
            return await LiveControlAsync(c, mode).ConfigureAwait(false);
        string? promote = c.Route("messageId") ?? c.Input.Get("promoteFromCommandId") ?? c.Input.Get("queuedId") ?? c.Input.Get("messageId");
        string? command = c.ClientCommandId ?? (queue ? promote ?? Guid.CreateVersion7().ToString("N", CultureInfo.InvariantCulture) : null);
        if (command is { Length: > MaxClientCommandIdLength }) return CommandReply.Error(400, "bad_message_id");
        var dispatch = c.Services.GetRequiredService<LiveDispatch>();
        bool configured = !queue && !aside && await dispatch.ConfiguredAsync(c.Viewer.WorkspaceId, c.Ct).ConfigureAwait(false);
        var posted = live.Post(c.Viewer, thread.Value, command, RequestFingerprint(c.Http.Request, c.Input), mode, text, aside,
            queue ? null : promote, attachments, configured, options);
        var t = posted.Thread;
        var shutdown = c.Publisher.ShutdownToken;
        bool botTurn = posted.Fresh && !queue && !posted.Aside && t.Holder is null && t.Kind == ThreadKind.Bot;
        string? captures = botTurn ? await CaptureAsync(c, posted, shutdown).ConfigureAwait(false) : posted.Captures;
        var reply = c.Commit(new(202, Json(w =>
        {
            w.WriteBoolean("ok", true);
            w.WriteString("blockId", posted.BlockId);
            w.WriteNumber("seq", posted.Seq);
            if (command is not null) w.WriteString("clientCommandId", command);
            w.WriteString("status", queue ? "queued" : "sent");
            if (captures is not null)
            {
                using var doc = JsonDocument.Parse(captures);
                foreach (var field in doc.RootElement.EnumerateObject())
                    if (field.Value.ValueKind == JsonValueKind.Array) field.WriteTo(w);
            }
            else if (t.Kind == ThreadKind.Bot) { w.WriteStartArray("capturedRules"); w.WriteEndArray(); }
        })));
        if (queue || !posted.Fresh) return reply;
        await c.PublishCommittedAsync(reply, ct => LiveTranscriptRecorder.PublishMessageAsync(c.Publisher, t,
            new(thread.Value, posted.BlockId, posted.Seq, "user", c.Viewer.DisplayName, posted.Text, posted.At, t.Slug,
                IsAside: posted.Aside, ClientCommandId: command), ct, posted.Aside ? c.UserId : null)).ConfigureAwait(false);
        if (posted.Aside || t.Holder is not null) return reply;
        // The running turn reads a steer itself. A worker for it would do the same work a second time.
        if (botTurn && mode != "steer" && MissionPrompt(posted.Prompt, posted.AutoTriage) is { } mission)
        {
            try
            {
                if (configured && c.Services.GetRequiredService<INoeWorkboardService>() is WorkboardOrchestrationService workboard)
                    await workboard.EnsureChatMissionAsync(c.Viewer, t.Project, thread, posted.BlockId, mission, shutdown, autoSpawn: true).ConfigureAwait(false);
                else
                    await c.Services.GetRequiredService<INoeWorkboardService>().TriageBrainDumpAsync(c.Viewer, t.Project, mission, shutdown).ConfigureAwait(false);
            }
            catch (Exception ex) when (ex is not OutOfMemoryException && !shutdown.IsCancellationRequested)
            {
                c.Services.GetRequiredService<ILogger<LiveWorkspaceMutator>>().LogWarning(ex,
                    "Triage failed for block {Block}", posted.BlockId);
            }
        }
        if (configured)
            await dispatch.SubmitAsync(thread.Value, posted.BlockId, shutdown).ConfigureAwait(false);
        else
            await c.Services.GetRequiredService<LiveTranscriptRecorder>().NoticeAsync(thread.Value,
                "Your message is saved. No chat provider is configured. Add a provider API key in Settings → Vault or sign in to a supported CLI on the host, then send a new message.", shutdown).ConfigureAwait(false);
        return reply;
    }

    private static async ValueTask<CommandReply> LiveControlAsync(CommandContext c, string action)
    {
        string id = c.Route("threadId") ?? throw new KeyNotFoundException();
        var gate = c.Services.GetRequiredService<LiveDispatch>().Gate(id);
        await gate.WaitAsync(c.Ct).ConfigureAwait(false);
        try
        {
            return await ControlLockedAsync(c, action, id).ConfigureAwait(false);
        }
        finally { gate.Release(); }
    }

    private static async ValueTask<CommandReply> ControlLockedAsync(CommandContext c, string action, string id)
    {
        LiveThread t;
        using (var db = c.Store.OpenRead())
            t = LiveWorkspaceMutator.RequireThread(db, c.Viewer, id);
        if (t.Holder is not null && t.Holder != c.UserId.Value && c.Viewer.Role != WorkspaceRole.Owner)
            return CommandReply.Error(409, "taken_over");
        if (action == "takeover")
        {
            // A provider may be running before its first delta changes the projected status.
            var dispatcher = c.Services.GetService<INoeLiveChatDispatcher>();
            if (dispatcher is not null && await LiveDispatch.ReadyAsync(dispatcher, t.Workspace, c.Ct).ConfigureAwait(false))
            {
                if (!await dispatcher.ControlThreadAsync(new(c.Viewer.WorkspaceId, c.UserId), id, "interrupt", null, c.Ct).ConfigureAwait(false))
                {
                    using var recheck = c.Store.OpenRead();
                    if (LiveWorkspaceMutator.RequireThread(recheck, c.Viewer, id).Status == ThreadStatus.Working)
                        return CommandReply.Error(409, "control_unavailable");
                }
            }
            else if (t.Status == ThreadStatus.Working)
                return CommandReply.Error(409, "provider_unconfigured");
        }
        else if (action is "interrupt" or "cancel" or "compact")
        {
            if (c.Services.GetService<INoeLiveChatDispatcher>() is not { } dispatcher ||
                !await LiveDispatch.ReadyAsync(dispatcher, t.Workspace, c.Ct).ConfigureAwait(false))
                return CommandReply.Error(409, "provider_unconfigured");
            if (!await dispatcher.ControlThreadAsync(new(c.Viewer.WorkspaceId, c.UserId), id, action, null, c.Ct).ConfigureAwait(false))
                return CommandReply.Error(409, "control_unavailable");
        }
        // Interrupt can itself cause recorder callbacks. Drain them before committing, flush any
        // buffered deltas, and finalize interrupted streaming blocks before publishing takeover.
        var recorder = c.Services.GetRequiredService<LiveTranscriptRecorder>();
        var recorderGate = recorder.Gate(id);
        await recorderGate.WaitAsync(c.Ct).ConfigureAwait(false);
        try
        {
            recorder.FlushAndClearThreadLocked(id);
            var interrupted = c.Live!.ChangeThread(c.Viewer, id, action);
            // Messages from other bots wait while a person holds the thread.
            c.Services.GetService<LiveWorkerResumeService>()?.Signal();
            if (action is "takeover" or "handback") c.Demo.SetTakeover(t.Id, c.UserId, action == "takeover");
            return await c.PublishCommittedAsync(CommandReply.Accepted(bodyJson: Json(w => w.WriteString("action", action))), async ct =>
            {
                foreach (var block in interrupted)
                    await c.Publisher.FinalizeBlockAsync(t.Workspace, t.Project, t.Id, block.Id, block.Text, ct).ConfigureAwait(false);
                await LiveTranscriptRecorder.StatusAsync(c.Publisher, t, action, ct).ConfigureAwait(false);
            }).ConfigureAwait(false);
        }
        finally { recorderGate.Release(); }
    }
}
