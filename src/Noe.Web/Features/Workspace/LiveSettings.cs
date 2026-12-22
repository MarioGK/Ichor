using System.Buffers;
using System.Text;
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
using static Noe.Web.Projections.Live.SqliteLiveWorkspaceStore;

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

    private async ValueTask<DirectoryData> DirectoryForAsync(WorkspaceId ws, bool useRequestCache = true, CancellationToken ct = default)
    {
        if (useRequestCache && Http?.Items[typeof(DirectoryData)] is DirectoryData cached && Scope == ws) return cached;
        if (services.GetService<IIdentityStore>() is not { } identity) return new(null, [], [], []);
        var invites = Keys(ws, "invite.");
        var actor = useRequestCache ? Actor : null;
        var now = Now;
        var data = await identity.ExecuteAsync(tx =>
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
        }, ct);
        if (useRequestCache && Http is { } http && Scope == ws) http.Items[typeof(DirectoryData)] = data;
        return data;
    }

    private DirectoryData DirectoryFor(WorkspaceId ws, bool useRequestCache = true) =>
        DirectoryForAsync(ws, useRequestCache, CancellationToken.None).AsTask().GetAwaiter().GetResult();

    private static string? PrefixUpperBound(string prefix)
    {
        ReadOnlySpan<char> span = prefix.AsSpan();
        int end = span.Length;
        while (end > 0)
        {
            OperationStatus status = Rune.DecodeLastFromUtf16(span[..end], out Rune rune, out int charsConsumed);
            if (status != OperationStatus.Done)
                return null;

            int start = end - charsConsumed;
            if (rune.Value < 0x10FFFF)
            {
                int nextValue = rune.Value == 0xD7FF ? 0xE000 : rune.Value + 1;
                var nextRune = new Rune(nextValue);
                Span<char> nextChars = stackalloc char[2];
                int written = nextRune.EncodeToUtf16(nextChars);
                return string.Concat(span[..start], nextChars[..written]);
            }

            end = start;
        }
        return null;
    }

    private static List<(string Key, string Value)> Keys(Unit db, WorkspaceId ws, string prefix)
    {
        if (PrefixUpperBound(prefix) is { } upper)
        {
            return db.Query("""
                SELECT substr(key,length($1)+1),json_extract(value_json,'$') FROM app_settings_state
                WHERE workspace_id=$0 AND key>=$1 AND key<$2
                """, static r => (r.GetString(0), r.GetString(1)), ws.Value, prefix, upper);
        }

        if (prefix.Length > 0)
        {
            return db.Query("""
                SELECT substr(key,length($1)+1),json_extract(value_json,'$') FROM app_settings_state
                WHERE workspace_id=$0 AND key>=$1 AND substr(key,1,length($1))=$1
                """, static r => (r.GetString(0), r.GetString(1)), ws.Value, prefix);
        }

        return db.Query("""
            SELECT key,json_extract(value_json,'$') FROM app_settings_state
            WHERE workspace_id=$0
            """, static r => (r.GetString(0), r.GetString(1)), ws.Value);
    }

    private List<(string Key, string Value)> Keys(WorkspaceId ws, string prefix)
    {
        using var db = store.OpenRead();
        return Keys(db, ws, prefix);
    }

    private async ValueTask<(string Name, AuthorityMode Mode, string Theme)> WorkspaceAsync(WorkspaceId ws, CancellationToken ct)
    {
        var (configuredName, setup, configuredTheme) = store.Read(db =>
            (db.Setting(ws, "name"), ReadSetup(db, ws), db.Setting(ws, "theme")));
        string name = configuredName ?? (await DirectoryForAsync(ws, ct: ct)).Name ?? ws.Value;
        return (name, services.GetService<IAuthorityLog>()?.Mode ?? setup.Mode, configuredTheme ?? setup.Theme);
    }

    public async ValueTask<IReadOnlyList<PresenceMember>> GetPresenceAsync(WorkspaceId workspaceId, ProjectId? projectId = null, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        var people = (await DirectoryForAsync(workspaceId, ct: ct)).Members;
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

        var vault = principal is { WorkspaceRole: WorkspaceRole.Owner } actor && actor.WorkspaceId == ws
            ? services.GetService<IVaultService>()
            : null;
        var mcpRegistry = services.GetService<IMcpRegistry>();
        var skillRegistry = services.GetService<ISkillRegistry>();
        var snapshots = services.GetService<IShareSnapshotStore>();

        // Snapshot all SQLite rows in one short read transaction before awaiting any external service.
        var dbSnapshot = store.Read(db =>
        {
            List<(SecretScope Scope, string? Id)>? scopes = null;
            if (vault is not null)
            {
                scopes = db.Query("SELECT project_id FROM app_projects WHERE workspace_id=$0",
                    static r => (SecretScope.Project, (string?)r.GetString(0)), ws.Value);
                scopes.Add((SecretScope.Global, null));
                foreach (var (scope, id) in Keys(db, ws, "scope."))
                    if (Enum.TryParse<SecretScope>(scope.Split('.')[0], out var kind))
                        scopes.Add((kind, id.Length == 0 ? null : id));
            }

            HashSet<string>? removedMcp = mcpRegistry is null
                ? null
                : Keys(db, ws, "mcp.removed.")
                    .Where(static x => x.Value == "true")
                    .Select(static x => x.Key)
                    .ToHashSet(StringComparer.Ordinal);

            HashSet<string>? skillIds = null;
            HashSet<string>? removedSkills = null;
            if (skillRegistry is not null)
            {
                var skillEntries = Keys(db, ws, "skill.");
                removedSkills = skillEntries
                    .Where(static x => x.Value == "removed")
                    .Select(static x => x.Key)
                    .ToHashSet(StringComparer.Ordinal);
                skillIds = skillEntries
                    .Where(static x => x.Value != "removed")
                    .Select(static x => x.Key)
                    .ToHashSet(StringComparer.Ordinal);
                if (db.Has("skills"))
                    skillIds.UnionWith(db.Query("""
                        SELECT skill_id FROM skills WHERE deleted_at_ms IS NULL AND
                        (scope_id IS NULL OR scope_id=$0 OR scope_id IN (SELECT project_id FROM app_projects WHERE workspace_id=$0))
                        """, static r => r.GetString(0), ws.Value));
            }

            List<(string Key, LiveThread Thread)>? shareEntries = null;
            if (snapshots is not null)
            {
                shareEntries = [];
                var seenThreads = new Dictionary<string, LiveThread?>(StringComparer.Ordinal);
                foreach (var (key, threadId) in Keys(db, ws, "share."))
                {
                    if (!seenThreads.TryGetValue(threadId, out var thread))
                    {
                        thread = db.Thread(threadId, ws);
                        seenThreads[threadId] = thread;
                    }
                    if (thread is not null)
                        shareEntries.Add((key, thread));
                }
            }

            var policyRules = Keys(db, ws, "policy.").Select(static x => x.Key + " = " + x.Value).ToArray();
            return (Scopes: scopes, RemovedMcp: removedMcp, SkillIds: skillIds, RemovedSkills: removedSkills,
                ShareEntries: shareEntries, PolicyRules: policyRules);
        });

        var directory = await DirectoryForAsync(ws, useRequestCache, ct);
        List<SecretMetadata> secrets = [];
        if (vault is not null && dbSnapshot.Scopes is not null && principal is { } ownerActor)
        {
            foreach (var (scope, id) in dbSnapshot.Scopes.Distinct())
            {
                var result = await vault.ListAsync(ownerActor, scope, id, ct);
                if (result.IsSuccess) secrets.AddRange(result.Value);
            }
        }
        var secretRows = secrets.Select(x => new SeededSecretMetadata(x.SecretId, x.Name, x.Scope, x.KeyId, (int)x.Version,
            Math.Max(0, (Now - x.UpdatedAt).Days), "")).ToArray();

        List<SeededMcpServerItem> mcp = [];
        if (mcpRegistry is not null && dbSnapshot.RemovedMcp is { } removedMcp)
            foreach (var item in await mcpRegistry.ListAsync(ct))
                if (!removedMcp.Contains(item.ServerId.Value))
                    mcp.Add(new(item.ServerId, item.Name, item.Transport.ToString(), 0, true, new Dictionary<string, bool>()));

        List<SeededSkillItem> skills = [];
        if (skillRegistry is not null && dbSnapshot.SkillIds is { } skillIds && dbSnapshot.RemovedSkills is { } removedSkills)
        {
            foreach (var id in skillIds)
                if (!removedSkills.Contains(id) && SkillId.TryParse(id, out var skillId) && await skillRegistry.GetAsync(skillId, ct) is { } skill)
                    skills.Add(new(skill.SkillId, skill.Name, skill.Origin.ToString(), skill.Digest.Value[..12], skill.Revision?.Value ?? "",
                        skill.Permissions, false));
        }

        List<SeededShareLinkMetadata> links = [];
        if (snapshots is not null && dbSnapshot.ShareEntries is { } shareEntries)
        {
            var contents = services.GetService<IShareSnapshotContentStore>();
            foreach (var (key, t) in shareEntries)
            {
                if (!ShareSnapshotId.TryParse(key, out var id) || await snapshots.GetSnapshotAsync(id, ct) is not { Record: var rec }
                    || rec.WorkspaceId != ws) continue;
                var frozen = contents is not null ? await contents.GetAsync(rec.FrozenHtmlRef, ct) : null;
                string title = frozen?.Title ?? t.Title;
                links.Add(new(id, title, t.Project, t.Id, "", "", rec.CreatedBy.Value, frozen?.FrozenAt ?? default, rec.ExpiresAt, rec.RevokedAt is not null));
            }
        }

        var resultData = new SettingsData(
            new(secretRows, mcp, skills, directory.Members, directory.Invites, links, dbSnapshot.PolicyRules), secrets);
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

        if (services.GetService<IIdentityStore>() is { } identity &&
            !await WorkspaceMembershipGuard.IsActiveMemberWithRoleAsync(identity, viewer, ct))
            return new([], [], [], [], [], [], []);

        return (await LoadSettingsAsync(viewer.WorkspaceId, ct, principal, useRequestCache: false)).Detail;
    }

    // Interactive settings only show policy flags. Reading them must not probe peers,
    // enumerate secrets or load the workspace directory a second time.
    internal (AuthorityMode Mode, bool Enabled, bool Frozen, IReadOnlyList<string> Paths) PolicyFor(WorkspaceId ws) =>
        store.Read(db =>
        {
            var mode = services.GetService<IAuthorityLog>()?.Mode ?? ReadSetup(db, ws).Mode;
            return (mode, db.Setting(ws, "policy.autoMerge") == "true",
                db.Setting(ws, "policy.frozen") == "true", (IReadOnlyList<string>)OnboardingCatalog.DefaultProtectedPaths);
        });

    public async ValueTask<SettingsPageProjection> GetSettingsPageAsync(WorkspaceId workspaceId, CancellationToken ct = default)
    {
        var (name, mode, theme) = await WorkspaceAsync(workspaceId, ct);
        var settings = await LoadSettingsAsync(workspaceId, ct, Actor, useRequestCache: true);
        var peers = await GetMeshPeersAsync(ct);
        var (autoMerge, frozen, rev) = store.Read(db => (
            db.Setting(workspaceId, "policy.autoMerge") == "true",
            db.Setting(workspaceId, "policy.frozen") == "true",
            db.Revision(workspaceId)));
        return new(workspaceId, name, mode, autoMerge, frozen, OnboardingCatalog.DefaultProtectedPaths, theme,
            peers.Count(x => x.IsOnline), services.GetService<INoeLiveChatDispatcher>()?.IsConfigured == true ? 1 : 0,
            settings.Detail.Skills.Count, settings.Detail.McpServers.Count, rev);
    }

    internal sealed record Setup(string NodeName, AuthorityMode Mode, string Theme, int[] Steps);

    internal Setup ReadSetup(WorkspaceId ws)
    {
        using var db = store.OpenRead();
        return ReadSetup(db, ws);
    }

    private static Setup ReadSetup(Unit db, WorkspaceId ws) =>
        db.Query("SELECT node_name,authority_mode,theme,completed_steps_json FROM app_onboarding_state WHERE workspace_id=$0",
            static r => new Setup(r.GetString(0), Enum.Parse<AuthorityMode>(r.GetString(1)), r.GetString(2), JsonSerializer.Deserialize<int[]>(r.GetString(3)) ?? []),
            ws.Value).SingleOrDefault() ?? new(Environment.MachineName, AuthorityMode.AnchorAuthoritative, "oled", []);
}
