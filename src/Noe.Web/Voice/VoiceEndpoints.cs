using System.Globalization;
using System.Text.Json;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.DependencyInjection;
using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Sse;
using Noe.Web.Streaming;

namespace Noe.Web.Voice;

public static class VoiceEndpoints
{
    private sealed record TranscribeRequest(string? SnippetId, string? Language);

    public static IEndpointRouteBuilder MapNoeVoiceEndpoints(this IEndpointRouteBuilder app)
    {
        var group = app.MapGroup("/api/voice").AddEndpointFilter(AuthorizeAndHandleAsync);
        group.MapGet("/capabilities", CapabilitiesAsync);
        group.MapPost("/snippets", UploadAsync);
        group.MapGet("/snippets/{snippetId}", Playback);
        group.MapPost("/transcribe", TranscribeAsync);
        group.MapPost("/proxy/test", (INoeVoiceCapabilityService service, CancellationToken ct) =>
            service.TestHomeLabProxyAsync(ct));
        return app;
    }

    private static async ValueTask<object?> AuthorizeAndHandleAsync(EndpointFilterInvocationContext invocation, EndpointFilterDelegate next)
    {
        var http = invocation.HttpContext;
        http.Response.Headers.CacheControl = "private, no-store";
        var resolver = http.RequestServices.GetRequiredService<INoeSseViewerResolver>();
        var writing = HttpMethods.IsPost(http.Request.Method);
        ViewerContext viewer;
        if (resolver is NoeSseViewerResolver production)
        {
            if (await production.ResolveAccessAsync(http, http.RequestAborted) is not { Demo: false } access)
                return Results.Unauthorized();
            var role = access.Actor.WorkspaceRole ?? WorkspaceRole.Viewer;
            if (writing && role == WorkspaceRole.Viewer) return Results.StatusCode(403);
            viewer = new(access.UserId, "", "", access.WorkspaceId, role);
        }
        else
        {
            if (http.User.Identity?.IsAuthenticated != true || await resolver.ResolveAsync(http, http.RequestAborted) is not { } identity)
                return Results.Unauthorized();
            viewer = new(identity.UserId, "", "", identity.WorkspaceId, WorkspaceRole.Viewer);
        }
        http.Items[typeof(VoiceEndpoints)] = viewer;
        if (writing)
        {
            if (http.Request.Headers["X-Noe-Csrf"] != "1") return Results.StatusCode(403);
            var maximum = http.Request.HasJsonContentType() ? 4096 :
                http.RequestServices.GetRequiredService<VoiceOptions>().MaxAudioBytes + (http.Request.HasFormContentType ? 65536 : 0);
            if (http.Request.ContentLength > maximum) return Results.StatusCode(413);
            if (http.Features.Get<IHttpMaxRequestBodySizeFeature>() is { IsReadOnly: false } feature &&
                (feature.MaxRequestBodySize is null || feature.MaxRequestBodySize > maximum)) feature.MaxRequestBodySize = maximum;
        }
        try { return await next(invocation); }
        catch (VoiceTooLargeException) { return Results.StatusCode(413); }
        catch (Exception e) when (e is InvalidDataException or JsonException) { return Results.BadRequest(); }
        catch (VoiceProxyException e)
        {
            if (e.RetryAfterSeconds is { } seconds) http.Response.Headers.RetryAfter = seconds.ToString(CultureInfo.InvariantCulture);
            return Results.Json(new { error = e.Message }, statusCode: e.StatusCode);
        }
    }

    private static ViewerContext Viewer(HttpContext http) => (ViewerContext)http.Items[typeof(VoiceEndpoints)]!;

    private static async Task<IResult> CapabilitiesAsync(HttpContext http, INoeVoiceCapabilityService service,
        string? threadId, bool? browserStt, CancellationToken ct)
    {
        if (threadId is not null && !ThreadId.TryParse(threadId, out _)) return Results.BadRequest();
        var capabilities = await service.GetCapabilitiesAsync(Viewer(http), threadId is null ? null : new ThreadId(threadId), ct);
        return Results.Ok(capabilities with
        {
            RecommendedTier = VoiceCapabilityService.Recommend(capabilities.ModelSupportsAudio, browserStt ?? true,
                capabilities.HomeLabProxyConfigured)
        });
    }

    private static async Task<(IFormFile File, string? Language)> FormAsync(HttpRequest request, VoiceOptions options, CancellationToken ct)
    {
        var form = await request.ReadFormAsync(new FormOptions
        {
            MultipartBodyLengthLimit = options.MaxAudioBytes + 65536, ValueLengthLimit = 256, ValueCountLimit = 4
        }, ct);
        if (form.Files.Count != 1 || (form.Files["file"] ?? form.Files["audio"]) is not { } file)
            throw new InvalidDataException();
        if (file.Length > options.MaxAudioBytes) throw new VoiceTooLargeException();
        return (file, form["language"].FirstOrDefault());
    }

    private static async Task<IResult> UploadAsync(HttpContext http, VoiceSnippetStore store, VoiceOptions options, CancellationToken ct)
    {
        var request = http.Request;
        var workspace = Viewer(http).WorkspaceId;
        VoiceSnippetDto snippet;
        if (request.HasFormContentType)
        {
            var (file, _) = await FormAsync(request, options, ct);
            await using var stream = file.OpenReadStream();
            snippet = await store.SaveAsync(workspace, stream, file.FileName, file.ContentType, ct);
        }
        else if (request.ContentType?.StartsWith("audio/", StringComparison.OrdinalIgnoreCase) == true)
            snippet = await store.SaveAsync(workspace, request.Body, null, request.ContentType, ct);
        else return Results.StatusCode(415);
        return Results.Created(snippet.PlaybackUrl, snippet);
    }

    private static IResult Playback(HttpContext http, string snippetId, VoiceSnippetStore store)
    {
        if (!store.TryResolvePath(Viewer(http).WorkspaceId, snippetId, out var path, out var snippet)) return Results.NotFound();
        http.Response.Headers.XContentTypeOptions = "nosniff";
        return Results.File(path, snippet.MediaType, enableRangeProcessing: true);
    }

    private static async Task<IResult> TranscribeAsync(HttpContext http, VoiceSnippetStore store, VoiceOptions options,
        HomeLabSttProxyClient proxy, CancellationToken ct)
    {
        if (!options.Configured) return Results.StatusCode(503);
        if (http.Request.HasJsonContentType())
        {
            var input = await http.Request.ReadFromJsonAsync<TranscribeRequest>(ct);
            if (input?.SnippetId is null) return Results.BadRequest();
            if (!store.TryResolvePath(Viewer(http).WorkspaceId, input.SnippetId, out var path, out var snippet)) return Results.NotFound();
            await using var audio = File.OpenRead(path);
            return Results.Ok(await proxy.TranscribeAsync(audio, snippet.FileName, snippet.MediaType, input.Language, ct));
        }
        if (!http.Request.HasFormContentType) return Results.StatusCode(415);
        var (file, language) = await FormAsync(http.Request, options, ct);
        await using var stream = file.OpenReadStream();
        return Results.Ok(await proxy.TranscribeAsync(stream, file.FileName, file.ContentType, language, ct));
    }
}
