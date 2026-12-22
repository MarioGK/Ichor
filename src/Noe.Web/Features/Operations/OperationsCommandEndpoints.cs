using System.Collections.Immutable;
using System.Diagnostics.CodeAnalysis;
using System.Text.Json;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.DependencyInjection;
using Noe.Abstractions.Events;
using Noe.Abstractions.Mesh;
using Noe.Abstractions.Policy;
using Noe.Abstractions.Sandboxes;
using Noe.Abstractions.Ui;
using Noe.Contracts.Events;
using Noe.Contracts.Mesh;
using Noe.Contracts.Policy;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Features.Projects;
using Noe.Web.Projections;
using Noe.Web.Projections.Live;

namespace Noe.Web.Endpoints;

public static partial class NoeAppEndpoints
{
    private const int MaxSnapshotNameLength = 64;
    private const string ReconcilableTile = "uncertain-effects";

    private static void MapOperationsCommands(IEndpointRouteBuilder endpoints)
    {
        Command(endpoints, "/cmd/snapshots/{snapshotName}/rebuild", RebuildSnapshotAsync);
        Command(endpoints, "/cmd/findings/{findingId}/triage", TriageFindingAsync, WorkspaceRole.Collaborator);

        foreach (string action in (string[])["wake", "sleep", "evacuate", "delete"])
            Command(endpoints, "/cmd/sandboxes/{sandboxId}/" + action, c => SandboxAsync(c, action),
                action is "sleep" or "wake" ? WorkspaceRole.Collaborator : WorkspaceRole.Owner);

        Command(endpoints, "/cmd/backup/create", static c => AcknowledgeAsync(c, "backup.create"));
        Command(endpoints, "/cmd/backup/drill", static c => AcknowledgeAsync(c, "backup.drill"));
        Command(endpoints, "/cmd/ledger/reconcile", static c => ReconcileAsync(c, requireTile: false));
        Command(endpoints, "/cmd/ledger/resolve", static c => ReconcileAsync(c, requireTile: true), stepUp: true);
        Command(endpoints, "/cmd/recoverability/reconcile", static c => ReconcileAsync(c, requireTile: false));
        Command(endpoints, "/cmd/recoverability/resolve", static c => ReconcileAsync(c, requireTile: true), stepUp: true);
        Command(endpoints, "/cmd/events/dry-run", static c => AcknowledgeAsync(c, "events.dry_run", "deliveryId", "handlerId"), WorkspaceRole.Collaborator);
        Command(endpoints, "/cmd/events/replay", static c => AcknowledgeAsync(c, "events.replay", "deliveryId", "handlerId"));
        Command(endpoints, "/cmd/events/emit", static c => AcknowledgeAsync(c, "events.emit", "kind"), WorkspaceRole.Collaborator);
        Command(endpoints, "/cmd/webhooks/reconcile", static c => AcknowledgeAsync(c, "webhooks.reconcile"));
        Command(endpoints, "/cmd/checkpoints/{checkpointId}/rollback", CheckpointRollbackAsync);
    }

    private static void MapLiveOperationsCommands(IEndpointRouteBuilder endpoints)
    {
        foreach (string path in (string[])[
            "mcp/add", "mcp/import", "mcp/{serverId}/sync", "mcp/{serverId}/remove", "mcp/{serverId}/auth",
            "skills/add", "skills/sync", "skills/{skillId}/approve", "skills/{skillId}/remove",
            "events/handlers/{handlerId}/enable", "events/handlers/{handlerId}/disable", "events/handlers/{handlerId}/approve"])
            Command(endpoints, "/cmd/" + path, c => LiveActionAsync(c, path));

        endpoints.MapGet("/api/events", ListEventsAsync);
        endpoints.MapGet("/api/doctor", ReportReadinessAsync);
    }

    private static async Task SearchAsync(HttpContext context)
    {
        if (await ResolveAccessAsync(context).ConfigureAwait(false) is not { } access) return;
        var items = await context.RequestServices.GetRequiredService<INoeProjectionReader>()
            .SearchCommandPaletteAsync(access.WorkspaceId, Truncate(context.Request.Query["q"], 200) ?? "", 50, context.RequestAborted)
            .ConfigureAwait(false);
        context.Response.Headers.CacheControl = "no-store";
        await context.Response.WriteAsJsonAsync(new { items }, context.RequestAborted).ConfigureAwait(false);
    }

    private static async Task ListEventsAsync(HttpContext context)
    {
        if (await ResolveAccessAsync(context).ConfigureAwait(false) is not { } access) return;
        var reader = context.RequestServices.GetRequiredService<INoeProjectionReader>();
        var page = await reader.GetEventsPageAsync(access.WorkspaceId, null, context.RequestAborted).ConfigureAwait(false);
        context.Response.Headers.CacheControl = "no-store";
        await context.Response.WriteAsJsonAsync(page, context.RequestAborted).ConfigureAwait(false);
    }

    private static async Task ReportReadinessAsync(HttpContext context)
    {
        if (await ResolveAccessAsync(context).ConfigureAwait(false) is not { } access) return;
        if (access.Actor.WorkspaceRole != WorkspaceRole.Owner)
        {
            context.Response.StatusCode = StatusCodes.Status403Forbidden;
            return;
        }
        var report = await context.RequestServices.GetRequiredService<INoeRuntimeReadinessProvider>()
            .CheckAsync(context.RequestAborted).ConfigureAwait(false);
        context.Response.Headers.CacheControl = "no-store";
        await context.Response.WriteAsJsonAsync(report, context.RequestAborted).ConfigureAwait(false);
    }

    private static async ValueTask<CommandReply> TriageFindingAsync(CommandContext c)
    {
        if (!FindingId.TryParse(c.Route("findingId"), out FindingId findingId))
            return CommandReply.NotFound;

        FindingTriage? triage = (c.Input.Get("status") ?? c.Input.Get("triage") ?? c.Query("status"))?.Trim().ToLowerInvariant() switch
        {
            "open" or "reopen" => FindingTriage.Open,
            "resolved" or "resolve" or "fixed" => FindingTriage.Resolved,
            "irrelevant" or "dismissed" or "dismiss" or "ignored" or "wontfix" => FindingTriage.Irrelevant,
            _ => null,
        };
        if (triage is not { } status)
            return CommandReply.Error(StatusCodes.Status400BadRequest, "bad_status");
        if (c.Live is { } live)
            live.Triage(c.Viewer, (await LiveProjectAsync(c, findingId).ConfigureAwait(false))?.ProjectId ?? throw new KeyNotFoundException(), findingId, status);
        else if (c.Mutator is not { } mutator)
            return CommandReply.Unavailable;
        else if (!mutator.TryTriageFinding(findingId, status, c.UserId, out _))
            return CommandReply.NotFound;

        string statusName = status.ToString().ToLowerInvariant();
        string json = Json(w =>
        {
            w.WriteString("findingId", findingId.Value);
            w.WriteString("status", statusName);
        });
        return await c.PublishCommittedAsync(CommandReply.Accepted(bodyJson: json),
            async ct => await c.PublishAsync("finding.triaged", json, ct).ConfigureAwait(false)).ConfigureAwait(false);
    }

    private static async ValueTask<CommandReply> SandboxAsync(CommandContext c, string action)
    {
        if (!SandboxId.TryParse(c.Route("sandboxId"), out SandboxId sandboxId))
            return CommandReply.NotFound;

        if (!c.IsDemo && action is ("delete" or "evacuate"))
            return CommandReply.Unavailable;

        SemaphoreSlim gate = c.Demo.SandboxGate(sandboxId);
        await gate.WaitAsync(c.Ct).ConfigureAwait(false);
        try
        {
            return await ChangeSandboxAsync(c, sandboxId, action).ConfigureAwait(false);
        }
        finally
        {
            gate.Release();
        }
    }

    private static async ValueTask<CommandReply> ChangeSandboxAsync(CommandContext c, SandboxId sandboxId, string action)
    {
        SandboxesPageProjection page = await c.Reader.GetSandboxesPageAsync(c.WorkspaceId, c.Ct).ConfigureAwait(false);
        if (page.Sandboxes.FirstOrDefault(s => s.SandboxId == sandboxId) is not { } sandbox)
            return CommandReply.NotFound;

        SandboxState state = sandbox.State;
        SandboxState? target = action switch
        {
            "wake" when state is not (SandboxState.Running or SandboxState.Waking or SandboxState.Starting) => SandboxState.Running,
            "sleep" when state == SandboxState.Running => SandboxState.Sleeping,
            _ => null,
        };

        if (c.Live is not null && target is not null)
        {
            if (c.Services.GetService<ISandboxLifecycleArbiter>() is not { } lifecycle
                || c.Services.GetService<IAuthorityLog>() is not { IsAuthority: true } authority)
                return CommandReply.Unavailable;
            if (action == "wake")
            {
                var result = await lifecycle.WakeAsync(sandboxId, authority.CurrentTerm, "Web request", c.Ct).ConfigureAwait(false);
                if (!result.IsSuccess) return ServiceFailure(result.Error);
                state = result.Value.CurrentState;
            }
            else
            {
                var result = await lifecycle.TryAtomicSleepAsync(sandboxId, authority.CurrentTerm, c.Ct).ConfigureAwait(false);
                if (!result.IsSuccess) return ServiceFailure(result.Error);
                if (!result.Value.Slept) return CommandReply.Error(409, "sleep_blocked");
                state = result.Value.ResultingState;
            }
        }
        else if (target is { } desired)
        {
            if (c.Mutator is not { } mutator)
                return CommandReply.Unavailable;
            // An explicit target state is idempotent; a toggle could flip a sandbox back under a concurrent command.
            SandboxSummaryProjection? updated;
            bool changed = mutator is SeededNoeProjectionReader seeded
                ? seeded.SetSandboxState(sandboxId, desired, out updated)
                : mutator.TryToggleSandboxSleep(sandboxId, out updated);
            if (!changed || updated is null)
                return CommandReply.NotFound;
            state = updated.State;
        }

        string stateName = state.ToString().ToLowerInvariant();
        string json = Json(w =>
        {
            w.WriteString("sandboxId", sandboxId.Value);
            w.WriteString("state", stateName);
        });
        return await c.PublishCommittedAsync(CommandReply.Accepted(bodyJson: json),
            async ct => await c.PublishAsync("sandbox." + action, json, ct).ConfigureAwait(false)).ConfigureAwait(false);
    }

    private static async ValueTask<CommandReply> ReconcileAsync(CommandContext c, bool requireTile)
    {
        string? tile = c.Query("tile") ?? c.Input.Get("tile") ?? c.Input.Get("tileKey");
        if (tile is null && requireTile)
            return CommandReply.Error(StatusCodes.Status400BadRequest, "missing_tile");
        // Only uncertain effects have a reconcile operation; any other tile is rejected before anything is dispatched.
        if (tile is not null && !string.Equals(tile.Trim(), ReconcilableTile, StringComparison.OrdinalIgnoreCase))
            return CommandReply.Error(StatusCodes.Status400BadRequest, "unsupported_tile");
        if (c.Reader is SqliteNoeProjectionReader live && c.Services.GetService<IExecutionLedger>() is { } ledger)
        {
            var pending = await live.UnknownEffectsAsync(c.WorkspaceId, ledger, c.Ct).ConfigureAwait(false);
            foreach (var effect in pending)
            {
                var outcome = await ledger.ReconcileAsync(effect.EffectId, c.Ct).ConfigureAwait(false);
                c.Store.Write(db =>
                {
                    db.Audit(c.Viewer, "ledger.reconciled", effect.EffectId.Value, c.Store.Now, outcome.Outcome.ToString());
                    return true;
                });
            }
        }
        else if (c.Mutator is not { } mutator)
            return CommandReply.Unavailable;
        else if (!mutator.ReconcileTile(ReconcilableTile, out _))
            return CommandReply.NotFound;
        string json = Json(static w =>
        {
            w.WriteStartArray("tiles");
            w.WriteStringValue(ReconcilableTile);
            w.WriteEndArray();
        });
        return await c.PublishCommittedAsync(CommandReply.Accepted(bodyJson: json),
            async ct => await c.PublishAsync("recoverability.reconciled", json, ct).ConfigureAwait(false)).ConfigureAwait(false);
    }

    private static async ValueTask<CommandReply> CheckpointRollbackAsync(CommandContext c)
    {
        if (!c.IsDemo)
            return CommandReply.Unavailable;
        string? checkpoint = c.Route("checkpointId");
        if (string.IsNullOrWhiteSpace(checkpoint) || checkpoint.Length > 128)
            return CommandReply.NotFound;

        string json = Json(w => w.WriteString("checkpointId", checkpoint));
        return await c.PublishCommittedAsync(CommandReply.Accepted(),
            async ct => await c.PublishAsync("checkpoint.rollback", json, ct).ConfigureAwait(false)).ConfigureAwait(false);
    }

    /// <summary>
    /// <c>POST /cmd/snapshots/{snapshotName}/rebuild</c>: rebuilds a sandbox base snapshot (owners). The demo acknowledges
    /// it on the stream (202); a host without a snapshot builder answers 503.
    /// </summary>
    private static async ValueTask<CommandReply> RebuildSnapshotAsync(CommandContext c)
    {
        string? name = c.Route("snapshotName");
        if (!IsValidSnapshotName(name))
            return CommandReply.Error(StatusCodes.Status400BadRequest, "invalid_snapshot");
        if (!c.IsDemo)
            return CommandReply.Unavailable;

        string json = Json(w =>
        {
            w.WriteString("action", "snapshot.rebuild");
            w.WriteString("snapshot", name);
        });
        return await c.PublishCommittedAsync(
                CommandReply.Accepted(bodyJson: Json(static w => w.WriteString("status", "simulated"))),
                async ct => await c.PublishAsync("snapshot.rebuild", json, ct).ConfigureAwait(false))
            .ConfigureAwait(false);
    }

    private static bool IsValidSnapshotName([NotNullWhen(true)] string? name) =>
        name is { Length: > 0 and <= MaxSnapshotNameLength }
        && char.IsAsciiLetterOrDigit(name[0])
        && name.All(static ch => char.IsAsciiLetterLower(ch) || char.IsAsciiDigit(ch) || ch is '-' or '_' or '.');

    /// <summary>Commands whose effects land in later packets: recorded on the stream and acknowledged.</summary>
    private static async ValueTask<CommandReply> AcknowledgeAsync(CommandContext c, string kind, params string[] echoFields)
    {
        if (c.Live is not null) return await LiveActionAsync(c, kind).ConfigureAwait(false);
        if (!c.IsDemo)
            return CommandReply.Unavailable;
        string json = Json(w =>
        {
            w.WriteString("action", kind);
            foreach (string field in echoFields)
            {
                if (Truncate(c.Input.Get(field) ?? c.Query(field), 200) is { } value)
                    w.WriteString(field, value);
            }
        });
        return await c.PublishCommittedAsync(CommandReply.Accepted(bodyJson: Json(static w => w.WriteString("status", "queued"))),
            async ct => await c.PublishAsync(kind, json, ct).ConfigureAwait(false)).ConfigureAwait(false);
    }

    private static async ValueTask<CommandReply> LiveEventAsync(CommandContext c, string action)
    {
        using var db = c.Store.OpenRead();
        var runtime = c.Services.GetService<IEventHandlerRuntime>();
        if (c.Route("handlerId") is { } handler)
        {
            if (runtime is null || !db.Has("handler_versions") || !db.Has("handlers")) return CommandReply.Unavailable;
            var page = await c.Reader.GetEventsPageAsync(c.WorkspaceId, null, c.Ct).ConfigureAwait(false);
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
            var replay = await runtime.ReplayAsync(new(OriginalRunId: run, Reason: c.Input.Get("reason"), RequestedBy: c.UserId), c.Ct).ConfigureAwait(false);
            return c.Commit(CommandReply.Accepted(bodyJson: Json(w => w.WriteString("runId", replay.RunId.Value))));
        }
        if (await LiveProjectAsync(c).ConfigureAwait(false) is not { } project) return CommandReply.Error(400, "project_required");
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
            var descriptor = (await runtime.ListHandlersAsync(project.ProjectId, c.Ct).ConfigureAwait(false)).FirstOrDefault(h => h.HandlerId.Value == handlerId);
            if (descriptor is null) return CommandReply.NotFound;
            string? script = db.Text("SELECT script_source FROM handler_versions WHERE project_id=$0 AND handler_version_id=$1",
                project.ProjectId.Value, descriptor.VersionId.Value);
            if (script is null) return CommandReply.NotFound;
            var preview = await runtime.DryRunAsync(new(project.ProjectId, script, envelope, descriptor.Capabilities, descriptor.HandlerId), c.Ct).ConfigureAwait(false);
            return new(200, JsonSerializer.Serialize(preview, JsonSerializerOptions.Web));
        }
        if (c.Services.GetService<IEventBus>() is not { } bus) return CommandReply.Unavailable;
        EventRouting decision = action == "events.dry_run"
            ? await bus.RouteAsync(envelope, c.Ct).ConfigureAwait(false)
            : (await bus.PublishAsync(envelope, c.Ct).ConfigureAwait(false)).Decision;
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
        return await c.PublishCommittedAsync(CommandReply.Accepted(bodyJson: json),
            async ct => await c.PublishAsync(action, json, ct, project.ProjectId).ConfigureAwait(false)).ConfigureAwait(false);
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
                var existing = (await mcp.ListAsync(c.Ct).ConfigureAwait(false)).FirstOrDefault(m => m.ServerId.Value == id);
                if (existing is null) return CommandReply.NotFound;
                if (action.EndsWith("/auth", StringComparison.Ordinal))
                {
                    if (!SecretId.TryParse(c.Input.Get("secretId"), out var secret) ||
                        !PeerId.TryParse(c.Input.Get("refreshAuthorityPeerId"), out var peer)) return CommandReply.Error(400, "grant_required");
                    var grant = await mcp.RegisterGrantAsync(new(existing.ServerId, GrantId.New(), peer, secret), c.Ct).ConfigureAwait(false);
                    if (!grant.IsSuccess) return ServiceFailure(grant.Error);
                }
                else if (action.EndsWith("/remove", StringComparison.Ordinal))
                {
                    // The shared mesh interfaces only expose registration. Bind the optional local
                    // registry capability without requiring every remote implementation to provide it.
                    var delete = mcp.GetType().GetMethod("DeleteServerAsync", [typeof(McpServerId), typeof(CancellationToken)])
                        ?.CreateDelegate<Func<McpServerId, CancellationToken, ValueTask<NoeResult<bool>>>>(mcp);
                    if (delete is null) return CommandReply.Error(501, "remove_not_supported");
                    var removed = await delete(existing.ServerId, c.Ct).ConfigureAwait(false);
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
                var registered = await mcp.RegisterAsync(server, c.Ct).ConfigureAwait(false);
                if (!registered.IsSuccess) return ServiceFailure(registered.Error);
                c.Live!.Set(c.Viewer, "mcp.removed." + registered.Value.ServerId.Value, "false");
            }
            return c.Commit(CommandReply.Accepted(bodyJson: Json(w => w.WriteNumber("count", servers.Count))));
        }
        if (c.Services.GetService<ISkillRegistry>() is not { } skills) return CommandReply.Unavailable;
        if (c.Route("skillId") is { } key)
        {
            if (!SkillId.TryParse(key, out var skill) || await skills.GetAsync(skill, c.Ct).ConfigureAwait(false) is not { } manifest) return CommandReply.NotFound;
            if (action.EndsWith("/approve", StringComparison.Ordinal))
            {
                if (!RequestId.TryParse(c.Input.Get("approvalId"), out var approval)) return CommandReply.Error(400, "approval_required");
                var result = await skills.PublishAsync(manifest, manifest.Digest, approval, c.Ct).ConfigureAwait(false);
                if (!result.IsSuccess) return ServiceFailure(result.Error);
            }
            else if (action.EndsWith("/remove", StringComparison.Ordinal))
            {
                var type = skills.GetType().Assembly.GetType("Noe.Registry.Skills.ISkillStore");
                var store = type is null ? null : c.Services.GetService(type);
                var reject = store?.GetType().GetMethod("RejectAsync", [typeof(SkillId), typeof(Sha256Digest), typeof(DateTimeOffset), typeof(CancellationToken)])
                    ?.CreateDelegate<Func<SkillId, Sha256Digest, DateTimeOffset, CancellationToken, ValueTask<bool>>>(store);
                if (reject is null) return CommandReply.Error(501, "remove_not_supported");
                if (!await reject(skill, manifest.Digest, c.Services.GetRequiredService<TimeProvider>().GetUtcNow(), c.Ct).ConfigureAwait(false))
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
        var project = await LiveProjectAsync(c).ConfigureAwait(false);
        if (repo && project is null) return CommandReply.Error(400, "project_required");
        if (!Sha256Digest.TryParse(c.Input.Get("digest") ?? reference, out var digest))
        {
            if (repo || c.Input.Get("digest") is not null) return CommandReply.Error(400, "digest_required");
            if (project is null) return CommandReply.Error(400, "project_required");
            var server = c.Services.GetRequiredService<IProjectServer>();
            if (!server.HasFiles(c.WorkspaceId, project.ProjectId)) return CommandReply.Error(400, "repo_required");
            try
            {
                var found = await server.CallAsync<SkillDigestResult>(c.WorkspaceId, project.ProjectId,
                    new(ProjectOperation.SkillDigest, reference), c.Ct).ConfigureAwait(false);
                if (!Sha256Digest.TryParse(found?.Digest, out digest)) return CommandReply.Error(400, found?.Problem ?? "repo_required");
            }
            catch (ProjectUnavailableException) { return CommandReply.Error(503, "server_unavailable"); }
        }
        var registration = new SkillManifest(SkillId.New(), name, repo ? SkillOrigin.Repository : SkillOrigin.Global, digest,
            permissions.ToImmutableArray(), repo ? project?.ProjectId : null, revision);
        var published = await skills.PublishAsync(registration, null, null, c.Ct).ConfigureAwait(false);
        if (!published.IsSuccess) return ServiceFailure(published.Error);
        c.Live!.Set(c.Viewer, "skill." + published.Value.SkillId.Value, "installed");
        return c.Commit(CommandReply.Accepted(bodyJson: Json(w => w.WriteString("skillId", published.Value.SkillId.Value))));
    }
}
