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
using Noe.Web.Endpoints;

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
        var guard = await NoeEndpointGuards.AuthorizeAsync(
            http,
            requireWriteRole: true,
            requireCsrfOnMutation: true,
            missingCircuitStatus: StatusCodes.Status401Unauthorized,
            cacheControl: "private, no-store",
            jsonErrorBody: false).ConfigureAwait(false);
        if (guard.Denied is not null)
            return guard.Denied;

        http.Items[typeof(VoiceEndpoints)] = guard.Access!.Viewer;
        try
        {
            if (HttpMethods.IsPost(http.Request.Method))
            {
                var maximum = http.Request.HasJsonContentType() ? 4096L :
                    http.RequestServices.GetRequiredService<VoiceOptions>().MaxAudioBytes + (http.Request.HasFormContentType ? 65536L : 0L);
                return await NoeEndpointGuards.RunWithBodyLimitAsync(
                    http, maximum, invocation, next, jsonErrorBody: false).ConfigureAwait(false);
            }
            return await next(invocation).ConfigureAwait(false);
        }
        catch (VoiceTooLargeException) { return Results.StatusCode(StatusCodes.Status413PayloadTooLarge); }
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
        var capabilities = await service.GetCapabilitiesAsync(Viewer(http), threadId is null ? null : new ThreadId(threadId), ct).ConfigureAwait(false);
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
        }, ct).ConfigureAwait(false);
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
            var (file, _) = await FormAsync(request, options, ct).ConfigureAwait(false);
            await using var stream = file.OpenReadStream();
            snippet = await store.SaveAsync(workspace, stream, file.FileName, file.ContentType, ct).ConfigureAwait(false);
        }
        else if (request.ContentType?.StartsWith("audio/", StringComparison.OrdinalIgnoreCase) == true)
            snippet = await store.SaveAsync(workspace, request.Body, null, request.ContentType, ct).ConfigureAwait(false);
        else return Results.StatusCode(StatusCodes.Status415UnsupportedMediaType);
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
        if (!options.Configured) return Results.StatusCode(StatusCodes.Status503ServiceUnavailable);
        if (http.Request.HasJsonContentType())
        {
            var input = await http.Request.ReadFromJsonAsync<TranscribeRequest>(ct).ConfigureAwait(false);
            if (input?.SnippetId is null) return Results.BadRequest();
            if (!store.TryResolvePath(Viewer(http).WorkspaceId, input.SnippetId, out var path, out var snippet)) return Results.NotFound();
            await using var audio = File.OpenRead(path);
            return Results.Ok(await proxy.TranscribeAsync(audio, snippet.FileName, snippet.MediaType, input.Language, ct).ConfigureAwait(false));
        }
        if (!http.Request.HasFormContentType) return Results.StatusCode(StatusCodes.Status415UnsupportedMediaType);
        var (file, language) = await FormAsync(http.Request, options, ct).ConfigureAwait(false);
        await using var stream = file.OpenReadStream();
        return Results.Ok(await proxy.TranscribeAsync(stream, file.FileName, file.ContentType, language, ct).ConfigureAwait(false));
    }
}
