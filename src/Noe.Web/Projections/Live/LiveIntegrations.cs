using System.Collections.Immutable;
using System.Text.Json;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using Noe.Abstractions.Events;
using Noe.Abstractions.Mesh;
using Noe.Abstractions.Ui;
using Noe.Contracts.Events;
using Noe.Contracts.Mesh;
using Noe.Primitives;
using Noe.Web.Projections.Live;

namespace Noe.Web.Endpoints;

public static partial class NoeAppEndpoints
{
    private static async Task ListEventsAsync(HttpContext context)
    {
        if (await ResolveAccessAsync(context) is not { } access) return;
        var reader = context.RequestServices.GetRequiredService<INoeProjectionReader>();
        var page = await reader.GetEventsPageAsync(access.WorkspaceId, null, context.RequestAborted);
        context.Response.Headers.CacheControl = "no-store";
        await context.Response.WriteAsJsonAsync(page, context.RequestAborted);
    }

    private static async ValueTask<CommandReply> LiveEventAsync(CommandContext c, string action)
    {
        using var db = c.Store.Open();
        var runtime = c.Services.GetService<IEventHandlerRuntime>();
        if (c.Route("handlerId") is { } handler)
        {
            if (runtime is null || !db.Has("handler_versions") || !db.Has("handlers")) return CommandReply.Unavailable;
            var page = await c.Reader.GetEventsPageAsync(c.WorkspaceId, null, c.Ct);
            var candidates = page.Handlers.Where(h => h.HandlerId.Value == handler);
            var target = action.EndsWith("/disable", StringComparison.Ordinal)
                ? candidates.FirstOrDefault(h => h.VersionId.Value == db.Text("SELECT active_version_id FROM handlers WHERE handler_id=$0", handler))
                : candidates.MaxBy(h => h.Version);
            if (target is null) return CommandReply.NotFound;
            bool disable = action.EndsWith("/disable", StringComparison.Ordinal);
            bool approve = action.EndsWith("/approve", StringComparison.Ordinal);
            if (!disable && (!target.TypeChecked || target.Status == EventHandlerStatus.ApprovalRequired && !approve))
                return CommandReply.Error(409, "approval_required");
            if (approve && !c.Viewer.StepUpActive) return CommandReply.Error(403, "step_up_required");
            c.Store.Write(unit =>
            {
                int n = unit.Execute("""
                    UPDATE handler_versions SET status=$2,approved_by_user_id=coalesce($3,approved_by_user_id),
                    updated_at_ms=$4,activated_at_ms=CASE WHEN $2='active' THEN $4 ELSE activated_at_ms END
                    WHERE handler_version_id=$0 AND project_id IN (SELECT project_id FROM app_projects WHERE workspace_id=$1)
                    AND (($2='disabled' AND status='active') OR ($2='active' AND type_checked=1 AND
                        (status IN ('disabled','auto_disabled','active') OR (status='approval_required' AND $3 IS NOT NULL))))
                    """, target.VersionId.Value, c.WorkspaceId.Value, disable ? "disabled" : "active", approve ? c.UserId.Value : null, c.Store.Now);
                if (n == 0 || unit.Execute("""
                    UPDATE handlers SET status=$2,active_version_id=$1,updated_at_ms=$3,disabled_at_ms=CASE WHEN $2='disabled' THEN $3 END
                    WHERE handler_id=$0 AND ($2='active' OR active_version_id=$1)
                    """, handler, target.VersionId.Value, disable ? "disabled" : "active", c.Store.Now) != 1) throw new LiveCommandException("handler_conflict", 409);
                unit.Audit(c.Viewer, action, handler, c.Store.Now);
                return n;
            });
            return c.Commit(CommandReply.Accepted());
        }
        if (action == "events.replay")
        {
            if (runtime is null || !db.Has("handler_runs")) return CommandReply.Unavailable;
            string? id = c.Input.Get("runId") ?? c.Input.Get("dbgRunId") ?? c.Query("runId");
            if (id is null && db.Has("inbox_receipts"))
                id = db.Text("""
                    SELECT r.handler_run_id FROM handler_runs r JOIN inbox_receipts i USING(event_id) JOIN app_projects p USING(project_id)
                    WHERE i.delivery_id=$0 AND p.workspace_id=$1 ORDER BY started_at_ms DESC LIMIT 1
                    """, c.Query("deliveryId") ?? c.Input.Get("deliveryId") ?? c.Input.Get("dbgDeliveryId"), c.WorkspaceId.Value);
            if (!HandlerRunId.TryParse(id, out var run) || db.Number("""
                SELECT count(*) FROM handler_runs r JOIN app_projects p USING(project_id)
                WHERE handler_run_id=$0 AND p.workspace_id=$1
                """, id, c.WorkspaceId.Value) == 0) return CommandReply.NotFound;
            var replay = await runtime.ReplayAsync(new(OriginalRunId: run, Reason: c.Input.Get("reason"), RequestedBy: c.UserId), c.Ct);
            return c.Commit(CommandReply.Accepted(bodyJson: Json(w => w.WriteString("runId", replay.RunId.Value))));
        }
        if (await LiveProjectAsync(c) is not { } project) return CommandReply.Error(400, "project_required");
        string kind = LiveWorkspaceMutator.Required(c.Input.Get("eventType") ?? c.Input.Get("emitEventType") ?? c.Input.Get("kind") ??
            (action == "events.dry_run" ? "manual.test" : null), "event_type");
        if (action == "events.emit" && (!kind.StartsWith("custom.", StringComparison.Ordinal) || kind.Length <= 7 ||
            kind.Any(ch => !char.IsAsciiLetterOrDigit(ch) && ch is not ('.' or '-' or '_'))))
            return CommandReply.Error(400, "custom_event_required");
        string payload = c.Input.Get("payloadJson") ?? c.Input.Get(action == "events.emit" ? "emitPayload" : "dbgPayload") ?? (c.Input.TryGetProperty("payload", out var element) ? element.GetRawText() : "{}");
        try { using var document = JsonDocument.Parse(payload); }
        catch (JsonException) { return CommandReply.Error(400, "bad_payload"); }
        var envelope = new NoeEventEnvelope(EventId.New(), kind, project.ProjectId, c.WorkspaceId, "user.web",
            c.Services.GetRequiredService<TimeProvider>().GetUtcNow(), c.ClientCommandId, null, payload, EventRouting.Context);
        if (action == "events.dry_run" && (c.Input.Get("handlerId") ?? c.Input.Get("dbgHandlerId")) is { Length: > 0 } handlerId)
        {
            if (runtime is null || !db.Has("handler_versions") ||
                db.Number("SELECT count(*) FROM pragma_table_info('handler_versions') WHERE name='script_source'") == 0)
                return CommandReply.Error(503, "handler_source_unavailable");
            var descriptor = (await runtime.ListHandlersAsync(project.ProjectId, c.Ct)).FirstOrDefault(h => h.HandlerId.Value == handlerId);
            if (descriptor is null) return CommandReply.NotFound;
            string? script = db.Text("SELECT script_source FROM handler_versions WHERE project_id=$0 AND handler_version_id=$1",
                project.ProjectId.Value, descriptor.VersionId.Value);
            if (script is null) return CommandReply.NotFound;
            var preview = await runtime.DryRunAsync(new(project.ProjectId, script, envelope, descriptor.Capabilities, descriptor.HandlerId), c.Ct);
            return new(200, JsonSerializer.Serialize(preview, JsonSerializerOptions.Web));
        }
        if (c.Services.GetService<IEventBus>() is not { } bus) return CommandReply.Unavailable;
        EventRouting decision = action == "events.dry_run" ? await bus.RouteAsync(envelope, c.Ct) : (await bus.PublishAsync(envelope, c.Ct)).Decision;
        c.Store.Write(unit =>
        {
            unit.Audit(c.Viewer, action, envelope.EventId.Value, c.Store.Now);
            return unit.Execute("INSERT INTO app_events VALUES($0,$1,$2,$3,$4,$5,$6)", c.WorkspaceId.Value, project.ProjectId.Value,
                envelope.EventId.Value, kind, decision.ToString(), action, c.Store.Now);
        });
        string json = Json(w =>
        {
            w.WriteString("eventId", envelope.EventId.Value);
            w.WriteString("routing", decision.ToString());
            w.WriteBoolean("dryRun", action == "events.dry_run");
        });
        return await c.PublishCommittedAsync(CommandReply.Accepted(bodyJson: json), async ct => await c.PublishAsync(action, json, ct, project.ProjectId));
    }

    private static async ValueTask<CommandReply> RegistryAsync(CommandContext c, string action)
    {
        if (!c.Actor.IsInstanceAdmin) return CommandReply.Error(403, "instance_admin_required");
        if (action.EndsWith("/sync", StringComparison.Ordinal)) return CommandReply.Error(501, "sync_not_supported");
        if (action.StartsWith("mcp/", StringComparison.Ordinal))
        {
            if (c.Services.GetService<IMcpRegistry>() is not { } mcp) return CommandReply.Unavailable;
            if (c.Route("serverId") is { } id)
            {
                var existing = (await mcp.ListAsync(c.Ct)).FirstOrDefault(m => m.ServerId.Value == id);
                if (existing is null) return CommandReply.NotFound;
                if (action.EndsWith("/auth", StringComparison.Ordinal))
                {
                    if (!SecretId.TryParse(c.Input.Get("secretId"), out var secret) ||
                        !PeerId.TryParse(c.Input.Get("refreshAuthorityPeerId"), out var peer)) return CommandReply.Error(400, "grant_required");
                    var grant = await mcp.RegisterGrantAsync(new(existing.ServerId, GrantId.New(), peer, secret), c.Ct);
                    if (!grant.IsSuccess) return ServiceFailure(grant.Error);
                }
                else if (action.EndsWith("/remove", StringComparison.Ordinal))
                {
                    // The shared mesh interfaces only expose registration. Bind the optional local
                    // registry capability without requiring every remote implementation to provide it.
                    var delete = mcp.GetType().GetMethod("DeleteServerAsync", [typeof(McpServerId), typeof(CancellationToken)])
                        ?.CreateDelegate<Func<McpServerId, CancellationToken, ValueTask<NoeResult<bool>>>>(mcp);
                    if (delete is null) return CommandReply.Error(501, "remove_not_supported");
                    var removed = await delete(existing.ServerId, c.Ct);
                    if (!removed.IsSuccess) return ServiceFailure(removed.Error);
                    if (!removed.Value) return CommandReply.NotFound;
                    c.Live!.Set(c.Viewer, "mcp.removed." + id, "true");
                }
                return c.Commit(CommandReply.Accepted());
            }
            List<McpServerRegistration> servers = [];
            if (action == "mcp/import")
            {
                try
                {
                    using var parsed = JsonDocument.Parse(c.Input.Get("mcpJson") ?? "");
                    if (!parsed.RootElement.TryGetProperty("mcpServers", out var entries)) return CommandReply.Error(400, "invalid_servers");
                    foreach (var entry in entries.EnumerateObject())
                    {
                        if (entry.Value.EnumerateObject().Any(p => p.Name is not ("url" or "command" or "type" or "args")) ||
                            entry.Value.TryGetProperty("args", out var args) && args.GetArrayLength() != 0)
                            return CommandReply.Error(400, "unsupported_mcp_fields");
                        if (entry.Value.TryGetProperty("url", out var url))
                            servers.Add(new(McpServerId.New(), entry.Name, entry.Value.TryGetProperty("type", out var transport) &&
                                transport.GetString() == "sse" ? McpTransport.Sse : McpTransport.Http, LiveWorkspaceMutator.Required(url.GetString(), "url", 2048)));
                        else if (entry.Value.TryGetProperty("command", out var command))
                            servers.Add(new(McpServerId.New(), entry.Name, McpTransport.Stdio, LiveWorkspaceMutator.Required(command.GetString(), "command", 2048)));
                        else return CommandReply.Error(400, "endpoint_required");
                    }
                }
                catch (Exception ex) when (ex is InvalidOperationException or JsonException) { return CommandReply.Error(400, "invalid_servers"); }
            }
            else
            {
                string transport = c.Input.Get("transport") ?? "http";
                if (!Enum.TryParse<McpTransport>(transport == "streamable-http" ? "Http" : transport, true, out var type) || !Enum.IsDefined(type))
                    return CommandReply.Error(400, "invalid_transport");
                servers.Add(new(McpServerId.New(), LiveWorkspaceMutator.Required(c.Input.Get("name"), "name"), type,
                    LiveWorkspaceMutator.Required(c.Input.Get("endpoint"), "endpoint", 2048)));
            }
            if (servers.Count == 0) return CommandReply.Error(400, "invalid_servers");
            foreach (var server in servers)
            {
                var registered = await mcp.RegisterAsync(server, c.Ct);
                if (!registered.IsSuccess) return ServiceFailure(registered.Error);
                c.Live!.Set(c.Viewer, "mcp.removed." + registered.Value.ServerId.Value, "false");
            }
            return c.Commit(CommandReply.Accepted(bodyJson: Json(w => w.WriteNumber("count", servers.Count))));
        }
        if (c.Services.GetService<ISkillRegistry>() is not { } skills) return CommandReply.Unavailable;
        if (c.Route("skillId") is { } key)
        {
            if (!SkillId.TryParse(key, out var skill) || await skills.GetAsync(skill, c.Ct) is not { } manifest) return CommandReply.NotFound;
            if (action.EndsWith("/approve", StringComparison.Ordinal))
            {
                if (!RequestId.TryParse(c.Input.Get("approvalId"), out var approval)) return CommandReply.Error(400, "approval_required");
                var result = await skills.PublishAsync(manifest, manifest.Digest, approval, c.Ct);
                if (!result.IsSuccess) return ServiceFailure(result.Error);
            }
            else if (action.EndsWith("/remove", StringComparison.Ordinal))
            {
                var type = skills.GetType().Assembly.GetType("Noe.Registry.Skills.ISkillStore");
                var store = type is null ? null : c.Services.GetService(type);
                var reject = store?.GetType().GetMethod("RejectAsync", [typeof(SkillId), typeof(Sha256Digest), typeof(DateTimeOffset), typeof(CancellationToken)])
                    ?.CreateDelegate<Func<SkillId, Sha256Digest, DateTimeOffset, CancellationToken, ValueTask<bool>>>(store);
                if (reject is null) return CommandReply.Error(501, "remove_not_supported");
                if (!await reject(skill, manifest.Digest, c.Services.GetRequiredService<TimeProvider>().GetUtcNow(), c.Ct))
                    return CommandReply.Error(409, "skill_changed");
            }
            c.Live!.Set(c.Viewer, "skill." + key, action.EndsWith("/remove", StringComparison.Ordinal) ? "removed" : "approved");
            return c.Commit(CommandReply.Accepted());
        }
        string name = LiveWorkspaceMutator.Required(c.Input.Get("name"), "name");
        string reference = LiveWorkspaceMutator.Required(c.Input.Get("reference") ?? c.Input.Get("digest"), "reference", 1024);
        var permissions = (c.Input.Get("permissions") ?? "").Split(',', StringSplitOptions.TrimEntries | StringSplitOptions.RemoveEmptyEntries);
        bool repo = c.Input.Get("origin")?.ToLowerInvariant() == "repository";
        GitRevision? revision = GitRevision.TryParse(reference, out var sha) ? sha : null;
        if (repo && revision is null) return CommandReply.Error(400, "commit_required");
        var project = await LiveProjectAsync(c);
        if (repo && project is null) return CommandReply.Error(400, "project_required");
        if (!Sha256Digest.TryParse(c.Input.Get("digest") ?? reference, out var digest))
        {
            if (repo || c.Input.Get("digest") is not null) return CommandReply.Error(400, "digest_required");
            if (project is null) return CommandReply.Error(400, "project_required");
            using var db = c.Store.Open();
            if (db.Thread(project.BotThreadId.Value, c.WorkspaceId)?.Repo is not { } root)
                return CommandReply.Error(400, "repo_required");
            digest = await LiveSkillBundle.DigestAsync(root, reference, c.Ct);
        }
        var registration = new SkillManifest(SkillId.New(), name, repo ? SkillOrigin.Repository : SkillOrigin.Global, digest,
            permissions.ToImmutableArray(), repo ? project?.ProjectId : null, revision);
        var published = await skills.PublishAsync(registration, null, null, c.Ct);
        if (!published.IsSuccess) return ServiceFailure(published.Error);
        c.Live!.Set(c.Viewer, "skill." + published.Value.SkillId.Value, "installed");
        return c.Commit(CommandReply.Accepted(bodyJson: Json(w => w.WriteString("skillId", published.Value.SkillId.Value))));
    }
}
