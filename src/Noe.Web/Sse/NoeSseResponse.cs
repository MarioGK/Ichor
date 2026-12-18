using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Http.Features;

namespace Noe.Web.Sse;

/// <summary>SSE response preparation shared by <c>/sse/app</c> and every short-lived <c>/frag/*</c> response (plan §18.5 rule 3).</summary>
public static class NoeSseResponse
{
    public const string ContentType = "text/event-stream";
    public const string CacheControl = "no-cache, no-transform";

    /// <summary>
    /// Sets the SSE headers, disables response buffering and opts out of HTTPS response compression. Call before the
    /// response starts. Never sets the HTTP/1.1-only <c>Connection</c> header (invalid on HTTP/2 and HTTP/3).
    /// </summary>
    public static void Prepare(HttpContext context)
    {
        ArgumentNullException.ThrowIfNull(context);
        HttpResponse response = context.Response;
        if (response.HasStarted)
            throw new InvalidOperationException("The SSE response has already started.");

        response.StatusCode = StatusCodes.Status200OK;
        response.ContentType = ContentType;
        response.ContentLength = null;
        response.Headers.CacheControl = CacheControl;
        response.Headers["X-Accel-Buffering"] = "no";

        context.Features.Get<IHttpResponseBodyFeature>()?.DisableBuffering();

        // UseResponseCompression() replaces this feature for downstream handlers, so mutate the live instance.
        if (context.Features.Get<IHttpsCompressionFeature>() is { } compression)
            compression.Mode = HttpsCompressionMode.DoNotCompress;
    }

    /// <summary><see cref="Prepare"/> followed by <c>Response.StartAsync</c>, so headers reach the client at once.</summary>
    public static async Task StartAsync(HttpContext context, CancellationToken ct)
    {
        Prepare(context);
        await context.Response.StartAsync(ct).ConfigureAwait(false);
    }
}
