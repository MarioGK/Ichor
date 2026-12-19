using System.Globalization;
using Microsoft.Extensions.DependencyInjection;
using Noe.Abstractions.Events;
using Noe.Abstractions.Mesh;
using Noe.Abstractions.Policy;
using Noe.Contracts.Policy;
using Noe.Abstractions.Sandboxes;
using Noe.Contracts.Events;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Fleet;
using Noe.Web.Pages.Onboarding;
using Noe.Web.Pty;
using static Noe.Web.Projections.Live.SqliteLiveWorkspaceStore;

namespace Noe.Web.Projections.Live;

public sealed partial class SqliteNoeProjectionReader
{
    private bool LocalAvailable => services.GetService<IPtySessionBridge>() is LocalHostPtySessionBridge && File.Exists(LocalHostPtySessionBridge.Shell);

    private static IReadOnlyList<SeededPullRequestItem> ReadPullRequests(Unit db, LiveThread t)
    {
        if (!db.Has("verification_rounds") || !db.Has("repositories")) return [];
        return db.Query("""
            SELECT v.pr_number,v.head_sha,v.state,r.owner,r.name,r.default_branch FROM verification_rounds v
            JOIN repositories r USING(repository_id) WHERE v.project_id=$0 AND v.superseded_at_ms IS NULL
            ORDER BY v.updated_at_ms DESC LIMIT 100
            """, r => new SeededPullRequestItem(r.GetInt32(0), "PR #" + r.GetInt32(0), r.GetString(1), r.GetString(5), 0, 0,
                Enum.TryParse<VerificationState>(r.GetString(2), true, out var state) ? state : VerificationState.Pending, 0, false, r.GetString(2),
                $"https://github.com/{Uri.EscapeDataString(r.GetString(3))}/{Uri.EscapeDataString(r.GetString(4))}/pull/{r.GetInt32(0)}"), t.Project.Value);
    }

    public OnboardingReadiness GetOnboardingReadiness()
    {
        if (Http?.Items[typeof(LiveRuntimeReadiness)] is LiveRuntimeReadiness existing) return existing.Onboarding;
        var report = services.GetRequiredService<INoeRuntimeReadinessProvider>().CheckAsync(Http?.RequestAborted ?? default)
            .GetAwaiter().GetResult();
        if (Http is { } http) http.Items[typeof(LiveRuntimeReadiness)] = report;
        return report.Onboarding;
    }

    internal async Task<List<EffectRecord>> UnknownEffectsAsync(WorkspaceId ws, IExecutionLedger ledger, CancellationToken ct)
    {
        using var db = store.Open();
        var projects = db.Query("SELECT project_id FROM app_projects WHERE workspace_id=$0", r => r.GetString(0), ws.Value).ToHashSet();
        List<EffectRecord> effects = [];
        if (projects.Count == 0) return effects;
        await foreach (var effect in ledger.ListUnsettledAsync(ct))
            if (effect.EffectState == EffectState.OutcomeUnknown && projects.Contains(effect.ProjectId.Value)) effects.Add(effect);
        return effects;
    }

    public async ValueTask<IReadOnlyList<RecoverabilityTileProjection>> GetRecoverabilityTilesAsync(WorkspaceId workspaceId, CancellationToken ct = default)
    {
        var report = await services.GetRequiredService<INoeRuntimeReadinessProvider>().CheckAsync(ct);
        var r = report.Onboarding;
        RecoverabilityTileProjection Tile(string key, string title, bool ready, string detail) =>
            new(key, title, ready ? "Ready" : "Unavailable", detail, ready ? TileHealth.Healthy : TileHealth.Warning, UpdatedAt: Now);
        List<RecoverabilityTileProjection> tiles = [Tile("sqlite","SQLite",r.Sqlite,"Workspace database"),Tile("vault","Vault",r.Vault,"Vault sentinel"),
            Tile("chat","Chat provider",report.ChatConfigured,report.ChatStatus),Tile("netbird","NetBird",r.NetBird,"Mesh connection"),
            Tile("agent37","Agent 37",r.Agent37,"Sandbox inventory"),Tile("github","GitHub",r.GitHub,"GitHub App delivery API")];
        if (services.GetService<IExecutionLedger>() is { } ledger)
        {
            var unknown = await UnknownEffectsAsync(workspaceId, ledger, ct);
            tiles.Add(Tile("uncertain-effects", "Uncertain effects", unknown.Count == 0, $"{unknown.Count} pending reconciliation"));
        }
        return tiles;
    }

    public IReadOnlyList<SeededMeshPeer> GetMeshPeers()
    {
        if (Http?.Items[typeof(SeededMeshPeer)] is SeededMeshPeer[] peers) return peers;
        if (services.GetService<IMeshProvider>() is not { } mesh) return [];
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(4));
        try
        {
            var mode = services.GetService<IAuthorityLog>()?.Mode ?? AuthorityMode.AnchorAuthoritative;
            var result = mesh.ListPeersAsync(timeout.Token).WaitAsync(timeout.Token).GetAwaiter().GetResult().Select(p =>
                new SeededMeshPeer(p.Identity.Peer.PeerId, p.Identity.ExternalPeerId, p.Role, mode, p.Online, p.Identity.MeshAddress, "", false, "")).ToArray();
            if (Http is { } http) http.Items[typeof(SeededMeshPeer)] = result;
            return result;
        }
        catch (Exception ex) when (ex is not OutOfMemoryException) { return []; }
    }

    public async ValueTask<SandboxesPageProjection> GetSandboxesPageAsync(WorkspaceId workspaceId, CancellationToken ct = default)
    {
        using var db = store.OpenRead();
        var fleetSnapshot = services.GetService<FleetTelemetryService>() is { } fleet
            ? await fleet.GetSnapshotAsync(workspaceId, ct).ConfigureAwait(false)
            : null;
        var localNode = fleetSnapshot?.Nodes.FirstOrDefault(static n => n.NodeId == "local");
        int localThreads = localNode?.RunningThreads ?? fleetSnapshot?.TotalRunningThreads ?? 0;
        List<SandboxSummaryProjection> rows = [];
        if (LocalAvailable)
            rows.Add(new(new("local"), new("local"), "Local host", SandboxPoolType.Default, SandboxState.Running,
                GuestReadinessStage.ProcessAlive, Environment.ProcessorCount,
                localNode is not null ? (int)Math.Round(localNode.MemoryTotalMb / 1024.0) : 0,
                localNode is not null ? (int)Math.Round(localNode.DiskTotalGb) : 0,
                "local", localThreads, false, null, Now));
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(TimeSpan.FromSeconds(4));
        foreach (var provider in services.GetServices<ISandboxProvider>())
        {
            try
            {
                var inventory = await provider.ListByMetadataAsync(new Dictionary<string, string> { ["workspace_id"] = workspaceId.Value },
                    timeout.Token).WaitAsync(timeout.Token);
                foreach (var s in inventory)
                    rows.Add(new(s.SandboxId, s.ExternalId, s.PoolName, s.RuntimeType, s.State, GuestReadinessStage.Unknown,
                        s.Shape.VCpus, s.Shape.MemoryGb, s.DiskGb, "", 0, false, null, s.UpdatedAtUtc));
            }
            catch (Exception ex) when (ex is not OutOfMemoryException && !ct.IsCancellationRequested) { }
        }
        decimal.TryParse(db.Setting(workspaceId, "monthlyBudgetUsd"), CultureInfo.InvariantCulture, out decimal budget);
        decimal monthSpend = fleetSnapshot?.TotalMonthUsd ?? 0m;
        decimal agent37Spend = fleetSnapshot?.SpendBySource.FirstOrDefault(static s => s.Source == "agent37")?.MonthUsd ?? 0m;
        decimal computeSpend = Math.Max(0m, monthSpend - agent37Spend);
        var costs = new SeededSandboxCostBreakdown(monthSpend, computeSpend, agent37Spend, 0, rows.Sum(s => s.DiskGb), budget);
        if (Http is { } http) http.Items[typeof(SeededSandboxCostBreakdown)] = costs;
        return new(rows, monthSpend, budget, rows.Count(x => x.State == SandboxState.Running), rows.Count(x => x.State == SandboxState.Sleeping), db.Revision(workspaceId));
    }

    public SeededSandboxCostBreakdown GetSandboxCostBreakdown() =>
        Http?.Items[typeof(SeededSandboxCostBreakdown)] as SeededSandboxCostBreakdown ?? new(0, 0, 0, 0, 0, 0);

    public ValueTask<IReadOnlyList<AuditEntryProjection>> GetAuditEntriesAsync(WorkspaceId workspaceId, int limit = 100, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        using var db = store.Open();
        return ValueTask.FromResult<IReadOnlyList<AuditEntryProjection>>(db.Query("""
            SELECT id,actor_id,action,target,detail,created_at_ms FROM app_audit_log WHERE workspace_id=$0 ORDER BY id DESC LIMIT $1
            """, r => new AuditEntryProjection("audit-" + r.GetInt64(0), workspaceId, r.Optional(1) is { } id ? new UserId(id) : null,
                null, r.GetString(2), r.GetString(3), r.GetString(4), default, r.Date(5)), workspaceId.Value, Math.Clamp(limit, 0, 10000)));
    }

    public ValueTask<AnalyticsPageProjection> GetAnalyticsPageAsync(WorkspaceId workspaceId, DateTimeOffset windowStart, DateTimeOffset windowEnd,
        CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        using var db = store.Open();
        object[] args = [workspaceId.Value, windowStart.ToUnixTimeMilliseconds(), windowEnd.ToUnixTimeMilliseconds()];
        var models = db.Query("""
            SELECT model,sum(input),sum(output),sum(cached),sum(cost),count(*) FROM app_usage
            WHERE workspace_id=$0 AND created_at_ms BETWEEN $1 AND $2 GROUP BY model
            """, r => (Model: new SeededModelCostBreakdown(r.GetString(0), r.GetInt64(1), r.GetInt64(3), r.GetInt64(2),
                r.GetInt64(1) == 0 ? 0 : 100d * r.GetInt64(3) / r.GetInt64(1), r.GetDecimal(4)), Count: r.GetInt32(5)), args);
        var days = db.Query("""
            SELECT date(created_at_ms/1000,'unixepoch'),sum(cost),sum(input+output),coalesce(100.0*sum(cached)/nullif(sum(input),0),0)
            FROM app_usage WHERE workspace_id=$0 AND created_at_ms BETWEEN $1 AND $2 GROUP BY 1 ORDER BY 1
            """, r => (Date: r.GetString(0), Cost: r.GetDecimal(1), Tokens: r.GetDecimal(2), Cache: r.GetDecimal(3)), args);
        var detail = new SeededAnalyticsDetail(models.Select(m => m.Model).ToArray(),
            days.Select(d => new AnalyticsSeriesPoint(d.Date, d.Cache)).ToArray(), days.Select(d => new AnalyticsSeriesPoint(d.Date, d.Tokens)).ToArray(), 0, 0);
        if (Http is { } http) http.Items[typeof(SeededAnalyticsDetail)] = detail;
        return ValueTask.FromResult(new AnalyticsPageProjection(windowStart, windowEnd, models.Sum(m => m.Count), 0, 0,
            models.Sum(m => m.Model.InputTokens), models.Sum(m => m.Model.OutputTokens), models.Sum(m => m.Model.EstimatedCostUsd), 0,
            days.Select(d => new AnalyticsSeriesPoint(d.Date, d.Cost)).ToArray(), db.Revision(workspaceId)));
    }

    public SeededAnalyticsDetail GetAnalyticsDetail() =>
        Http?.Items[typeof(SeededAnalyticsDetail)] as SeededAnalyticsDetail ?? new([], [], [], 0, 0);

    public async ValueTask<EventsPageProjection> GetEventsPageAsync(WorkspaceId workspaceId, ProjectId? projectId = null, CancellationToken ct = default)
    {
        using var db = store.Open();
        var projects = db.Query("SELECT project_id FROM app_projects WHERE workspace_id=$0 AND ($1 IS NULL OR project_id=$1)",
            r => new ProjectId(r.GetString(0)), workspaceId.Value, projectId?.Value);
        List<EventHandlerDescriptor> descriptors = [];
        if (services.GetService<IEventHandlerRuntime>() is { } runtime)
            foreach (var project in projects) descriptors.AddRange(await runtime.ListHandlersAsync(project, ct));
        if (Http is { } http) http.Items[typeof(EventHandlerDescriptor)] = descriptors;
        var handlers = descriptors.Select(h => new EventHandlerDescriptorSummary(h.HandlerId, h.VersionId, h.Name, h.Version, h.Source,
            h.Status, h.TypeChecked, h.ConsecutiveFailures, 0, h.UpdatedAt)).ToArray();
        var recent = db.Query("""
            SELECT event_id,kind,operation,routing,created_at_ms FROM app_events
            WHERE workspace_id=$0 AND ($1 IS NULL OR project_id=$1) ORDER BY created_at_ms DESC LIMIT 100
            """, r => new RecentEventSummary(new(r.GetString(0)), r.GetString(1), "web", Enum.Parse<EventRouting>(r.GetString(3), true),
                r.GetString(2), r.Date(4)), workspaceId.Value, projectId?.Value);
        if (db.Has("routing_decisions"))
            recent.AddRange(db.Query("""
                SELECT d.event_id,d.event_type,d.decision,d.decided_at_ms FROM routing_decisions d JOIN app_projects p USING(project_id)
                WHERE p.workspace_id=$0 AND ($1 IS NULL OR p.project_id=$1) ORDER BY d.decided_at_ms DESC LIMIT 100
                """, r => new RecentEventSummary(new(r.GetString(0)), r.GetString(1), "bus", Enum.Parse<EventRouting>(r.GetString(2), true),
                    r.GetString(2), r.Date(3)), workspaceId.Value, projectId?.Value));
        var page = new EventsPageProjection(projectId, handlers, recent.DistinctBy(r => r.EventId).OrderByDescending(r => r.OccurredAt).Take(100).ToArray(), 0,
            handlers.Count(h => h.Status == EventHandlerStatus.AutoDisabled), db.Revision(workspaceId));
        if (Http is { } context) context.Items[typeof(EventsPageProjection)] = page;
        return page;
    }

    public IReadOnlyList<SeededEventHandlerDetail> GetEventHandlerDetails() =>
        Http?.Items[typeof(EventHandlerDescriptor)] is List<EventHandlerDescriptor> handlers
            ? handlers.Select(h => new SeededEventHandlerDetail(h.HandlerId, h.VersionId, h.Name, h.Name, h.Version, h.Source, h.Status,
                h.Capabilities, h.Filters, 0, h.ConsecutiveFailures, string.Join(", ", h.SubscribedEventTypes))).ToArray() : [];

    public IReadOnlyList<SeededWebhookDelivery> GetWebhookDeliveries()
    {
        using var db = store.Open();
        if (Scope is not { } ws || !db.Has("inbox_receipts") || !db.Has("routing_decisions")) return [];
        return db.Query("""
            SELECT i.webhook_id,i.source,i.delivery_id,i.event_name,i.signature_verified,i.content_length,i.received_at_ms,i.status
            FROM inbox_receipts i JOIN routing_decisions d USING(event_id) JOIN app_projects p USING(project_id)
            WHERE p.workspace_id=$0 AND i.webhook_id!='' ORDER BY i.received_at_ms DESC LIMIT 100
            """, r => new SeededWebhookDelivery(new(r.GetString(0)), r.GetString(1), r.GetString(2), r.GetString(3), 0, r.GetBoolean(4),
                r.GetInt64(5), r.Optional(7) ?? "", r.Date(6)), ws.Value);
    }

    public SeededEventReplayTrace GetEventReplayTrace()
    {
        using var db = store.Open();
        if (Scope is { } ws && db.Has("handler_runs") && db.Has("handler_versions") && db.Has("handlers"))
        {
            var trace = db.Query("""
                SELECT r.handler_run_id,h.name,v.version,r.event_id,h.default_routing,r.status FROM handler_runs r
                JOIN handlers h ON h.handler_id=r.handler_id JOIN handler_versions v ON v.handler_version_id=r.handler_version_id
                JOIN app_projects p ON p.project_id=r.project_id WHERE p.workspace_id=$0 AND ($1 IS NULL OR r.handler_run_id=$1)
                ORDER BY r.started_at_ms DESC LIMIT 1
                """, r => new SeededEventReplayTrace(new(r.GetString(0)), r.GetString(1), r.GetInt32(2), r.GetString(3), false,
                    Enum.Parse<EventRouting>(r.GetString(4), true), "", [], [], [r.GetString(5)]), ws.Value, Http?.Request.Query["runId"].FirstOrDefault()).SingleOrDefault();
            if (trace is not null) return trace;
        }
        return new(new("no-runs"), "No recorded runs", 0, "", false, EventRouting.Ignore, "", [], [], ["No matching handler run."]);
    }
}
