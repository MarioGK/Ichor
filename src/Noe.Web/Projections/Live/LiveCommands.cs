using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.Extensions.Logging;
using Noe.Abstractions.Ui;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.DependencyInjection;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Projections.Live;
using Noe.Web.Sse;
using Noe.Web.Streaming;

namespace Noe.Web.Endpoints;

public static partial class NoeAppEndpoints
{
    private static void MapLiveCommands(IEndpointRouteBuilder endpoints)
    {
        const WorkspaceRole write = WorkspaceRole.Collaborator;
        Command(endpoints, "/cmd/projects", CreateAsync, write);
        Command(endpoints, "/cmd/projects/{slug}/threads", CreateAsync, write);
        Command(endpoints, "/cmd/needs-you", CreateRequestAsync, write);
        Command(endpoints, "/cmd/needs-you/create", CreateRequestAsync, write);
        Command(endpoints, "/cmd/shares/create", ShareCreateAsync, write);
        Command(endpoints, "/cmd/shares/revoke", ShareRevokeAsync);
        Command(endpoints, "/cmd/shares/{snapshotId}/revoke", ShareRevokeAsync);
        foreach (string action in (string[])["steer", "interrupt", "cancel", "queue", "promote"])
            Command(endpoints, "/cmd/threads/{threadId}/" + action, c => LiveThreadActionAsync(c, action), write);
        Command(endpoints, "/cmd/threads/{threadId}/queue/{messageId}/promote", c => LiveThreadActionAsync(c, "promote"), write);
        Command(endpoints, "/cmd/threads/{threadId}/swarm/cancel", c => LiveControlAsync(c, "cancel"), write);
        Command(endpoints, "/cmd/drive/{slug}/create", c => DocumentAsync(c, "create"));
        Command(endpoints, "/cmd/drive/{slug}/proposals", c => DocumentAsync(c, "propose"), write);
        foreach (string action in (string[])["approve", "reject"])
            Command(endpoints, "/cmd/drive/{slug}/proposals/{proposalId}/" + action, c => DocumentAsync(c, action));
        Command(endpoints, "/cmd/library/{slug}/create", c => DocumentAsync(c, "page"), write);
        Command(endpoints, "/cmd/library/{slug}/save", c => DocumentAsync(c, "update"), write);
        foreach (string action in (string[])["update", "pin", "share"])
            Command(endpoints, "/cmd/library/{slug}/{pageId}/" + action, c => DocumentAsync(c, action), write);
        foreach (string path in (string[])["members/invite","members/{memberId}/role","members/{memberId}/remove",
            "workspace/members/{memberId}/role","workspace/members/{memberId}/remove","workspace/invites/{inviteId}/revoke",
            "workspace/settings/drive-approval","settings/general","settings/drive-approval","policy/auto-merge/toggle",
            "policy/save","mcp/add","mcp/import","mcp/{serverId}/sync","mcp/{serverId}/remove","mcp/{serverId}/auth",
            "skills/add","skills/sync","skills/{skillId}/approve","skills/{skillId}/remove",
            "events/handlers/{handlerId}/enable","events/handlers/{handlerId}/disable","events/handlers/{handlerId}/approve"])
            Command(endpoints, "/cmd/" + path, c => LiveActionAsync(c, path));
        Command(endpoints, "/cmd/sessions/{sessionId}/revoke", RevokeSessionAsync, WorkspaceRole.Viewer);
        Command(endpoints, "/cmd/settings/sessions/{sessionId}/revoke", RevokeSessionAsync, WorkspaceRole.Viewer);
        endpoints.MapGet("/api/events", ListEventsAsync);
        endpoints.MapGet("/api/doctor", ReportReadinessAsync);
    }

    private static async Task ReportReadinessAsync(HttpContext context)
    {
        if (await ResolveAccessAsync(context) is not { } access) return;
        if (access.Actor.WorkspaceRole != WorkspaceRole.Owner)
        {
            context.Response.StatusCode = StatusCodes.Status403Forbidden;
            return;
        }
        var report = await context.RequestServices.GetRequiredService<INoeRuntimeReadinessProvider>().CheckAsync(context.RequestAborted);
        context.Response.Headers.CacheControl = "no-store";
        await context.Response.WriteAsJsonAsync(report, context.RequestAborted);
    }

    private static async Task SearchAsync(HttpContext context)
    {
        if (await ResolveAccessAsync(context) is not { } access) return;
        var items = await context.RequestServices.GetRequiredService<Noe.Abstractions.Ui.INoeProjectionReader>()
            .SearchCommandPaletteAsync(access.WorkspaceId, Truncate(context.Request.Query["q"], 200) ?? "", 50, context.RequestAborted);
        context.Response.Headers.CacheControl = "no-store";
        await context.Response.WriteAsJsonAsync(new { items }, context.RequestAborted);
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
            await c.PublishAsync(t.Kind == ThreadKind.Bot ? "project.created" : "thread.created", json, ct));
    }

    private static async ValueTask<ProjectBotSummary?> LiveProjectAsync(CommandContext c, FindingId? finding = null)
    {
        var projects = (await c.Reader.GetSidebarAsync(c.WorkspaceId, c.Ct)).Projects;
        string? slug = c.Route("slug") ?? c.Input.Get("projectSlug") ?? c.Input.Get("project") ?? c.Query("projectSlug") ?? c.Query("project");
        string? id = c.Input.Get("projectId") ?? c.Query("projectId");
        if (c.Input.Get("threadId") is { } tid)
        {
            using var db = c.Store.Open();
            var t = db.Thread(tid, c.WorkspaceId);
            if (t is null || id is not null && t.Project.Value != id) return null;
            id = t.Project.Value;
        }
        if (finding is not null)
        {
            using var db = c.Store.Open();
            if (db.Has("review_findings") && db.Has("verification_rounds") &&
                db.Text("""
                    SELECT v.project_id FROM review_findings f JOIN verification_rounds v USING(round_key)
                    WHERE f.finding_id=$0
                    """, finding.Value.Value) is { } project)
            {
                if (id is not null && id != project) return null;
                id = project;
            }
        }
        if (id is null && slug is null)
        {
            var route = RouteFromReferer(c.Http.Request);
            slug = route?.ProjectSlug ?? route?.Get("project");
        }
        return id is null && slug is null ? projects.Count == 1 ? projects[0] : null
            : projects.FirstOrDefault(p => (id is null || p.ProjectId.Value == id) && (slug is null || slug == p.Slug));
    }

    private static async ValueTask<CommandReply> CreateRequestAsync(CommandContext c)
    {
        if (await LiveProjectAsync(c) is not { } project) return CommandReply.NotFound;
        if (!Enum.TryParse<NeedsYouKind>(c.Input.Get("kind") ?? "decision", true, out var kind) || !Enum.IsDefined(kind)
            || kind is NeedsYouKind.Secret or NeedsYouKind.OAuth) return CommandReply.Error(400, "invalid_kind");
        var id = c.Live!.CreateRequest(c.Viewer, project, c.Input.Get("threadId") ?? project.BotThreadId.Value, kind, c.Input.Get("title"),
            c.Input.Get("body") ?? c.Input.Get("summary"), c.Input.GetBool("urgent") == true || c.Input.Get("urgency") == "urgent");
        var item = (await c.Reader.GetSidebarAsync(c.WorkspaceId)).NeedsYou.Single(n => n.RequestId == id);
        return await c.PublishCommittedAsync(new(201, Json(w =>
        {
            w.WriteString("requestId", id.Value);
            w.WriteString("state", "open");
            w.WriteNumber("revision", item.Revision);
        }), true), ct => PublishNeedsYouAsync(c, item, ct));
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
                .InspectAndCaptureFromMessageAsync(c.Viewer, t.Project, posted.Prompt, ct);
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
                await broker.PublishLocalAsync(new(0, "bot.soul.captured", t.Workspace, t.Project, t.Id, json, posted.At), ct);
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
        if (await ResolveAttachmentsAsync(c, thread) is not { } attachments) return CommandReply.Error(400, "invalid_attachment");
        bool queue = mode is "queue" or "queued";
        bool aside = mode == "aside" || c.Input.GetBool("aside") == true;
        var options = ReadTurnOptions(c.Input);
        if (mode == "interrupt" && text.Length == 0 && attachments.Count == 0 && options.VoiceSnippetIds is not { Length: > 0 }) return await LiveControlAsync(c, mode);
        string? promote = c.Route("messageId") ?? c.Input.Get("promoteFromCommandId") ?? c.Input.Get("queuedId") ?? c.Input.Get("messageId");
        string? command = c.ClientCommandId ?? (queue ? promote ?? NoeConnectionIds.New() : null);
        if (command is { Length: > MaxClientCommandIdLength }) return CommandReply.Error(400, "bad_message_id");
        var dispatch = c.Services.GetRequiredService<LiveDispatch>();
        bool configured = !queue && !aside && await dispatch.ConfiguredAsync(c.Viewer.WorkspaceId, c.Ct);
        var posted = live.Post(c.Viewer, thread.Value, command, RequestFingerprint(c.Http.Request, c.Input), mode, text, aside,
            queue ? null : promote, attachments, configured, options);
        var t = posted.Thread;
        var shutdown = c.Publisher.ShutdownToken;
        bool botTurn = posted.Fresh && !queue && !posted.Aside && t.Holder is null && t.Kind == ThreadKind.Bot;
        string? captures = botTurn ? await CaptureAsync(c, posted, shutdown) : posted.Captures;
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
                IsAside: posted.Aside, ClientCommandId: command), ct, posted.Aside ? c.UserId : null));
        if (posted.Aside || t.Holder is not null) return reply;
        if (botTurn && MissionPrompt(posted.Prompt, posted.AutoTriage) is { } mission)
        {
            try
            {
                if (configured && c.Services.GetRequiredService<INoeWorkboardService>() is WorkboardOrchestrationService workboard)
                    await workboard.EnsureChatMissionAsync(c.Viewer, t.Project, thread, posted.BlockId, mission, shutdown, autoSpawn: true);
                else
                    await c.Services.GetRequiredService<INoeWorkboardService>().TriageBrainDumpAsync(c.Viewer, t.Project, mission, shutdown);
            }
            catch (Exception ex) when (ex is not OutOfMemoryException && !shutdown.IsCancellationRequested)
            {
                c.Services.GetRequiredService<ILogger<LiveWorkspaceMutator>>().LogWarning(ex,
                    "Triage failed for block {Block}", posted.BlockId);
            }
        }
        if (configured)
            await dispatch.SubmitAsync(thread.Value, posted.BlockId, shutdown);
        else
            await c.Services.GetRequiredService<LiveTranscriptRecorder>().NoticeAsync(thread.Value,
                "Your message is saved. No chat provider is configured. Add a provider API key in Settings → Vault or sign in to a supported CLI on the host, then send a new message.", shutdown);
        return reply;
    }

    private static async ValueTask<CommandReply> LiveControlAsync(CommandContext c, string action)
    {
        string id = c.Route("threadId") ?? throw new KeyNotFoundException();
        var gate = c.Services.GetRequiredService<LiveDispatch>().Gate(id);
        await gate.WaitAsync(c.Ct);
        try
        {
            return await ControlLockedAsync(c, action, id);
        }
        finally { gate.Release(); }
    }

    private static async ValueTask<CommandReply> ControlLockedAsync(CommandContext c, string action, string id)
    {
        using var db = c.Store.Open();
        var t = LiveWorkspaceMutator.RequireThread(db, c.Viewer, id);
        if (t.Holder is not null && t.Holder != c.UserId.Value && c.Viewer.Role != WorkspaceRole.Owner)
            return CommandReply.Error(409, "taken_over");
        if (action == "takeover")
        {
            // A provider may be running before its first delta changes the projected status.
            var dispatcher = c.Services.GetService<INoeLiveChatDispatcher>();
            if (dispatcher is not null && await LiveDispatch.ReadyAsync(dispatcher, t.Workspace, c.Ct))
            {
                if (!await dispatcher.ControlThreadAsync(new(c.Viewer.WorkspaceId, c.UserId), id, "interrupt", null, c.Ct)
                    && LiveWorkspaceMutator.RequireThread(db, c.Viewer, id).Status == ThreadStatus.Working)
                    return CommandReply.Error(409, "control_unavailable");
            }
            else if (t.Status == ThreadStatus.Working)
                return CommandReply.Error(409, "provider_unconfigured");
        }
        else if (action is "interrupt" or "cancel" or "compact")
        {
            if (c.Services.GetService<INoeLiveChatDispatcher>() is not { } dispatcher ||
                !await LiveDispatch.ReadyAsync(dispatcher, t.Workspace, c.Ct))
                return CommandReply.Error(409, "provider_unconfigured");
            if (!await dispatcher.ControlThreadAsync(new(c.Viewer.WorkspaceId, c.UserId), id, action, null, c.Ct))
                return CommandReply.Error(409, "control_unavailable");
        }
        // Interrupt can itself cause recorder callbacks. Drain them before committing, then
        // finalize any interrupted streaming blocks before publishing takeover to the browser.
        var recorderGate = c.Services.GetRequiredService<LiveTranscriptRecorder>().Gate(id);
        await recorderGate.WaitAsync(c.Ct);
        try
        {
            var interrupted = c.Live!.ChangeThread(c.Viewer, id, action);
            // Messages from other bots wait while a person holds the thread.
            c.Services.GetService<LiveWorkerResumeService>()?.Signal();
            if (action is "takeover" or "handback") c.Demo.SetTakeover(t.Id, c.UserId, action == "takeover");
            return await c.PublishCommittedAsync(CommandReply.Accepted(bodyJson: Json(w => w.WriteString("action", action))), async ct =>
            {
                foreach (var block in interrupted)
                    await c.Publisher.FinalizeBlockAsync(t.Workspace, t.Project, t.Id, block.Id, block.Text, ct);
                await LiveTranscriptRecorder.StatusAsync(c.Publisher, t, action, ct);
            });
        }
        finally { recorderGate.Release(); }
    }
}
