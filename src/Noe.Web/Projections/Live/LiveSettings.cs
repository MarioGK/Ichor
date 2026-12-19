using System.Text.Json;
using Microsoft.Extensions.DependencyInjection;
using Noe.Abstractions.Mesh;
using Noe.Abstractions.Policy;
using Noe.Contracts.Policy;
using Noe.Contracts.Ui;
using Noe.Identity.Sessions;
using Noe.Identity.Shares;
using Noe.Primitives;
using Noe.Queues.Stream;
using Noe.Web.Pages.Onboarding;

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

    private DirectoryData DirectoryFor(WorkspaceId ws, bool useRequestCache = true)
    {
        if (useRequestCache && Http?.Items[typeof(DirectoryData)] is DirectoryData cached && Scope == ws) return cached;
        if (services.GetService<IIdentityStore>() is not { } identity) return new(null, [], [], []);
        var invites = Keys(ws, "invite.");
        var actor = useRequestCache ? Actor : null;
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
        if (useRequestCache && Http is { } http && Scope == ws) http.Items[typeof(DirectoryData)] = data;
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

    private sealed record SettingsData(SeededWorkspaceDetail Detail, List<SecretMetadata> Metadata);
    private async Task<SettingsData> LoadSettingsAsync(WorkspaceId ws, CancellationToken ct, Principal? principal, bool useRequestCache)
    {
        if (useRequestCache && Http?.Items[typeof(SettingsData)] is SettingsData cached && Scope == ws) return cached;
        using var db = store.Open();
        var directory = DirectoryFor(ws, useRequestCache);
        List<SecretMetadata> secrets = [];
        if (principal is { WorkspaceRole: WorkspaceRole.Owner } actor && actor.WorkspaceId == ws && services.GetService<IVaultService>() is { } vault)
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
        if (services.GetService<IShareSnapshotStore>() is { } snapshots)
            foreach (var (key, threadId) in Keys(ws, "share."))
            {
                if (!ShareSnapshotId.TryParse(key, out var id) || await snapshots.GetSnapshotAsync(id, ct) is not { Record: var rec }
                    || rec.WorkspaceId != ws || db.Thread(threadId, ws) is not { } t) continue;
                var frozen = services.GetService<IShareSnapshotContentStore>() is { } contents ? await contents.GetAsync(rec.FrozenHtmlRef, ct) : null;
                string title = frozen?.Title ?? t.Title;
                links.Add(new(id, title, t.Project, t.Id, "", "", rec.CreatedBy.Value, frozen?.FrozenAt ?? default, rec.ExpiresAt, rec.RevokedAt is not null));
            }
        var rules = Keys(ws, "policy.").Select(x => x.Key + " = " + x.Value).ToArray();
        var resultData = new SettingsData(new(secretRows, mcp, skills, directory.Members, directory.Invites, links, rules), secrets);
        if (useRequestCache && Http is { } http && Scope == ws) http.Items[typeof(SettingsData)] = resultData;
        return resultData;
    }

    public SeededWorkspaceDetail GetWorkspaceDetail()
    {
        if (Scope is not { } ws) return new([], [], [], [], [], [], []);
        if (Http?.Items[typeof(SettingsData)] is SettingsData settings) return settings.Detail;
        var people = DirectoryFor(ws);
        return new([], [], [], people.Members, people.Invites, [], []);
    }

    public async ValueTask<SeededWorkspaceDetail> GetWorkspaceDetailAsync(
        ViewerContext viewer, CancellationToken ct = default, Principal? principal = null)
    {
        ArgumentNullException.ThrowIfNull(viewer);
        ct.ThrowIfCancellationRequested();

        // A circuit keeps its own authenticated identity. It can outlive the original HTTP
        // request or move to another workspace, so request cache entries cannot be reused.
        if (principal is not { Kind: PrincipalKind.User } ||
            principal.UserId != viewer.UserId ||
            principal.WorkspaceId != viewer.WorkspaceId ||
            principal.WorkspaceRole != viewer.Role)
            principal = null;

        if (services.GetService<IIdentityStore>() is { } identity)
        {
            var active = await identity.ExecuteAsync(tx =>
                tx.FindMember(viewer.WorkspaceId, viewer.UserId) is { RemovedAt: null } member &&
                tx.FindUser(viewer.UserId)?.Account is { DisabledAt: null } &&
                member.Role == viewer.Role, ct);
            if (!active)
                return new([], [], [], [], [], [], []);
        }

        return (await LoadSettingsAsync(viewer.WorkspaceId, ct, principal, useRequestCache: false)).Detail;
    }

    // Interactive settings only show policy flags. Reading them must not probe peers,
    // enumerate secrets or load the workspace directory a second time.
    internal (AuthorityMode Mode, bool Enabled, bool Frozen, IReadOnlyList<string> Paths) PolicyFor(WorkspaceId ws)
    {
        var mode = services.GetService<IAuthorityLog>()?.Mode ?? ReadSetup(ws).Mode;
        using var db = store.Open();
        return (mode, db.Setting(ws, "policy.autoMerge") == "true",
            db.Setting(ws, "policy.frozen") == "true", OnboardingCatalog.DefaultProtectedPaths);
    }

    public async ValueTask<SettingsPageProjection> GetSettingsPageAsync(WorkspaceId workspaceId, CancellationToken ct = default)
    {
        var (name, mode, theme) = Workspace(workspaceId);
        var settings = await LoadSettingsAsync(workspaceId, ct, Actor, useRequestCache: true);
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
}
