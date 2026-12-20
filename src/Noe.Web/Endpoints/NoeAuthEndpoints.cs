using System.Text.Json;
using System.Text.Json.Serialization;
using Microsoft.AspNetCore.Antiforgery;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Http.HttpResults;
using Microsoft.Extensions.DependencyInjection;
using Noe.Contracts.Policy;
using Noe.Identity.Sessions;
using Noe.Primitives;
using Noe.Web.Middleware;
using Noe.Web.Pages.Auth;

namespace Noe.Web.Endpoints;

public static class NoeAuthEndpoints
{
    public static WebApplication MapNoeAuthEndpoints(this WebApplication app)
    {
        ArgumentNullException.ThrowIfNull(app);
        foreach (string action in new[] { "login", "setup", "invite", "step-up", "logout", "workspace" })
        {
            var path = "/auth/" + action;
            Func<HttpContext, Task<IResult>> handler = context => HandleAsync(context, action);
            if (action is not ("logout" or "workspace"))
                app.MapGet(path, handler);
            app.MapPost(path, handler).WithMetadata(new NoeAuthForm());
        }
        Func<HttpContext, Task<IResult>> chooser = context => HandleAsync(context, "workspaces");
        app.MapGet("/auth/workspaces", chooser);
        return app;
    }

    private static async Task<IResult> HandleAsync(HttpContext context, string action)
    {
        var request = context.Request;
        var ct = context.RequestAborted;
        var identity = context.RequestServices.GetRequiredService<IdentitySessionService>();
        var options = context.RequestServices.GetRequiredService<HostOriginCsrfGuard>().Options;
        var principal = context.GetNoePrincipal();
        var session = context.GetNoeSession();
        context.Response.Headers.CacheControl = "no-store";
        context.Response.Headers["Referrer-Policy"] = "same-origin";
        context.Response.Headers.ContentSecurityPolicy =
            "default-src 'none'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; manifest-src 'self'; worker-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

        if (action is "step-up" or "logout" or "workspace" or "workspaces" && (principal is null || session is null))
            return Results.Unauthorized();

        bool get = HttpMethods.IsGet(request.Method);
        if (action == "setup" && await identity.HasUsersAsync(ct))
            return get ? Results.NotFound() : Results.Conflict();

        string next = LocalPath(request.Query["next"].ToString());
        if (action == "workspaces")
            return Page(context, action, next, workspaces: await NoeHostGuards.WorkspacesAsync(
                context.RequestServices.GetRequiredService<IIdentityStore>(), session!.UserId, ct));
        if (get)
            return Page(context, action, next, token: request.Query["token"].ToString());

        if (request.ContentLength > 16384)
            return Results.StatusCode(StatusCodes.Status413PayloadTooLarge);
        if (context.Features.Get<Microsoft.AspNetCore.Http.Features.IHttpMaxRequestBodySizeFeature>() is { IsReadOnly: false } size)
            size.MaxRequestBodySize = Math.Min(size.MaxRequestBodySize ?? 16384, 16384);

        if (request.HasFormContentType && string.IsNullOrWhiteSpace(request.Headers[options.CsrfHeaderName])
            && !await context.RequestServices.GetRequiredService<IAntiforgery>().IsRequestValidAsync(context))
            return Results.StatusCode(StatusCodes.Status403Forbidden);

        if (action == "logout")
        {
            await identity.RevokeSessionAsync(principal!, session!.SessionId, ct);
            NoeHostGuards.DeleteSessionCookie(context, options);
            return Results.Redirect("/auth/login");
        }

        AuthInput? input;
        try
        {
            if (request.HasFormContentType)
            {
                var form = await request.ReadFormAsync(ct);
                input = new AuthInput(form["handle"], form["displayName"], form["workspace"], form["passphrase"],
                    form["token"], form["next"], form["workspaceId"]);
            }
            else if (request.HasJsonContentType())
                input = await request.ReadFromJsonAsync(AuthJsonContext.Default.AuthInput, ct);
            else
                return Results.StatusCode(StatusCodes.Status415UnsupportedMediaType);
        }
        catch (Exception ex) when (ex is JsonException or InvalidDataException or BadHttpRequestException)
        {
            return Results.BadRequest();
        }
        if (input is null)
            return Results.BadRequest();

        if (!string.IsNullOrEmpty(input.Next))
            next = LocalPath(input.Next);
        if (action == "workspace")
        {
            if (!WorkspaceId.TryParse(input.WorkspaceId ?? input.Workspace, out var workspace)
                || !(await identity.ResolvePrincipalAsync(session!, workspace, ct)).IsSuccess)
                return Results.StatusCode(StatusCodes.Status403Forbidden);
            NoeHostGuards.SelectWorkspace(context, workspace);
            return Results.LocalRedirect(next);
        }

        IResult Error(NoeError error)
        {
            var status = error.Code switch
            {
                NoeErrorCode.RateLimited => 429,
                NoeErrorCode.Conflict => 409,
                NoeErrorCode.PolicyDenied => 401,
                _ => 400,
            };
            var message = error.Message == IdentitySessionErrors.InvalidCredentials
                ? action == "step-up" ? "Check your passphrase and try again." : "Check your handle and passphrase."
                : error.Message;
            var retryToken = action == "invite" && error.Code is NoeErrorCode.ValidationFailed or NoeErrorCode.Conflict
                ? input.Token
                : null;
            return Page(context, action, next, status, message, input, token: retryToken);
        }

        var passphrase = input.Passphrase.AsMemory();
        if (action == "step-up")
        {
            var verified = await identity.StepUpAsync(principal!, passphrase, ct);
            return verified.IsSuccess ? Results.LocalRedirect(next) : Error(verified.Error);
        }

        var handle = input.Handle ?? "";
        var agent = IdentityTokens.ComputeUserAgentDigest(request.Headers.UserAgent.ToString());
        var device = $"web-{Guid.NewGuid():N}";
        NoeResult<IssuedDeviceSession> issued;
        if (action is "setup" or "invite")
        {
            var displayName = string.IsNullOrWhiteSpace(input.DisplayName) ? handle : input.DisplayName;
            var workspace = string.IsNullOrWhiteSpace(input.Workspace) ? handle : input.Workspace;
            var account = action == "setup"
                ? await identity.CreateFirstOwnerAsync(displayName, handle, workspace, passphrase, ct)
                : await identity.AcceptInviteAsync(input.Token ?? "", displayName, handle, passphrase, ct);
            if (!account.IsSuccess)
                return Error(account.Error);
            issued = await identity.OpenSessionWithTokenAsync(account.Value.UserId, passphrase, device, agent, null, ct);
            next = "/";
        }
        else
            issued = await identity.OpenSessionByHandleWithTokenAsync(handle, passphrase, device, agent, null, ct);

        if (!issued.IsSuccess)
            return Error(issued.Error);
        var deviceSession = issued.Value;
        if (action == "login" && NoeHostGuards.SelectedWorkspace(context) is { } selected
            && (await identity.ResolvePrincipalAsync(deviceSession.Session, selected, ct)).IsSuccess)
            deviceSession = deviceSession with { WorkspaceId = selected };
        NoeHostGuards.AppendSessionCookie(context, deviceSession, options);
        return Results.LocalRedirect(next);
    }

    private static string LocalPath(string path) =>
        path.StartsWith('/') && !path.Contains('\\') && !path.Any(char.IsControl)
        && RedirectHttpResult.IsLocalUrl(path) ? path : "/";

    private static RazorComponentResult<LoginPage> Page(HttpContext context, string action, string next,
        int status = 200, string? error = null, AuthInput? input = null, string? token = null,
        WorkspaceDescriptor[]? workspaces = null)
    {
        var csrf = context.RequestServices.GetRequiredService<IAntiforgery>().GetAndStoreTokens(context);
        string scriptNonce = Convert.ToBase64String(System.Security.Cryptography.RandomNumberGenerator.GetBytes(24));
        context.Response.Headers.ContentSecurityPolicy =
            $"{context.Response.Headers.ContentSecurityPolicy}; script-src 'nonce-{scriptNonce}'";
        return new RazorComponentResult<LoginPage>(new Dictionary<string, object?>
        {
            [nameof(LoginPage.ScriptNonce)] = scriptNonce,
            [nameof(LoginPage.Workspaces)] = workspaces ?? [],
            [nameof(LoginPage.Action)] = action,
            [nameof(LoginPage.Next)] = next,
            [nameof(LoginPage.Error)] = error,
            [nameof(LoginPage.Handle)] = input?.Handle,
            [nameof(LoginPage.DisplayName)] = input?.DisplayName,
            [nameof(LoginPage.Workspace)] = input?.Workspace,
            [nameof(LoginPage.InviteToken)] = action == "invite" ? token : null,
            [nameof(LoginPage.Csrf)] = csrf,
        }) { StatusCode = status };
    }
}

internal sealed record AuthInput(string? Handle, string? DisplayName, string? Workspace, string? Passphrase,
    string? Token, string? Next, string? WorkspaceId)
{
    public override string ToString() => nameof(AuthInput);
}

[JsonSourceGenerationOptions(JsonSerializerDefaults.Web)]
[JsonSerializable(typeof(AuthInput))]
internal sealed partial class AuthJsonContext : JsonSerializerContext;
