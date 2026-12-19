using System.Text.Json;
using System.Globalization;
using Noe.Contracts.Events;
using Microsoft.AspNetCore.Components;
using Noe.Abstractions.Ui;
using Noe.Web.Pages.Events;
using Microsoft.Extensions.DependencyInjection;
using Noe.Abstractions.Mesh;
using Noe.Abstractions.Policy;
using Noe.Contracts.Policy;
using Noe.Contracts.Ui;
using Noe.Identity.Sessions;
using Noe.Identity.Shares;
using Noe.Queues.Stream;
using Noe.Web.Components.Primitives;
using Noe.Primitives;
using Noe.Web.Pages.Host;
using Noe.Web.Pages.Onboarding;
using Noe.Web.Pages.Settings;

namespace Noe.Web.Projections.Live;

public sealed partial class SqliteNoeProjectionReader
{
    internal static void InvalidateSettings(Microsoft.AspNetCore.Http.HttpContext http)
    {
        http.Items.Remove(typeof(DirectoryData));
        http.Items.Remove(typeof(SettingsData));
    }

    private sealed record DirectoryData(string? Name, IReadOnlyList<SeededWorkspaceMember> Members,
        IReadOnlyList<DeviceSession> Sessions, IReadOnlyList<SeededWorkspaceInvite> Invites);

    private DirectoryData DirectoryFor(WorkspaceId ws)
    {
        if (Http?.Items[typeof(DirectoryData)] is DirectoryData cached && Scope == ws) return cached;
        if (services.GetService<IIdentityStore>() is not { } identity) return new(null, [], [], []);
        var invites = Keys(ws, "invite.");
        var actor = Actor;
        var now = Now;
        var data = identity.ExecuteAsync(tx =>
        {
            List<SeededWorkspaceMember> members = [];
            List<DeviceSession> sessions = [];
            List<SeededWorkspaceInvite> pending = [];
            foreach (var member in tx.ListMembers(ws).Where(m => m.RemovedAt is null))
            {
                if (tx.FindUser(member.UserId)?.Account is not { DisabledAt: null } user) continue;
                var active = tx.ListSessionsByUser(member.UserId).Where(s => s.Session.RevokedAt is null &&
                    s.Session.ExpiresAt > now && s.AbsoluteExpiresAt > now).Select(s => s.Session).ToArray();
                if (member.UserId == actor?.UserId) sessions.AddRange(active);
                var last = active.Select(s => s.LastSeenAt).DefaultIfEmpty(member.JoinedAt).Max();
                members.Add(new(member.UserId, user.DisplayName, user.Handle, member.Role,
                    active.Any(s => s.LastSeenAt > now.AddMinutes(-3)) ? PresenceState.Online : PresenceState.Away, last));
            }
            foreach (var (id, label) in invites)
                if (tx.FindInvite(id) is { RevokedAt: null, Invite: { UsedAt: null } invite } && invite.WorkspaceId == ws && invite.ExpiresAt > now)
                    pending.Add(new(id, label, invite.Role, invite.CreatedBy.Value, invite.ExpiresAt));
            return new DirectoryData(tx.FindWorkspace(ws)?.Name, members, sessions, pending);
        }, CancellationToken.None).AsTask().GetAwaiter().GetResult();
        if (Http is { } http && Scope == ws) http.Items[typeof(DirectoryData)] = data;
        return data;
    }

    private List<(string Key, string Value)> Keys(WorkspaceId ws, string prefix)
    {
        using var db = store.Open();
        return db.Query("""
            SELECT substr(key,length($1)+1),json_extract(value_json,'$') FROM app_settings_state
            WHERE workspace_id=$0 AND substr(key,1,length($1))=$1
            """, r => (r.GetString(0), r.GetString(1)), ws.Value, prefix);
    }

    private (string Name, AuthorityMode Mode, string Theme) Workspace(WorkspaceId ws)
    {
        using var db = store.Open();
        var setup = ReadSetup(ws);
        return (db.Setting(ws, "name") ?? DirectoryFor(ws).Name ?? ws.Value,
            services.GetService<IAuthorityLog>()?.Mode ?? setup.Mode, db.Setting(ws, "theme") ?? setup.Theme);
    }

    public async ValueTask<IReadOnlyList<PresenceMember>> GetPresenceAsync(WorkspaceId workspaceId, ProjectId? projectId = null, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        var people = DirectoryFor(workspaceId).Members;
        var active = people.Where(m => m.Presence != PresenceState.Away).ToDictionary(m => m.UserId,
            m => new PresenceMember(m.UserId, m.DisplayName, null, m.Presence, LastSeenAt: m.LastActiveAt));
        if (services.GetService<SqliteEventStream>() is { } stream)
        {
            var entries = await stream.ListPresenceAsync(workspaceId, projectId, ct: ct);
            foreach (var entry in entries.Where(e => e.LastSeenAt > Now.AddMinutes(-3)).OrderBy(e => e.LastSeenAt))
            {
                string label = people.FirstOrDefault(m => m.UserId == entry.UserId)?.DisplayName ?? entry.UserId.Value;
                var state = entry.State == PresenceState.Typing && entry.TypingUntil <= Now ? PresenceState.Online : entry.State;
                active[entry.UserId] = new(entry.UserId, label, null, state, entry.ProjectId, entry.ThreadId, entry.TypingUntil, entry.LastSeenAt);
            }
        }
        return active.Values.ToArray();
    }

    private sealed record SettingsData(SeededWorkspaceDetail Detail, List<SecretMetadata> Metadata, List<ShareLinkRowView> Shares);
    private async Task<SettingsData> LoadSettingsAsync(WorkspaceId ws, CancellationToken ct)
    {
        if (Http?.Items[typeof(SettingsData)] is SettingsData cached && Scope == ws) return cached;
        using var db = store.Open();
        var directory = DirectoryFor(ws);
        List<SecretMetadata> secrets = [];
        if (Actor is { WorkspaceRole: WorkspaceRole.Owner } actor && actor.WorkspaceId == ws && services.GetService<IVaultService>() is { } vault)
        {
            var scopes = db.Query("SELECT project_id FROM app_projects WHERE workspace_id=$0", r => (SecretScope.Project, (string?)r.GetString(0)), ws.Value);
            scopes.Add((SecretScope.Global, null));
            foreach (var (scope, id) in Keys(ws, "scope."))
                if (Enum.TryParse<SecretScope>(scope.Split('.')[0], out var kind)) scopes.Add((kind, id.Length == 0 ? null : id));
            foreach (var (scope, id) in scopes.Distinct())
            {
                var result = await vault.ListAsync(actor, scope, id, ct);
                if (result.IsSuccess) secrets.AddRange(result.Value);
            }
        }
        var secretRows = secrets.Select(x => new SeededSecretMetadata(x.SecretId, x.Name, x.Scope, x.KeyId, (int)x.Version,
            Math.Max(0, (Now - x.UpdatedAt).Days), "")).ToArray();
        List<SeededMcpServerItem> mcp = [];
        if (services.GetService<IMcpRegistry>() is { } registry)
            foreach (var item in await registry.ListAsync(ct))
                if (db.Setting(ws, "mcp.removed." + item.ServerId.Value) != "true")
                    mcp.Add(new(item.ServerId, item.Name, item.Transport.ToString(), 0, true, new Dictionary<string, bool>()));
        List<SeededSkillItem> skills = [];
        if (services.GetService<ISkillRegistry>() is { } skillRegistry)
        {
            var ids = Keys(ws, "skill.").Select(p => p.Key).ToHashSet();
            if (db.Has("skills"))
                ids.UnionWith(db.Query("""
                    SELECT skill_id FROM skills WHERE deleted_at_ms IS NULL AND
                    (scope_id IS NULL OR scope_id=$0 OR scope_id IN (SELECT project_id FROM app_projects WHERE workspace_id=$0))
                    """, r => r.GetString(0), ws.Value));
            foreach (var id in ids)
                if (SkillId.TryParse(id, out var skillId) && db.Setting(ws, "skill." + id) != "removed" && await skillRegistry.GetAsync(skillId, ct) is { } skill)
                    skills.Add(new(skill.SkillId, skill.Name, skill.Origin.ToString(), skill.Digest.Value[..12], skill.Revision?.Value ?? "",
                        skill.Permissions, false));
        }
        List<SeededShareLinkMetadata> links = [];
        List<ShareLinkRowView> shareRows = [];
        if (services.GetService<IShareSnapshotStore>() is { } snapshots)
            foreach (var (key, threadId) in Keys(ws, "share."))
            {
                if (!ShareSnapshotId.TryParse(key, out var id) || await snapshots.GetSnapshotAsync(id, ct) is not { Record: var rec }
                    || rec.WorkspaceId != ws || db.Thread(threadId, ws) is not { } t) continue;
                var frozen = services.GetService<IShareSnapshotContentStore>() is { } contents ? await contents.GetAsync(rec.FrozenHtmlRef, ct) : null;
                string title = frozen?.Title ?? t.Title;
                links.Add(new(id, title, t.Project, t.Id, "", "", rec.CreatedBy.Value, frozen?.FrozenAt ?? default, rec.ExpiresAt, rec.RevokedAt is not null));
                shareRows.Add(new(key, "", title, threadId, rec.CreatedBy.Value, rec.ExpiresAt?.ToString("u") ?? "No expiry",
                    rec.ViewCount, rec.PublicRoute, rec.RevokedAt is not null));
            }
        var rules = Keys(ws, "policy.").Select(x => x.Key + " = " + x.Value).ToArray();
        var resultData = new SettingsData(new(secretRows, mcp, skills, directory.Members, directory.Invites, links, rules), secrets, shareRows);
        if (Http is { } http && Scope == ws) http.Items[typeof(SettingsData)] = resultData;
        return resultData;
    }

    public SeededWorkspaceDetail GetWorkspaceDetail()
    {
        if (Scope is not { } ws) return new([], [], [], [], [], [], []);
        if (Http?.Items[typeof(SettingsData)] is SettingsData settings) return settings.Detail;
        var people = DirectoryFor(ws);
        return new([], [], [], people.Members, people.Invites, [], []);
    }

    public async ValueTask<SettingsPageProjection> GetSettingsPageAsync(WorkspaceId workspaceId, CancellationToken ct = default)
    {
        var (name, mode, theme) = Workspace(workspaceId);
        var settings = await LoadSettingsAsync(workspaceId, ct);
        using var db = store.Open();
        return new(workspaceId, name, mode, db.Setting(workspaceId, "policy.autoMerge") == "true",
            db.Setting(workspaceId, "policy.frozen") == "true", OnboardingCatalog.DefaultProtectedPaths, theme,
            GetMeshPeers().Count(x => x.IsOnline), services.GetService<INoeLiveChatDispatcher>()?.IsConfigured == true ? 1 : 0,
            settings.Detail.Skills.Count, settings.Detail.McpServers.Count, db.Revision(workspaceId));
    }

    internal sealed record Setup(string NodeName, AuthorityMode Mode, string Theme, int[] Steps);
    internal Setup ReadSetup(WorkspaceId ws)
    {
        using var db = store.Open();
        return db.Query("SELECT node_name,authority_mode,theme,completed_steps_json FROM app_onboarding_state WHERE workspace_id=$0",
            r => new Setup(r.GetString(0), Enum.Parse<AuthorityMode>(r.GetString(1)), r.GetString(2), JsonSerializer.Deserialize<int[]>(r.GetString(3)) ?? []),
            ws.Value).SingleOrDefault() ?? new(Environment.MachineName, AuthorityMode.AnchorAuthoritative, "oled", []);
    }

    // Supply the optional view overrides explicitly. Several component defaults are examples for the demo.
    internal async ValueTask<NoeMainModel> WithLiveDetailsAsync(NoeMainModel main, ViewerContext viewer, CancellationToken ct)
    {
        var ws = viewer.WorkspaceId;
        var route = main.Route;
        if (main.ThreadId is { } thread && route.Kind is NoeAppPageKind.Project or NoeAppPageKind.Thread)
            return WithQueuedDrafts(main, thread, viewer);
        if (route.Kind is NoeAppPageKind.Events or NoeAppPageKind.EventDebugger)
        {
            var handlers = GetEventHandlerDetails();
            var tab = EventsDisplayHelpers.NormalizeTab(route.Tab);
            if ((route.Kind == NoeAppPageKind.EventDebugger || tab == "debugger") && handlers.Count == 0)
                return main with
                {
                    Content = NoeFragments.Component<NoeEmptyState>(("Title", "No event handlers"),
                    ("Body", "Register a handler to inspect runs and test an event."), ("ActionLabel", "View events"), ("ActionHref", "/events"))
                };
            var projection = Http?.Items[typeof(EventsPageProjection)] as EventsPageProjection;
            var trace = GetEventReplayTrace();
            using var eventsDb = store.Open();
            if (route.Kind == NoeAppPageKind.EventDebugger)
                return main with
                {
                    Content = NoeFragments.Component<EventDebuggerView>(("Handlers", projection?.Handlers),
                    ("HandlerDetails", handlers), ("Trace", trace), ("Deliveries", GetWebhookDeliveries()), ("SamplePayloadJson", "{}"),
                    ("RecentEvents", projection?.RecentEvents), ("SelectedRunId", route.Get("runId")), ("SelectedHandlerId", route.Get("handler")))
                };
            var webhookKeys = new List<WebhookSecretMetadataView>();
            if (tab == "webhooks" && viewer.Role == WorkspaceRole.Owner)
            {
                var webhookSettings = await LoadSettingsAsync(ws, ct);
                webhookKeys.AddRange(webhookSettings.Metadata.Where(m => m.Scope == SecretScope.Webhook || m.Name.EndsWith("_WEBHOOK_SECRET", StringComparison.Ordinal))
                    .Select(m => new WebhookSecretMetadataView(m.Name, "", m.KeyId.Value, (int)m.Version, "Stored", "", m.UpdatedAt.ToString("u"))));
            }
            if (webhookKeys.Count == 0) webhookKeys.Add(new("—", "", "", 0, "No visible webhook keys", "", ""));
            return main with
            {
                Content = NoeFragments.Component<EventsWebhooksView>(("Projection", projection), ("HandlerDetails", handlers),
                ("ActiveTab", tab), ("ReplayTrace", trace), ("SamplePayloadJson", "{}"), ("WebhookSecrets", webhookKeys), ("Deliveries", GetWebhookDeliveries()),
                ("PublicWebhookHost", eventsDb.Setting(ws, "publicWebhookHost") ?? ""), ("PrivateUiHost", eventsDb.Setting(ws, "privateUiHost") ?? ""),
                ("ProjectSlug", route.Get("project")), ("SelectedHandlerId", route.Get("handler")), ("SelectedDeliveryId", route.Get("deliveryId")),
                ("SelectedRunId", route.Get("runId")))
            };
        }
        if (route.Kind is not (NoeAppPageKind.Settings or NoeAppPageKind.Onboarding)) return main;
        using var db = store.Open();
        var setup = ReadSetup(ws);
        if (route.Kind == NoeAppPageKind.Onboarding)
        {
            var readiness = GetOnboardingReadiness();
            var step = Math.Clamp(route.GetInt("step") ?? 1, 1, OnboardingCatalog.TotalSteps);
            var credentials = step is 3 or 4 ? (await LoadSettingsAsync(ws, ct)).Metadata.Where(m => m.Scope == SecretScope.Global)
                .Select(m => m.Name).ToHashSet(StringComparer.Ordinal) : [];
            var runtime = Http?.Items[typeof(LiveRuntimeReadiness)] as LiveRuntimeReadiness;
            var protection = Http?.Items[typeof(GitHubBranchProtection)] as GitHubBranchProtection;
            var budget = decimal.TryParse(db.Setting(ws, "monthlyBudgetUsd"), CultureInfo.InvariantCulture, out var savedBudget)
                ? savedBudget : OnboardingCatalog.DefaultMonthlyBudgetUsd;
            static OnboardingReadinessItem Check(string id, string label, string detail, string icon, bool ok) =>
                new(id, label, detail, icon, ok, ok ? "Ready" : "Unavailable");
            OnboardingReadinessItem[] checks = [
                Check("netbird","NetBird","Mesh connection","shield",readiness.NetBird),
                Check("vault","Vault","Vault health probe","lock",readiness.Vault),
                Check("agent37","Agent 37","Sandbox inventory","server",readiness.Agent37),
                Check("github-app","GitHub App","Delivery API","git-merge",readiness.GitHub),
                Check("sqlite-wal","SQLite","Workspace schema and WAL","layers",readiness.Sqlite),
                Check("golden-image","Golden Image","Credential-free snapshot","cpu",readiness.GoldenImage),
                Check("chat","Chat provider",runtime?.ChatStatus ?? "Provider configuration","cpu",runtime?.ChatConfigured==true)
            ];
            var wizard = NoeFragments.Component<OnboardingWizardView>(
                ("ReadinessChecks", checks), ("MonthlyBudgetUsd", budget),
                ("GitHubProtectionVerified", protection?.Protected == true), ("MergeQueueDetected", protection?.UsesMergeQueue == true),
                ("Agent37KeyConfigured", credentials.Contains("AGENT37_MANAGEMENT_TOKEN")),
                ("GitHubSecretsConfigured", credentials.Contains("GITHUB_APP_PRIVATE_KEY") && credentials.Contains("GITHUB_WEBHOOK_SECRET")),
                ("Step", step), ("CompletedSteps", setup.Steps),
                ("Theme", viewer.Theme), ("NodeName", setup.NodeName), ("AuthorityMode", setup.Mode), ("Readiness", readiness),
                ("SelectedRepository", db.Setting(ws, "repository") ?? ""), ("AvailableRepositories", Array.Empty<string>()),
                ("SelectedProjectSlug", db.Setting(ws, "firstProject")), ("GitHubAppId", db.Setting(ws, "githubAppId")),
                ("GitHubInstallationId", db.Setting(ws, "githubInstallationId")), ("NetBirdMode", db.Setting(ws, "netbirdMode")),
                ("NetBirdManagementUrl", db.Setting(ws, "managementUrl")), ("PrivateUiHost", db.Setting(ws, "privateUiHost") ?? ""),
                ("PublicWebhookHost", db.Setting(ws, "publicWebhookHost") ?? ""), ("NetBirdValidationPassed", readiness.NetBird),
                ("SelectedFlashProfile", db.Setting(ws, "flashProfile")), ("SelectedAccentHex", db.Setting(ws, "accentColor")),
                ("TrustGroup", db.Setting(ws, "trustGroup")));
            // The wizard uses named controls, but its Continue action sends only signals.
            // Bind this action to the enclosing form so credentials never become shared signals.
            using var html = new StringWriter();
            await services.GetRequiredService<IRazorFragmentRenderer>().RenderAsync<FragmentHost>(html,
                ParameterView.FromDictionary(new Dictionary<string, object?> { [nameof(FragmentHost.ChildContent)] = wizard }), ct);
            var rendered = html.ToString();
            if (!rendered.Contains("<form", StringComparison.OrdinalIgnoreCase))
            {
                string action = $"/cmd/onboarding/step-{step}";
                rendered = rendered.Replace($"@post(&#x27;{action}&#x27;)", $"@post(&#x27;{action}&#x27;, {{contentType: &#x27;form&#x27;}})", StringComparison.Ordinal)
                    .Replace($"@post('{action}')", $"@post('{action}', {{contentType: 'form'}})", StringComparison.Ordinal);
                rendered = $"""<form method="post" action="{action}" autocomplete="off">{rendered}</form>""";
            }
            return main with { Content = builder => builder.AddMarkupContent(0, rendered) };
        }
        var settings = await GetSettingsPageAsync(ws, ct);
        var data = await LoadSettingsAsync(ws, ct);
        var peers = GetMeshPeers();
        var sessions = DirectoryFor(ws).Sessions.Select(s => new DeviceSessionRowView(s.SessionId.Value, s.DeviceId, "device",
            s.MeshPeerRef?.Value ?? "", s.CreatedAt.ToString("u"), s.LastSeenAt.ToString("u"), s.ExpiresAt.ToString("u"),
            s.SessionId == Actor?.SessionId && viewer.StepUpActive, s.UserAgentDigest.Value, s.SessionId == Actor?.SessionId)).ToArray();
        var secrets = data.Metadata.Select(s => new SecretRowView(s.SecretId.Value, s.Name, s.Scope, s.ScopeId, s.KeyId.Value, (int)s.Version,
            1, s.Scope == SecretScope.Global, s.UpdatedAt.ToString("u"), "")).ToArray();
        var policy = new PolicyView(0, "", "", settings.AutoMergeEnabled, settings.AutoMergeFrozen, "", false, false, 0, [], [],
            settings.DefaultProtectedPaths, data.Detail.PolicyRules, [], []);
        var authority = services.GetService<IAuthorityLog>();
        var node = new NodeIdentityView("", setup.NodeName, authority?.IsAuthority == true ? NodeRole.Anchor : NodeRole.Desktop,
            settings.AuthorityMode, "", typeof(LiveServices).Assembly.GetName().Version?.ToString() ?? "", true, authority?.IsAuthority == true, "");
        return main with
        {
            Content = NoeFragments.Component<SettingsHubView>(
            ("ActiveTab", route.Tab), ("Settings", settings), ("WorkspaceDetail", data.Detail), ("Viewer", viewer), ("MeshPeers", peers),
            ("SecretRows", secrets), ("DeviceSessions", sessions), ("NodeIdentity", node), ("PolicyView", policy),
            ("ShareLinkRows", data.Shares), ("ModelProfiles", Array.Empty<FlashRouterProfileView>()),
            ("DriveLearningApprovalRequired", db.Setting(ws, "driveApproval") != "false"))
        };
    }
}
