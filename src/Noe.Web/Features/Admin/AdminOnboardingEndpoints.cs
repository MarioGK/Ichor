using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.DependencyInjection;
using Noe.Abstractions.Events;
using Noe.Abstractions.Policy;
using Noe.Contracts.Events;
using Noe.Contracts.Policy;
using Noe.Identity.Sessions;
using Noe.Primitives;
using Noe.Web.Pages.Onboarding;
using Noe.Web.Projections.Live;

namespace Noe.Web.Endpoints;

public static partial class NoeAppEndpoints
{
    private static void MapAdminOnboardingCommands(IEndpointRouteBuilder endpoints)
    {
        Command(endpoints, "/cmd/workspace/invite", static c => AcknowledgeAsync(c, "workspace.invite", "role"));
        Command(endpoints, "/cmd/policy/freeze", static c => AcknowledgeAsync(c, "policy.freeze", "scope"));
        Command(endpoints, "/cmd/policy/unfreeze", static c => AcknowledgeAsync(c, "policy.unfreeze", "scope"), stepUp: true);
        Command(endpoints, "/cmd/settings/theme", ThemeAsync, WorkspaceRole.Viewer);
        Command(endpoints, "/cmd/onboarding/{**step}", OnboardingAsync);
    }

    private static void MapLiveAdminCommands(IEndpointRouteBuilder endpoints)
    {
        foreach (string path in (string[])[
            "members/invite", "members/{memberId}/role", "members/{memberId}/remove",
            "workspace/members/{memberId}/role", "workspace/members/{memberId}/remove",
            "workspace/invites/{inviteId}/revoke", "workspace/settings/drive-approval",
            "settings/general", "settings/drive-approval", "policy/auto-merge/toggle", "policy/save"])
            Command(endpoints, "/cmd/" + path, c => LiveActionAsync(c, path));

        Command(endpoints, "/cmd/sessions/{sessionId}/revoke", RevokeSessionAsync, WorkspaceRole.Viewer);
        Command(endpoints, "/cmd/settings/sessions/{sessionId}/revoke", RevokeSessionAsync, WorkspaceRole.Viewer);
    }

    private static ValueTask<CommandReply> ThemeAsync(CommandContext c)
    {
        string? requested = c.Query("theme") ?? c.Input.Get("theme");
        if (requested is not ("light" or "oled"))
            return ValueTask.FromResult(CommandReply.Error(StatusCodes.Status400BadRequest, "bad_theme"));

        if (c.IsDemo)
            c.Mutator?.SetDefaultTheme(requested);
        else if (c.Viewer.Role == WorkspaceRole.Owner)
            c.Live?.Set(c.Viewer, "theme", requested);
        // The cookie travels with the reply, so a replayed idempotent retry sets it too.
        return ValueTask.FromResult(c.Commit(new CommandReply(
            StatusCodes.Status200OK,
            Json(w => w.WriteString("theme", requested)),
            ThemeCookie: requested)));
    }

    private static async ValueTask<CommandReply> OnboardingAsync(CommandContext c)
    {
        if (c.Live is not null) return await LiveOnboardingAsync(c).ConfigureAwait(false);
        if (!c.IsDemo)
            return CommandReply.Unavailable;
        string step = c.Route("step") ?? string.Empty;
        if (step.Length is 0 or > 64)
            return CommandReply.NotFound;

        await c.PublishAsync("onboarding.step", Json(w => w.WriteString("step", step))).ConfigureAwait(false);

        if (step.StartsWith("step-", StringComparison.Ordinal)
            && int.TryParse(step.AsSpan(5), NumberStyles.None, CultureInfo.InvariantCulture, out int current))
        {
            int next = Math.Clamp(current + 1, 1, OnboardingCatalog.TotalSteps);
            string query = "?step=" + next.ToString(CultureInfo.InvariantCulture);
            return new CommandReply(StatusCodes.Status202Accepted, Json(w => w.WriteString("next", "/onboarding" + query)));
        }

        return CommandReply.Accepted(Json(w =>
        {
            w.WriteString("step", step);
            w.WriteString("status", "ok");
        }));
    }

    private static async ValueTask<CommandReply> RevokeSessionAsync(CommandContext c)
    {
        if (!SessionId.TryParse(c.Route("sessionId"), out var session)) return CommandReply.NotFound;
        if (c.Services.GetService<IIdentitySessionService>() is not { } identity) return CommandReply.Unavailable;
        var result = await identity.RevokeSessionAsync(c.Actor, session, c.Ct).ConfigureAwait(false);
        if (!result.IsSuccess) return ServiceFailure(result.Error);
        return c.Commit(CommandReply.Accepted());
    }

    private static async ValueTask<CommandReply> LiveActionAsync(CommandContext c, string action)
    {
        if (action.StartsWith("events", StringComparison.Ordinal)) return await LiveEventAsync(c, action).ConfigureAwait(false);
        if (action.StartsWith("mcp/", StringComparison.Ordinal) || action.StartsWith("skills/", StringComparison.Ordinal))
            return await RegistryAsync(c, action).ConfigureAwait(false);
        var live = c.Live!;
        if (action is "workspace.invite" or "members/invite")
        {
            if (c.Services.GetService<IIdentitySessionService>() is not { } identity) return CommandReply.Unavailable;
            if (!Enum.TryParse<WorkspaceRole>(c.Input.Get("role") ?? "viewer", true, out var role) || !Enum.IsDefined(role)
                || !int.TryParse(c.Input.Get("ttlHours") ?? "24", out int ttl) || ttl is < 1 or > 72)
                return CommandReply.Error(400, "invalid_invite");
            var result = await identity.CreateInviteAsync(c.Actor, c.WorkspaceId, role, TimeSpan.FromHours(ttl), c.Ct).ConfigureAwait(false);
            if (!result.IsSuccess) return ServiceFailure(result.Error);
            string inviteId = result.Value.Invite.InviteId;
            live.Set(c.Viewer, "invite." + inviteId, Truncate(c.Input.Get("target"), 200) ?? inviteId);
            return c.Commit(new(201, Json(w =>
            {
                w.WriteString("inviteId", inviteId);
                w.WriteString("token", result.Value.Token);
                w.WriteString("expiresAt", result.Value.Invite.ExpiresAt);
            })));
        }
        if (c.Route("memberId") is { } memberId)
        {
            if (!UserId.TryParse(memberId, out var member)) return CommandReply.NotFound;
            if (c.Services.GetService<IIdentitySessionService>() is not { } identity) return CommandReply.Unavailable;
            bool remove = action.EndsWith("/remove", StringComparison.Ordinal);
            if ((!Enum.TryParse<WorkspaceRole>(c.Input.Get("role"), true, out var role) || !Enum.IsDefined(role)) && !remove)
                return CommandReply.Error(400, "invalid_role");
            var result = remove
                ? await identity.RemoveMemberAsync(c.Actor, c.WorkspaceId, member, c.Ct).ConfigureAwait(false)
                : await identity.SetRoleAsync(c.Actor, c.WorkspaceId, member, role, c.Ct).ConfigureAwait(false);
            if (!result.IsSuccess) return ServiceFailure(result.Error);
        }
        else if (c.Route("inviteId") is { } invite)
        {
            if (c.Services.GetService<IIdentitySessionService>() is not IdentitySessionService identity)
                return CommandReply.Unavailable;
            var result = await identity.RevokeInviteAsync(c.Actor, invite, c.Ct).ConfigureAwait(false);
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
            async ct => await c.PublishAsync("settings.updated", "{}", ct).ConfigureAwait(false)).ConfigureAwait(false);
    }

    private static async ValueTask<CommandReply> LiveOnboardingAsync(CommandContext c)
    {
        string step = c.Route("step") ?? "";
        if (step == "github/manifest")
        {
            using var db = c.Store.OpenRead();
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
            return new(200, manifest);
        }
        if (step == "github/verify")
        {
            string? repository;
            using (var db = c.Store.OpenRead())
                repository = c.Input.Get("repository") ?? db.Setting(c.WorkspaceId, "repository");
            var branch = c.Input.Get("branch") ?? "main";
            if (repository?.Split('/') is not [{ Length: > 0 }, { Length: > 0 }] ||
                repository.Any(ch => !char.IsAsciiLetterOrDigit(ch) && ch is not ('-' or '_' or '.' or '/')) ||
                repository.Split('/').Any(s => s is "." or "..")) return CommandReply.Error(400, "repository_required");
            if (c.Services.GetService<IGitHubAppClient>() is not { } client) return CommandReply.Unavailable;
            try
            {
                var protection = await client.GetBranchProtectionAsync(repository, branch, c.Ct).WaitAsync(TimeSpan.FromSeconds(5), c.Ct).ConfigureAwait(false);
                c.Http.Items[typeof(GitHubBranchProtection)] = protection;
                return new(200, JsonSerializer.Serialize(protection, JsonSerializerOptions.Web));
            }
            catch (Exception ex) when (ex is not OutOfMemoryException && !c.Ct.IsCancellationRequested)
            {
                return CommandReply.Error(503, "github_probe_failed");
            }
        }
        if (step is "netbird/validate" or "agent37/test" or "readiness")
        {
            var report = await c.Services.GetRequiredService<INoeRuntimeReadinessProvider>().CheckAsync(c.Ct).ConfigureAwait(false);
            c.Http.Items[typeof(LiveRuntimeReadiness)] = report;
            return new(200, JsonSerializer.Serialize(report, JsonSerializerOptions.Web));
        }
        if (!int.TryParse(step.Replace("step-", "", StringComparison.Ordinal), out int current) || current is < 1 or > 6)
            return CommandReply.NotFound;
        if (!c.Actor.IsInstanceAdmin && !string.IsNullOrWhiteSpace(c.Input.Get("repoPath")))
            return CommandReply.Error(403, "instance_admin_required");
        var live = c.Live!;
        if (c.Input.Get("monthlyBudgetUsd") is { } amount &&
            (!decimal.TryParse(amount, CultureInfo.InvariantCulture, out var budget) || budget < 0))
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
                    await input.ReadExactlyAsync(bytes, c.Ct).ConfigureAwait(false);
                }
                var saved = await vault.WriteAsync(c.Actor, SecretScope.Global, null, key, bytes, c.Ct).ConfigureAwait(false);
                if (!saved.IsSuccess) return ServiceFailure(saved.Error);
            }
            finally { CryptographicOperations.ZeroMemory(bytes); }
        }
        if (current == 5 && (c.Input.Get("projectName") ?? c.Input.Get("name") ?? c.Input.Get("repository")?.Split('/').Last()) is { Length: > 0 } name)
        {
            string slug = LiveWorkspaceMutator.Slug(c.Input.Get("slug") ?? c.Input.Get("projectSlug"), name);
            string? firstProject;
            using (var db = c.Store.OpenRead())
                firstProject = db.Setting(c.WorkspaceId, "firstProject");
            if (firstProject != slug)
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
        string next = "/onboarding?step=" + Math.Min(current + 1, OnboardingCatalog.TotalSteps);
        return await c.PublishCommittedAsync(new(202, Json(w => w.WriteString("next", next)), ThemeCookie: theme),
            async ct => await c.PublishAsync("onboarding.step", Json(w => w.WriteString("step", step)), ct).ConfigureAwait(false)).ConfigureAwait(false);
    }
}
