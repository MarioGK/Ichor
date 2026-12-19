using System.Globalization;
using System.Text.Json;
using System.Text.Json.Serialization;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.DependencyInjection;
using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Pages.Host;
using Noe.Web.Projections.Live;
using Noe.Web.Streaming;

namespace Noe.Web.Endpoints;

/// <summary>Body of <c>POST /api/projects/{projectId}/soul/capture</c>.</summary>
public sealed record CaptureBotMessageRequest(string Text);

/// <summary>Body of <c>PATCH /api/projects/{projectId}/soul/rules/{ruleId}</c>.</summary>
public sealed record UpdateBotRuleStateRequest(bool? Pinned = null, bool? Enabled = null);

/// <summary>
/// JSON API for Bot Soul &amp; Instructions, routines and learned skills. Every route resolves the viewer through
/// <see cref="NoeSseViewerResolver"/> (401/403/503 like the rest of the app) and is scoped to the viewer's workspace:
/// a project of another workspace answers 404. Unsafe methods are additionally CSRF-guarded by the host middleware.
/// Errors are <c>{"error":"code"}</c>.
/// </summary>
public static class BotIntelligenceEndpoints
{
    public const string RoutePrefix = "/api/projects/{projectId}";
    private const long MaxBodyBytes = 256 * 1024;

    /// <summary>camelCase, string enums; ProjectId uses its own string converter.</summary>
    public static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web) { Converters = { new JsonStringEnumConverter() } };

    public static IEndpointRouteBuilder MapNoeBotIntelligenceEndpoints(this IEndpointRouteBuilder app)
    {
        ArgumentNullException.ThrowIfNull(app);
        var group = app.MapGroup(RoutePrefix);

        group.MapGet("/soul", (HttpContext http, string projectId) =>
            Run(http, projectId, async (svc, viewer, pid, ct) => Ok(await svc.GetSoulAsync(viewer, pid, ct))));

        group.MapPut("/soul", (HttpContext http, string projectId) =>
            RunWithBody<SoulUpdateBody>(http, projectId, async (svc, viewer, pid, body, ct) =>
            {
                var request = new UpdateBotSoulRequest(body.SoulMarkdown, body.InstructionsMarkdown);
                var expected = ExpectedRevision(http.Request, body.ExpectedRevision);
                if (expected is null)
                    return Ok(await svc.UpdateSoulAsync(viewer, pid, request, ct));
                if (svc is not BotIntelligenceService live)
                    return Error(StatusCodes.Status503ServiceUnavailable, "revision_check_unavailable");
                return Ok(await live.UpdateSoulAsync(viewer, pid, request, expected, ct));
            }));

        group.MapPost("/soul/rules", (HttpContext http, string projectId) =>
            RunWithBody<CreateBotRuleRequest>(http, projectId, async (svc, viewer, pid, body, ct) =>
                Ok(await svc.AddRuleAsync(viewer, pid, body, ct))));

        group.MapMethods("/soul/rules/{ruleId}", ["PATCH"], (HttpContext http, string projectId, string ruleId) =>
            RunWithBody<UpdateBotRuleStateRequest>(http, projectId, async (svc, viewer, pid, body, ct) =>
                svc is BotIntelligenceService live && await live.SetRuleStateAsync(viewer, pid, ruleId, body.Pinned, body.Enabled, ct) is { } rule
                    ? Ok(rule)
                    : Error(StatusCodes.Status404NotFound, "not_found")));

        group.MapDelete("/soul/rules/{ruleId}", (HttpContext http, string projectId, string ruleId) =>
            Run(http, projectId, async (svc, viewer, pid, ct) =>
                await svc.DeleteRuleAsync(viewer, pid, ruleId, ct) ? Results.NoContent() : Error(StatusCodes.Status404NotFound, "not_found")));

        group.MapPost("/soul/capture", (HttpContext http, string projectId) =>
            RunWithBody<CaptureBotMessageRequest>(http, projectId, async (svc, viewer, pid, body, ct) =>
                Ok(await svc.InspectAndCaptureFromMessageAsync(viewer, pid, body.Text ?? "", ct))));

        group.MapGet("/routines", (HttpContext http, string projectId) =>
            Run(http, projectId, async (svc, viewer, pid, ct) => Ok(await svc.ListRoutinesAsync(viewer, pid, ct))));

        group.MapPost("/routines", (HttpContext http, string projectId) =>
            RunWithBody<CreateRoutineRequest>(http, projectId, async (svc, viewer, pid, body, ct) =>
                Ok(await svc.SaveRoutineAsync(viewer, pid, body, null, ct), StatusCodes.Status201Created)));

        group.MapPut("/routines/{routineId}", (HttpContext http, string projectId, string routineId) =>
            RunWithBody<CreateRoutineRequest>(http, projectId, async (svc, viewer, pid, body, ct) =>
                Ok(await svc.SaveRoutineAsync(viewer, pid, body, routineId, ct))));

        group.MapDelete("/routines/{routineId}", (HttpContext http, string projectId, string routineId) =>
            Run(http, projectId, async (svc, viewer, pid, ct) =>
                await svc.DeleteRoutineAsync(viewer, pid, routineId, ct) ? Results.NoContent() : Error(StatusCodes.Status404NotFound, "not_found")));

        group.MapPost("/routines/{routineId}/run", (HttpContext http, string projectId, string routineId) =>
            Run(http, projectId, async (svc, viewer, pid, ct) =>
                await svc.RunRoutineNowAsync(viewer, pid, routineId, ct) is { } ran
                    ? Ok(ran)
                    : Error(StatusCodes.Status404NotFound, "not_found")));

        group.MapGet("/skills", (HttpContext http, string projectId) =>
            Run(http, projectId, async (svc, viewer, pid, ct) => Ok(await svc.ListSkillsAsync(viewer, pid, ct))));

        group.MapPost("/skills", (HttpContext http, string projectId) =>
            RunWithBody<SaveLearnedSkillRequest>(http, projectId, async (svc, viewer, pid, body, ct) =>
                Ok(await svc.SaveSkillAsync(viewer, pid, body, ct))));

        group.MapDelete("/skills/{skillId}", (HttpContext http, string projectId, string skillId) =>
            Run(http, projectId, async (svc, viewer, pid, ct) =>
                await svc.DeleteSkillAsync(viewer, pid, skillId, ct) ? Results.NoContent() : Error(StatusCodes.Status404NotFound, "not_found")));

        return app;
    }

    private sealed record SoulUpdateBody(string? SoulMarkdown, string? InstructionsMarkdown, long? ExpectedRevision);

    private static long? ExpectedRevision(HttpRequest request, long? expected)
    {
        // Reject ambiguous preconditions instead of silently overriding one of them.
        void Include(string? value)
        {
            if (!long.TryParse(value, NumberStyles.Integer, CultureInfo.InvariantCulture, out var revision)
                || (expected.HasValue && expected.Value != revision))
                throw new BotIntelligenceException("invalid_expected_revision");
            expected = revision;
        }

        foreach (var value in request.Query["expectedRevision"]) Include(value);
        foreach (var value in request.Headers["expectedRevision"]) Include(value);
        foreach (var value in request.Headers["Expected-Revision"]) Include(value);
        foreach (var value in request.Headers["X-Expected-Revision"]) Include(value);
        return expected;
    }

    private delegate Task<IResult> Handler(INoeBotIntelligenceService service, ViewerContext viewer, ProjectId projectId, CancellationToken ct);

    private delegate Task<IResult> BodyHandler<T>(INoeBotIntelligenceService service, ViewerContext viewer, ProjectId projectId, T body, CancellationToken ct);

    private static Task<IResult> RunWithBody<T>(HttpContext http, string projectId, BodyHandler<T> handler) where T : class =>
        Run(http, projectId, async (svc, viewer, pid, ct) =>
        {
            if (http.Request.ContentLength > MaxBodyBytes)
                return Error(StatusCodes.Status413PayloadTooLarge, "body_too_large");
            if (http.Features.Get<IHttpMaxRequestBodySizeFeature>() is { IsReadOnly: false } limit)
                limit.MaxRequestBodySize = MaxBodyBytes;
            if (!http.Request.HasJsonContentType())
                return Error(StatusCodes.Status415UnsupportedMediaType, "json_required");
            T? body;
            try
            {
                body = await http.Request.ReadFromJsonAsync<T>(JsonOptions, ct);
            }
            catch (JsonException)
            {
                return Error(StatusCodes.Status400BadRequest, "invalid_json");
            }
            catch (BadHttpRequestException e) when (e.StatusCode == StatusCodes.Status413PayloadTooLarge)
            {
                return Error(StatusCodes.Status413PayloadTooLarge, "body_too_large");
            }
            return body is null ? Error(StatusCodes.Status400BadRequest, "invalid_json") : await handler(svc, viewer, pid, body, ct);
        });

    private static async Task<IResult> Run(HttpContext http, string projectId, Handler handler)
    {
        CancellationToken ct = http.RequestAborted;
        ResolvedViewer resolved = await ResolveViewerAsync(http, ct);
        if (resolved.Viewer is null)
            return resolved.Denied!;
        if (!ProjectId.TryParse(projectId, out var pid))
            return Error(StatusCodes.Status400BadRequest, "invalid_project_id");
        if (http.RequestServices.GetService<INoeBotIntelligenceService>() is not { } service)
            return Error(StatusCodes.Status503ServiceUnavailable, "unavailable");
        try
        {
            return await handler(service, resolved.Viewer!, pid, ct);
        }
        catch (BotIntelligenceException e)
        {
            return Error(e.Status, e.Code);
        }
    }

    private readonly record struct ResolvedViewer(ViewerContext? Viewer, IResult? Denied);

    private static async ValueTask<ResolvedViewer> ResolveViewerAsync(HttpContext http, CancellationToken ct)
    {
        if (http.RequestServices.GetService<NoeSseViewerResolver>() is not { } resolver)
            return new ResolvedViewer(null, Error(StatusCodes.Status503ServiceUnavailable, "identity_unavailable"));
        var (access, denial) = await resolver.EvaluateAccessAsync(http, ct);
        if (access is null)
        {
            var (status, code) = denial switch
            {
                NoeSseViewerResolver.AccessDenial.Unavailable => (StatusCodes.Status503ServiceUnavailable, "identity_unavailable"),
                NoeSseViewerResolver.AccessDenial.Forbidden => (StatusCodes.Status403Forbidden, "forbidden"),
                _ => (StatusCodes.Status401Unauthorized, "unauthenticated"),
            };
            return new ResolvedViewer(null, Error(status, code));
        }
        http.Items[typeof(SqliteNoeProjectionReader)] = access.Actor; // same request scoping as the app's own endpoints
        ViewerContext viewer = http.RequestServices.GetService<NoeAppViewComposer>() is { } composer
            ? composer.CreateViewer(access, "oled")
            : new ViewerContext(access.UserId, access.UserId.Value, access.UserId.Value, access.WorkspaceId,
                access.Actor.WorkspaceRole ?? WorkspaceRole.Viewer);
        return new ResolvedViewer(viewer, null);
    }

    private static IResult Ok<T>(T value, int status = StatusCodes.Status200OK) =>
        Results.Json(value, JsonOptions, statusCode: status);

    private static IResult Error(int status, string code) =>
        Results.Json(new BotIntelligenceError(code), JsonOptions, statusCode: status);
}

public sealed record BotIntelligenceError(string Error);
