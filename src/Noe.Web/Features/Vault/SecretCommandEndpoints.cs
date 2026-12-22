using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Noe.Abstractions.Policy;
using Noe.Contracts.Policy;
using Noe.Contracts.Ui;
using Noe.Identity.Multiplayer;
using Noe.Primitives;
using Noe.Secrets.Crypto;
using Noe.Secrets.Service;
using Noe.Web.Projections.Live;
using Noe.Web.Streaming;

namespace Noe.Web.Endpoints;

public static partial class NoeAppEndpoints
{
    private const int MaxSecretScopeLookups = 64;

    private static void MapVaultCommands(IEndpointRouteBuilder endpoints)
    {
        // secret.write: collaborators may store workspace secrets; the vault still keeps global/reserved rows admin-only.
        Command(endpoints, "/cmd/secrets", SecretSetAsync, WorkspaceRole.Collaborator);
        Command(endpoints, "/cmd/secrets/set", SecretSetAsync, WorkspaceRole.Collaborator);
        Command(endpoints, "/cmd/secrets/rotate", SecretRotateAsync, stepUp: true);
        Command(endpoints, "/cmd/secrets/{secretId}/delete", SecretDeleteAsync);
        Command(endpoints, "/cmd/secrets/delete", SecretDeleteAsync);
        Command(endpoints, "/cmd/secrets/request-fulfill", SecretRequestFulfillAsync, WorkspaceRole.Collaborator);
    }

    private static async ValueTask<(SecretScope Scope, string? Id)?> SecretScopeAsync(CommandContext c, string fallback = "global")
    {
        if (!Enum.TryParse(c.Input.Get("scope") ?? c.Query("scope") ?? fallback, true, out SecretScope scope) || !Enum.IsDefined(scope))
            return null;
        string? id = c.Input.Get("scopeId") ?? c.Query("scopeId");
        if (scope == SecretScope.Project && (!ProjectId.TryParse(id, out var project)
            || !(await c.Reader.GetSidebarAsync(c.WorkspaceId, c.Ct).ConfigureAwait(false)).Projects.Any(p => p.ProjectId == project)))
            return null;
        return (scope, string.IsNullOrWhiteSpace(id) ? null : id);
    }

    private static async ValueTask<CommandReply> SecretSetAsync(CommandContext c)
    {
        var vault = c.Services.GetService<IVaultService>();
        if (vault is null && !c.IsDemo)
            return CommandReply.Unavailable;

        string? name = (c.Input.Get("name") ?? c.Input.Get("secretName") ?? c.Input.Get("key"))?.Trim();
        if (!IsValidSecretName(name))
            return CommandReply.Error(400, "bad_secret_name");
        if ((c.Input.Get("value") ?? c.Input.Get("secretValue")) is not { Length: > 0 } value)
            return CommandReply.Error(400, "missing_value");
        if (await SecretScopeAsync(c).ConfigureAwait(false) is not { } scope)
            return CommandReply.Error(400, "invalid_scope");
        if (vault is not null)
        {
            byte[] bytes = Encoding.UTF8.GetBytes(value);
            try
            {
                var result = await vault.WriteAsync(c.Actor, scope.Scope, scope.Id, name!, bytes, c.Ct).ConfigureAwait(false);
                if (!result.IsSuccess)
                    return ServiceFailure(result.Error);
            }
            finally
            {
                CryptographicOperations.ZeroMemory(bytes);
            }
        }
        if (scope.Scope is not (SecretScope.Project or SecretScope.Global))
            c.Live?.Set(c.Viewer, $"scope.{scope.Scope}." + Sha256Digest.Compute(scope.Id ?? "").Value, scope.Id ?? "");
        string json = Json(w =>
        {
            w.WriteString("name", name);
            w.WriteString("status", vault is null ? "simulated" : "stored");
        });
        return await c.PublishCommittedAsync(CommandReply.Accepted(bodyJson: json),
            async ct => await c.PublishAsync("secret.set", json, ct).ConfigureAwait(false)).ConfigureAwait(false);
    }

    private static async ValueTask<CommandReply> SecretRotateAsync(CommandContext c)
    {
        // Rotation re-keys the vault generation; it never writes a named secret. A legacy name/value payload would be
        // silently ignored, so reject it instead of reporting a rotation the caller did not ask for.
        foreach (string legacy in (string[])["name", "secretName", "key", "value", "secretValue"])
        {
            if (c.Input.Get(legacy) is not null || c.Query(legacy) is not null)
                return CommandReply.Error(StatusCodes.Status400BadRequest, "unsupported_fields");
        }

        if (c.Services.GetService<IVaultService>() is { } vault)
        {
            var result = await vault.RotateGenerationAsync(c.Actor, VaultKeyRing.DefaultOverlap, c.Ct).ConfigureAwait(false);
            if (!result.IsSuccess)
                return ServiceFailure(result.Error);
        }
        else if (!c.IsDemo)
            return CommandReply.Unavailable;

        return await c.PublishCommittedAsync(CommandReply.Accepted(),
            async ct => await c.PublishAsync("secret.rotated", "{}", ct).ConfigureAwait(false)).ConfigureAwait(false);
    }

    private static async ValueTask<CommandReply> SecretDeleteAsync(CommandContext c)
    {
        // DeleteAsync is currently only exposed by the concrete vault.
        if (c.Services.GetService<IVaultService>() is not VaultService vault)
            return CommandReply.Unavailable;
        if (!SecretId.TryParse(c.Route("secretId") ?? c.Input.Get("secretId") ?? c.Query("secretId"), out var id))
            return CommandReply.Error(400, "invalid_secret");

        (SecretScope Scope, string? Id) scope;
        if (c.Input.Get("scope") is not null || c.Query("scope") is not null || c.Input.Get("scopeId") is not null || c.Query("scopeId") is not null)
        {
            // An explicit scope is validated (a Project scope must be one of this workspace's projects) and must hold the id.
            if (await SecretScopeAsync(c, fallback: "project").ConfigureAwait(false) is not { } explicitScope)
                return CommandReply.Error(400, "invalid_scope");
            scope = explicitScope;
        }
        else if (await FindSecretScopeAsync(c, vault, id).ConfigureAwait(false) is { } found)
            scope = found;
        else
            return CommandReply.NotFound;

        var result = await vault.DeleteAsync(c.Actor, scope.Scope, scope.Id, id, c.Ct).ConfigureAwait(false);
        if (!result.IsSuccess)
            return ServiceFailure(result.Error);
        if (!result.Value)
            return CommandReply.NotFound;
        string deleted = Json(w => w.WriteString("secretId", id.Value));
        return await c.PublishCommittedAsync(CommandReply.Accepted(),
            async ct => await c.PublishAsync("secret.deleted", deleted, ct).ConfigureAwait(false)).ConfigureAwait(false);
    }

    /// <summary>
    /// Resolves the scope of a secret from its id alone, asking the vault (which applies the caller's own visibility)
    /// about a bounded set of scopes: global (instance administrators), the unqualified provider/MCP/webhook scopes and
    /// each of this workspace's projects. Secrets in a qualified non-project scope need an explicit scope.
    /// </summary>
    private static async ValueTask<(SecretScope Scope, string? Id)?> FindSecretScopeAsync(CommandContext c, VaultService vault, SecretId id)
    {
        List<(SecretScope Scope, string? Id)> candidates = [];
        if (c.Actor.IsInstanceAdmin)
            candidates.Add((SecretScope.Global, null));
        candidates.Add((SecretScope.Provider, null));
        candidates.Add((SecretScope.Mcp, null));
        candidates.Add((SecretScope.Webhook, null));
        SidebarProjection sidebar = await c.Reader.GetSidebarAsync(c.WorkspaceId, c.Ct).ConfigureAwait(false);
        foreach (ProjectBotSummary project in sidebar.Projects.Take(MaxSecretScopeLookups))
            candidates.Add((SecretScope.Project, project.ProjectId.Value));

        foreach (var candidate in candidates)
        {
            var listed = await vault.ListAsync(c.Actor, candidate.Scope, candidate.Id, c.Ct).ConfigureAwait(false);
            if (listed is { IsSuccess: true } && listed.Value.Any(m => m.SecretId == id))
                return candidate;
        }

        return null;
    }

    private static async ValueTask<CommandReply> SecretRequestFulfillAsync(CommandContext c)
    {
        var vault = c.Services.GetService<IVaultService>();
        if (vault is null && !c.IsDemo)
            return CommandReply.Unavailable;
        if (!RequestId.TryParse(c.Query("requestId") ?? c.Input.Get("requestId"), out RequestId requestId))
            return CommandReply.Error(400, "missing_request");
        if ((c.Input.Get("secretValue") ?? c.Input.Get("value")) is not { Length: > 0 } value)
            return CommandReply.Error(400, "missing_value");

        var sidebar = await c.Reader.GetSidebarAsync(c.WorkspaceId, c.Ct).ConfigureAwait(false);
        var request = sidebar.NeedsYou.FirstOrDefault(r => r.RequestId == requestId);
        if (request is not null && request.Kind is not (NeedsYouKind.Secret or NeedsYouKind.OAuth))
            return CommandReply.Error(400, "not_secret_request");

        if (vault is null)
            return await FulfillSeededSecretRequestAsync(c, request).ConfigureAwait(false);
        if (c.Live is not null && request is { SecretName: not null })
        {
            var saved = await c.Services.GetRequiredService<LiveUserRequests>().SaveSecretAsync(c.Viewer, request, value, c.Ct).ConfigureAwait(false);
            return c.Commit(CommandReply.Accepted(bodyJson: Json(w =>
            {
                w.WriteString("requestId", saved.RequestId.Value);
                w.WriteString("state", StateName(saved.State));
            })));
        }

        // Every dependency is checked before the value is bound: a binding is single-use and cannot be undone.
        if (c.Services.GetService<IMultiplayerService>() is not { } multiplayer)
            return CommandReply.Error(StatusCodes.Status503ServiceUnavailable, "multiplayer_unavailable");

        long version = request?.Revision ?? 0;
        NeedsYouRequestRecord? target = null;
        if (c.Services.GetService<IMultiplayerStore>() is { } store)
        {
            target = await store.GetNeedsYouRequestAsync(requestId, c.Ct).ConfigureAwait(false);
            if (target is null || target.WorkspaceId != c.WorkspaceId || target.Kind != NeedsYouKind.Secret)
                return CommandReply.NotFound;
            version = target.Version;
        }
        string? expected = c.Input.Get("expectedVersion") ?? c.Query("expectedVersion") ?? c.Input.Get("version");
        if (expected is not null && !long.TryParse(expected, NumberStyles.None, CultureInfo.InvariantCulture, out version))
            return CommandReply.Error(400, "invalid_version");
        if (version <= 0)
            return CommandReply.Error(400, "missing_version");

        string reference;
        byte[] bytes = Encoding.UTF8.GetBytes(value);
        try
        {
            switch (c.Demo.FindPendingAnswer(c.WorkspaceId, c.UserId, requestId, version, bytes, out string? pending))
            {
                case NoeDemoState.PendingAnswerMatch.Match:
                    reference = pending!; // a previous attempt bound this value; only its answer is retried
                    break;
                case NoeDemoState.PendingAnswerMatch.Mismatch:
                    return CommandReply.Error(StatusCodes.Status409Conflict, "binding_pending");
                default:
                    NoeResult<SecretRequestBinding> bound = await vault.BindSecretRequestAsync(c.Actor, requestId, version, bytes, c.Ct).ConfigureAwait(false);
                    if (!bound.IsSuccess)
                        return ServiceFailure(bound.Error);
                    string prefix = MultiplayerOptions.DefaultSecretReferencePrefix;
                    reference = bound.Value.RefId.StartsWith(prefix, StringComparison.Ordinal) ? bound.Value.RefId : prefix + bound.Value.RefId;
                    c.Demo.RememberPendingAnswer(c.WorkspaceId, c.UserId, requestId, version, reference, bytes, bound.Value.ExpiresAt);
                    break;
            }
        }
        finally
        {
            CryptographicOperations.ZeroMemory(bytes);
        }

        // The value is bound: a disconnecting client must not abandon the answer half-way.
        NoeResult<NeedsYouClaimResult>? answer = null;
        Exception? failure = null;
        try
        {
            answer = await multiplayer.AnswerAsync(c.Actor, requestId, version, reference, c.Publisher.ShutdownToken).ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is not OutOfMemoryException)
        {
            failure = ex;
        }

        if (answer is not { IsSuccess: true })
        {
            c.Services.GetRequiredService<ILoggerFactory>().CreateLogger(typeof(NoeAppEndpoints).FullName!).LogWarning(failure,
                "Secret request {RequestId} was bound but its answer failed ({Error}); the binding is kept for a retry.",
                requestId.Value, answer?.Error?.Code.ToString() ?? failure?.GetType().Name);
            bool conflict = answer?.Error?.Code is NoeErrorCode.Conflict or NoeErrorCode.IdempotencyConflict or NoeErrorCode.StaleEpoch or NoeErrorCode.StaleTerm;
            return new CommandReply(conflict ? StatusCodes.Status409Conflict : StatusCodes.Status503ServiceUnavailable, Json(w =>
            {
                w.WriteString("error", "answer_failed");
                w.WriteString("requestId", requestId.Value);
                w.WriteString("state", "bound");
                w.WriteBoolean("retryable", !conflict);
            }));
        }

        c.Demo.ForgetPendingAnswer(c.WorkspaceId, c.UserId, requestId);
        if (c.IsDemo && request is not null && c.Mutator is { } mutator)
            mutator.TryAnswerNeedsYou(requestId, c.UserId, "[secret supplied]", out _, out _);

        CommandReply reply = CommandReply.Accepted(bodyJson: Json(w =>
        {
            w.WriteString("requestId", requestId.Value);
            w.WriteString("state", "answered");
        }));
        return await c.PublishCommittedAsync(reply, ct => PublishNeedsYouAsync(c, requestId.Value, "answered",
            request?.ProjectSlug, (request?.ThreadId ?? target?.ThreadId)?.Value, ct)).ConfigureAwait(false);
    }

    /// <summary>Demo without a vault: the seeded request is marked answered; the value is discarded.</summary>
    private static async ValueTask<CommandReply> FulfillSeededSecretRequestAsync(CommandContext c, NeedsYouSummary? request)
    {
        if (request is null || c.Mutator is not { } mutator)
            return CommandReply.NotFound;

        NeedsYouSummary? updated;
        SemaphoreSlim gate = c.Demo.RequestGate(request.RequestId);
        await gate.WaitAsync(c.Ct).ConfigureAwait(false);
        try
        {
            var sidebar = await c.Reader.GetSidebarAsync(c.WorkspaceId, c.Ct).ConfigureAwait(false);
            if (sidebar.NeedsYou.FirstOrDefault(r => r.RequestId == request.RequestId) is not { } current)
                return CommandReply.NotFound;
            if (current.State is NeedsYouState.Answered or NeedsYouState.Dismissed or NeedsYouState.Expired)
                return NeedsYouConflict("already_resolved", current);
            if (!mutator.TryAnswerNeedsYou(request.RequestId, c.UserId, "[secret supplied]", out updated, out var error) || updated is null)
                return NeedsYouFailure(error);
        }
        finally
        {
            gate.Release();
        }

        NeedsYouSummary resolved = updated;
        CommandReply reply = CommandReply.Accepted(bodyJson: Json(w =>
        {
            w.WriteString("requestId", resolved.RequestId.Value);
            w.WriteString("state", StateName(resolved.State));
        }));
        return await c.PublishCommittedAsync(reply, ct => PublishNeedsYouAsync(c, resolved, ct)).ConfigureAwait(false);
    }

    private static bool IsValidSecretName(string? name) =>
        name is { Length: > 0 and <= 128 }
        && (char.IsAsciiLetter(name[0]) || name[0] == '_')
        && name.All(static ch => char.IsAsciiLetterOrDigit(ch) || ch is '_' or '-' or '.');
}
