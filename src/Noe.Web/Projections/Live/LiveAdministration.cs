using System.Text.Json;
using System.Text;
using System.Security.Cryptography;
using Microsoft.Extensions.DependencyInjection;
using Noe.Abstractions.Policy;
using Noe.Abstractions.Events;
using Noe.Contracts.Events;
using Noe.Contracts.Policy;
using Noe.Identity.Sessions;
using Noe.Primitives;
using Noe.Web.Pages.Host;
using Noe.Web.Pages.Onboarding;
using Noe.Web.Projections.Live;

namespace Noe.Web.Endpoints;

public static partial class NoeAppEndpoints
{
    private static string CopyShareScript(string path) =>
        $"window.prompt('Copy the snapshot link',new URL({JsString(path)},location.origin).href)";

    private static async ValueTask<CommandReply> DocumentAsync(CommandContext c, string action)
    {
        if (await LiveProjectAsync(c) is not { } project) return CommandReply.NotFound;
        if (action == "share")
        {
            using var db = c.Store.Open();
            if (db.Text("SELECT page_id FROM app_library_pages WHERE project_id=$0 AND page_id=$1", project.ProjectId.Value, c.Route("pageId")) is null)
                return CommandReply.NotFound;
            if (c.Services.GetService<IShareSnapshotService>() is not { } shares) return CommandReply.Unavailable;
            var expiry = c.Services.GetRequiredService<TimeProvider>().GetUtcNow().AddDays(7);
            var request = new ShareSnapshotRequest(c.WorkspaceId, ShareSnapshotKind.Page, c.Route("pageId")!, expiry);
            var frozen = await shares.FreezeAsync(c.Actor, request, c.Ct);
            if (!frozen.IsSuccess) return ServiceFailure(frozen.Error);
            var token = await shares.CreateTokenAsync(c.Actor, frozen.Value.SnapshotId, expiry, c.Ct);
            if (!token.IsSuccess) return ServiceFailure(token.Error);
            c.Live!.Set(c.Viewer, "share." + frozen.Value.SnapshotId.Value, project.BotThreadId.Value);
            return c.Commit(new(201, Json(w =>
            {
                w.WriteString("snapshotId", frozen.Value.SnapshotId.Value);
                w.WriteString("url", "/s/" + Uri.EscapeDataString(token.Value));
            }), Refresh: true, Script: CopyShareScript("/s/" + Uri.EscapeDataString(token.Value))));
        }
        bool page = action is "page" or "update" or "pin";
        if (action == "save" && c.Viewer.Role != WorkspaceRole.Owner)
        {
            using var db = c.Store.Open();
            if (db.Setting(c.WorkspaceId, "driveApproval") != "false") action = "propose";
        }
        var result = c.Live!.Document(c.Viewer, project.ProjectId, action, c.Route("proposalId") ?? c.Route("pageId") ??
            c.Input.Get(page ? "pageId" : "docId"), c.Input.Get(page ? "slug" : "path"), c.Input.Get("title"),
            c.Input.Get("content") ?? c.Input.Get("markdown"), c.Input.Get("expectedVersion") ?? c.Input.Get("version"), c.Input.GetBool("pinned"));
        string json = Json(w =>
        {
            w.WriteBoolean("ok", true);
            w.WriteString(page ? "pageId" : action == "propose" ? "proposalId" : "docId", result.Id);
            w.WriteString("path", result.Path);
            w.WriteNumber("version", result.Version);
            if (page) w.WriteBoolean("pinned", result.Pinned);
        });
        return await c.PublishCommittedAsync(CommandReply.Accepted(bodyJson: json),
            async ct => await c.PublishAsync(page ? "library.updated" : "drive.updated", json, ct, project.ProjectId));
    }

    private static async ValueTask<CommandReply> RevokeSessionAsync(CommandContext c)
    {
        if (!SessionId.TryParse(c.Route("sessionId"), out var session)) return CommandReply.NotFound;
        if (c.Services.GetService<IIdentitySessionService>() is not { } identity) return CommandReply.Unavailable;
        var result = await identity.RevokeSessionAsync(c.Actor, session, c.Ct);
        if (!result.IsSuccess) return ServiceFailure(result.Error);
        return c.Commit(CommandReply.Accepted());
    }

    private static async ValueTask<CommandReply> LiveActionAsync(CommandContext c, string action)
    {
        if (action.StartsWith("events", StringComparison.Ordinal)) return await LiveEventAsync(c, action);
        if (action.StartsWith("mcp/", StringComparison.Ordinal) || action.StartsWith("skills/", StringComparison.Ordinal))
            return await RegistryAsync(c, action);
        var live = c.Live!;
        if (action is "workspace.invite" or "members/invite")
        {
            if (c.Services.GetService<IIdentitySessionService>() is not { } identity) return CommandReply.Unavailable;
            if (!Enum.TryParse<WorkspaceRole>(c.Input.Get("role") ?? "viewer", true, out var role) || !Enum.IsDefined(role)
                || !int.TryParse(c.Input.Get("ttlHours") ?? "24", out int ttl) || ttl is < 1 or > 72)
                return CommandReply.Error(400, "invalid_invite");
            var result = await identity.CreateInviteAsync(c.Actor, c.WorkspaceId, role, TimeSpan.FromHours(ttl), c.Ct);
            if (!result.IsSuccess) return ServiceFailure(result.Error);
            string inviteId = result.Value.Invite.InviteId;
            live.Set(c.Viewer, "invite." + inviteId, Truncate(c.Input.Get("target"), 200) ?? inviteId);
            return c.Commit(new(201, Json(w =>
            {
                w.WriteString("inviteId", inviteId);
                w.WriteString("token", result.Value.Token);
                w.WriteString("expiresAt", result.Value.Invite.ExpiresAt);
            }), Refresh: true, Script: $"window.prompt('Copy the single-use invite token',{JsString(result.Value.Token)})"));
        }
        if (c.Route("memberId") is { } memberId)
        {
            if (!UserId.TryParse(memberId, out var member)) return CommandReply.NotFound;
            if (c.Services.GetService<IIdentitySessionService>() is not { } identity) return CommandReply.Unavailable;
            bool remove = action.EndsWith("/remove", StringComparison.Ordinal);
            if ((!Enum.TryParse<WorkspaceRole>(c.Input.Get("role"), true, out var role) || !Enum.IsDefined(role)) && !remove)
                return CommandReply.Error(400, "invalid_role");
            var result = remove ? await identity.RemoveMemberAsync(c.Actor, c.WorkspaceId, member, c.Ct)
                : await identity.SetRoleAsync(c.Actor, c.WorkspaceId, member, role, c.Ct);
            if (!result.IsSuccess) return ServiceFailure(result.Error);
        }
        else if (c.Route("inviteId") is { } invite)
        {
            if (c.Services.GetService<IIdentitySessionService>() is not IdentitySessionService identity)
                return CommandReply.Unavailable;
            var result = await identity.RevokeInviteAsync(c.Actor, invite, c.Ct);
            if (!result.IsSuccess) return ServiceFailure(result.Error);
        }
        else switch (action)
            {
                case "workspace/settings/drive-approval" or "settings/drive-approval":
                    live.Set(c.Viewer, "driveApproval", c.Input.GetBool("enabled") == true ? "true" : "false");
                    break;
                case "policy.freeze" or "policy.unfreeze":
                    live.Set(c.Viewer, "policy.frozen", action == "policy.freeze" ? "true" : "false");
                    break;
                case "policy/auto-merge/toggle":
                    c.Store.Write(db =>
                    {
                        db.Set(c.WorkspaceId, "policy.autoMerge", db.Setting(c.WorkspaceId, "policy.autoMerge") == "true" ? "false" : "true", c.Store.Now);
                        db.Audit(c.Viewer, "policy.toggle", "policy.autoMerge", c.Store.Now);
                        return true;
                    });
                    break;
                case "policy/save":
                    live.Set(c.Viewer, "policy.rules", c.Input.Get("rules") ?? c.Input.Get("policy") ?? throw new LiveCommandException("missing_policy"));
                    break;
                case "settings/general":
                    live.Set(c.Viewer, "name", LiveWorkspaceMutator.Required(c.Input.Get("name") ?? c.Input.Get("workspaceName"), "name"));
                    break;
                default: return CommandReply.Unavailable;
            }
        return await c.PublishCommittedAsync(CommandReply.Accepted(bodyJson: Json(w => w.WriteBoolean("ok", true))),
            async ct => await c.PublishAsync("settings.updated", "{}", ct));
    }

    private static async ValueTask<CommandReply> LiveOnboardingAsync(CommandContext c)
    {
        string step = c.Route("step") ?? "";
        if (step == "github/manifest")
        {
            using var db = c.Store.Open();
            var host = db.Setting(c.WorkspaceId, "publicWebhookHost");
            if (Uri.CheckHostName(host) == UriHostNameType.Unknown ||
                string.Equals(host, db.Setting(c.WorkspaceId, "privateUiHost"), StringComparison.OrdinalIgnoreCase))
                return CommandReply.Error(400, "public_webhook_host_required");
            var manifest = JsonSerializer.Serialize(new
            {
                name = "Noe",
                url = $"https://{host}",
                @public = false,
                hook_attributes = new { url = $"https://{host}/hooks/github", active = true },
                default_permissions = new { contents = "read", pull_requests = "read", checks = "write", administration = "read" },
                default_events = new[] { "pull_request", "check_run", "push" }
            });
            return new(200, manifest, Script: $"window.prompt('Copy the GitHub App manifest',{JsString(manifest)})");
        }
        if (step == "github/verify")
        {
            using var db = c.Store.Open();
            var repository = c.Input.Get("repository") ?? db.Setting(c.WorkspaceId, "repository");
            var branch = c.Input.Get("branch") ?? "main";
            if (repository?.Split('/') is not [{ Length: > 0 }, { Length: > 0 }] ||
                repository.Any(ch => !char.IsAsciiLetterOrDigit(ch) && ch is not ('-' or '_' or '.' or '/')) ||
                repository.Split('/').Any(s => s is "." or "..")) return CommandReply.Error(400, "repository_required");
            if (c.Services.GetService<IGitHubAppClient>() is not { } client) return CommandReply.Unavailable;
            try
            {
                var protection = await client.GetBranchProtectionAsync(repository, branch, c.Ct).WaitAsync(TimeSpan.FromSeconds(5), c.Ct);
                c.Http.Items[typeof(GitHubBranchProtection)] = protection;
                return new(200, JsonSerializer.Serialize(protection, JsonSerializerOptions.Web), Refresh: true);
            }
            catch (Exception ex) when (ex is not OutOfMemoryException && !c.Ct.IsCancellationRequested)
            {
                return CommandReply.Error(503, "github_probe_failed");
            }
        }
        if (step is "netbird/validate" or "agent37/test" or "readiness")
        {
            var report = await c.Services.GetRequiredService<INoeRuntimeReadinessProvider>().CheckAsync(c.Ct);
            c.Http.Items[typeof(LiveRuntimeReadiness)] = report;
            return new(200, JsonSerializer.Serialize(report, JsonSerializerOptions.Web), true);
        }
        if (!int.TryParse(step.Replace("step-", "", StringComparison.Ordinal), out int current) || current is < 1 or > 6)
            return CommandReply.NotFound;
        if (!c.Actor.IsInstanceAdmin && !string.IsNullOrWhiteSpace(c.Input.Get("repoPath")))
            return CommandReply.Error(403, "instance_admin_required");
        var live = c.Live!;
        if (c.Input.Get("monthlyBudgetUsd") is { } amount &&
            (!decimal.TryParse(amount, System.Globalization.CultureInfo.InvariantCulture, out var budget) || budget < 0))
            return CommandReply.Error(400, "invalid_budget");
        string? theme = c.Input.Get("theme");
        if (theme is not (null or "light" or "oled")) return CommandReply.Error(400, "bad_theme");
        string? mode = c.Input.Get("authorityMode")?.ToLowerInvariant() switch
        {
            null => null,
            "mode-a" or "anchor" or "anchorauthoritative" => nameof(AuthorityMode.AnchorAuthoritative),
            "mode-b" or "quorum" => nameof(AuthorityMode.Quorum),
            _ => throw new LiveCommandException("invalid_mode")
        };
        string? node = c.Input.Get("nodeName") is { } n ? LiveWorkspaceMutator.Required(n, "node", 128) : null;
        if (c.Input.Get("vaultPassphrase") is { Length: > 0 })
            return CommandReply.Error(400, "configure_vault_wrapping_on_host");
        var keyFile = c.Input.FileField("githubPrivateKeyFile");
        if (keyFile is { Length: > 32768 }) return CommandReply.Error(413, "private_key_too_large");
        if (keyFile is { Length: > 0 } && c.Input.Get("githubPrivateKey") is { Length: > 0 })
            return CommandReply.Error(400, "duplicate_private_key");
        foreach (var (field, key) in new[] { ("agent37ApiKey","AGENT37_MANAGEMENT_TOKEN"),
            ("githubPrivateKey","GITHUB_APP_PRIVATE_KEY"),("githubWebhookSecret","GITHUB_WEBHOOK_SECRET") })
        {
            var file = field == "githubPrivateKey" && keyFile is { Length: > 0 } ? keyFile : null;
            var secret = c.Input.Get(field);
            if (string.IsNullOrEmpty(secret) && file is null) continue;
            if (c.Services.GetService<IVaultService>() is not { } vault) return CommandReply.Error(503, "vault_unavailable");
            var bytes = file is null ? Encoding.UTF8.GetBytes(secret!) : new byte[(int)file.Length];
            try
            {
                if (file is not null)
                {
                    await using var input = file.OpenReadStream();
                    await input.ReadExactlyAsync(bytes, c.Ct);
                }
                var saved = await vault.WriteAsync(c.Actor, SecretScope.Global, null, key, bytes, c.Ct);
                if (!saved.IsSuccess) return ServiceFailure(saved.Error);
            }
            finally { CryptographicOperations.ZeroMemory(bytes); }
        }
        if (current == 5 && (c.Input.Get("projectName") ?? c.Input.Get("name") ?? c.Input.Get("repository")?.Split('/').Last()) is { Length: > 0 } name)
        {
            string slug = LiveWorkspaceMutator.Slug(c.Input.Get("slug") ?? c.Input.Get("projectSlug"), name);
            using var db = c.Store.Open();
            if (db.Setting(c.WorkspaceId, "firstProject") != slug)
            {
                var t = live.CreateProject(c.Viewer, name, slug, c.Input.Get("repoPath"),
                    c.Input.Get("accentColor") ?? c.Input.Get("accent"), c.ClientCommandId, RequestFingerprint(c.Http.Request, c.Input));
                live.Set(c.Viewer, "firstProject", t.Slug);
            }
        }
        c.Store.Write(db =>
        {
            var ws = c.WorkspaceId;
            long now = c.Store.Now;
            string previous = db.Text("SELECT completed_steps_json FROM app_onboarding_state WHERE workspace_id=$0", ws.Value) ?? "[]";
            var steps = JsonSerializer.Deserialize<SortedSet<int>>(previous) ?? [];
            steps.Add(current);
            db.Execute("""
                INSERT INTO app_onboarding_state VALUES($0,$1,coalesce($2,$6),coalesce($3,'AnchorAuthoritative'),coalesce($4,'oled'),$5)
                ON CONFLICT(workspace_id) DO UPDATE SET completed_steps_json=$1,node_name=coalesce($2,node_name),
                authority_mode=coalesce($3,authority_mode),theme=coalesce($4,theme),updated_at_ms=$5
                """, ws.Value, JsonSerializer.Serialize(steps), node, mode, theme, now, Environment.MachineName);
            foreach (var key in (string[])["theme","netbirdMode","managementUrl","privateUiHost","publicWebhookHost","monthlyBudgetUsd",
                "githubAppId","githubInstallationId","repository","accentColor","flashProfile","trustGroup"])
                if (c.Input.Get(key) is { } value) db.Set(ws, key, value, now);
            db.Audit(c.Viewer, "onboarding.saved", step, now);
            return true;
        });
        NoeAppRoute.TryParse("/onboarding", "?step=" + Math.Min(current + 1, OnboardingCatalog.TotalSteps), out var route);
        return await c.PublishCommittedAsync(new(202, Json(w => w.WriteString("next", route.PathAndQuery)), Navigate: route, ThemeCookie: theme),
            async ct => await c.PublishAsync("onboarding.step", Json(w => w.WriteString("step", step)), ct));
    }
}
