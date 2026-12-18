using System.Buffers;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.DependencyInjection;

namespace Noe.GitHub.Ingress;

/// <summary>
/// Thin HTTP adapter for <c>POST /hooks/github</c>. When <see cref="GitHubIngressOptions.RequirePublicListener"/> is set,
/// requests that did not arrive on the public webhook listener get a plain 404, like any other unknown path there.
/// </summary>
public static class GitHubWebhookEndpoint
{
    public const string Route = "/hooks/github";

    public static IEndpointConventionBuilder MapNoeGitHubWebhook(this IEndpointRouteBuilder endpoints, string pattern = Route)
    {
        ArgumentNullException.ThrowIfNull(endpoints);
        return endpoints.MapPost(pattern, static async context =>
        {
            var services = context.RequestServices;
            var result = await HandleAsync(context, services.GetRequiredService<GitHubWebhookIngress>(),
                services.GetRequiredService<GitHubIngressOptions>(), context.RequestAborted).ConfigureAwait(false);
            await result.ExecuteAsync(context).ConfigureAwait(false);
        });
    }

    public static async Task<IResult> HandleAsync(
        HttpContext context, GitHubWebhookIngress ingress, GitHubIngressOptions options, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(context);
        ArgumentNullException.ThrowIfNull(ingress);
        ArgumentNullException.ThrowIfNull(options);
        if (options.RequirePublicListener && options.IsPublicListener?.Invoke(context) != true)
            return Results.NotFound();
        if (!HttpMethods.IsPost(context.Request.Method))
            return Results.StatusCode(StatusCodes.Status405MethodNotAllowed);

        var headers = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (var name in (ReadOnlySpan<string>)[GitHubWebhookHeaders.Delivery, GitHubWebhookHeaders.Event,
                     GitHubWebhookHeaders.Signature256, GitHubWebhookHeaders.ContentType])
        {
            var values = context.Request.Headers[name];
            if (values.Count == 1 && values[0] is { } value)
                headers[name] = value;
            else if (values.Count > 1)
                return Error(StatusCodes.Status400BadRequest, "duplicate_header", $"{name} must appear once.");
        }

        GitHubIngressResult result;
        try
        {
            result = await ingress.IngestGitHubAsync(
                new GitHubWebhookRequest(headers, context.Request.Body, context.Request.ContentLength), ct).ConfigureAwait(false);
        }
        catch (BadHttpRequestException error)
        {
            // Kestrel enforces the listener body cap itself (413) and reports malformed framing (400).
            return Error(error.StatusCode, "bad_request", "The request body could not be read.");
        }
        catch (IOException) when (ct.IsCancellationRequested || context.RequestAborted.IsCancellationRequested)
        {
            return Error(StatusCodes.Status400BadRequest, "aborted", "The request was aborted.");
        }

        if (result.Receipt is { } receipt)
        {
            return Json(result.StatusCode, w =>
            {
                w.WriteString("deliveryId", receipt.DeliveryId);
                w.WriteBoolean("duplicate", receipt.Deduplicated);
                w.WriteString("payloadDigest", receipt.PayloadDigest.Value);
                if (receipt.EventId is { } eventId)
                    w.WriteString("eventId", eventId.Value);
            });
        }

        return Error(result.StatusCode, result.ErrorCode ?? "rejected", result.Message ?? "Webhook rejected.");
    }

    private static IResult Error(int status, string code, string message) => Json(status, w =>
    {
        w.WriteString("error", code);
        w.WriteString("message", message);
    });

    private static IResult Json(int status, Action<Utf8JsonWriter> write)
    {
        var buffer = new ArrayBufferWriter<byte>(256);
        using (var writer = new Utf8JsonWriter(buffer))
        {
            writer.WriteStartObject();
            write(writer);
            writer.WriteEndObject();
        }

        return Results.Text(Encoding.UTF8.GetString(buffer.WrittenSpan), "application/json", Encoding.UTF8, status);
    }
}
