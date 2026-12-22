using System.Text.Json;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Middleware;
using Noe.Web.Projections.Live;

namespace Noe.Web.Endpoints;

public static partial class NoeAppEndpoints
{
    public const string McpThreadPattern = "/api/threads/{threadId}/mcp";

    private static async Task HandleThreadMcpAsync(HttpContext http)
    {
        var request = http.Request;
        var ct = http.RequestAborted;
        http.Response.Headers.CacheControl = "no-store";
        string origin = request.Headers.Origin.ToString();
        var options = GuardOptions(http.RequestServices);
        bool hasSessionCookie = request.Cookies.ContainsKey(NoeHostGuards.SessionCookieNameFor(request.IsHttps, options));
        if ((origin.Length != 0 && !string.Equals(origin, $"{request.Scheme}://{request.Host}", StringComparison.OrdinalIgnoreCase)) ||
            request.Headers["Sec-Fetch-Site"].ToString() is not ("" or "same-origin") ||
            ((origin.Length != 0 || hasSessionCookie) && !HasAntiForgeryHeader(request)))
        {
            http.Response.StatusCode = StatusCodes.Status403Forbidden;
            return;
        }

        if (await ResolveAccessAsync(http) is not { } access)
            return;
        if (access.Demo)
        {
            http.Response.StatusCode = StatusCodes.Status401Unauthorized;
            return;
        }
        if (http.RequestServices.GetService<NoeMcpHandler>() is not { } handler ||
            http.RequestServices.GetService<SqliteLiveWorkspaceStore>() is not { } store ||
            http.RequestServices.GetService<LiveWorkspaceMutator>() is not { } live)
        {
            http.Response.StatusCode = StatusCodes.Status503ServiceUnavailable;
            return;
        }

        var thread = new ThreadId((string)request.RouteValues["threadId"]!);
        if (store.Read(db => db.Thread(thread.Value, access.WorkspaceId)) is not { } current)
        {
            http.Response.StatusCode = StatusCodes.Status404NotFound;
            return;
        }

        async Task<ViewerContext?> AuthorizeAsync(CancellationToken token)
        {
            var viewer = await live.ResolveControlActorAsync(new(access.WorkspaceId, access.UserId), thread, token);
            return viewer is not null &&
                store.Read(db => db.Thread(thread.Value, access.WorkspaceId))?.Project == current.Project
                ? viewer : null;
        }

        if (await AuthorizeAsync(ct) is null)
        {
            http.Response.StatusCode = StatusCodes.Status403Forbidden;
            return;
        }

        if (!string.Equals(request.ContentType?.Split(';', 2)[0].Trim(), "application/json", StringComparison.OrdinalIgnoreCase))
        {
            http.Response.StatusCode = StatusCodes.Status415UnsupportedMediaType;
            return;
        }

        async Task RequireWriteAsync(CancellationToken token)
        {
            if (await AuthorizeAsync(token) is null)
                throw new UnauthorizedAccessException();
        }

        JsonDocument document;
        try
        {
            long cap = LimitBody(request, NoeMcpHandler.MaxRequestBytes);
            if (request.ContentLength > cap)
                throw TooLarge();
            using var body = new LimitedBody(request.Body, cap);
            document = await JsonDocument.ParseAsync(body, cancellationToken: ct);
        }
        catch (BadHttpRequestException ex)
        {
            http.Response.StatusCode = ex.StatusCode;
            return;
        }
        catch (JsonException)
        {
            await WriteJsonAsync(http, StatusCodes.Status400BadRequest,
                """{"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"Parse error."}}""");
            return;
        }

        using (document)
        {
            var scope = new NoeToolContext(access.WorkspaceId, current.Project, thread, true, AuthorizeAsync, RequireWriteAsync);
            var response = await handler.HandleAsync(scope, document.RootElement, ct);
            if (response is null)
                http.Response.StatusCode = StatusCodes.Status202Accepted;
            else
                await http.Response.WriteAsJsonAsync(response, cancellationToken: ct);
        }
    }
}
