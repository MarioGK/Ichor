using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Net.Http.Headers;

namespace Noe.Web.Assets;

/// <summary>Holds the bundle once the pipeline can read the static files; empty until then and in Development.</summary>
public sealed class NoeStylesheetBundleHolder
{
    public NoeStylesheetBundle? Bundle { get; set; }
}

public static class NoeStylesheetEndpoints
{
    private const string Immutable = "public, max-age=31536000, immutable";

    /// <summary>Serves the bundle with bytes compressed at startup, so no request pays for compression.</summary>
    public static void MapNoeStylesheetBundle(this IEndpointRouteBuilder app)
    {
        ArgumentNullException.ThrowIfNull(app);
        app.MapMethods(NoeStylesheetBundle.Path, ["GET", "HEAD"], static (HttpContext http) =>
        {
            if (http.RequestServices.GetService<NoeStylesheetBundleHolder>()?.Bundle is not { } bundle)
                return Results.NotFound();

            // Only the current hash is immutable. A page from an older deploy gets today's CSS without caching it as its own.
            http.Response.Headers.CacheControl = string.Equals(http.Request.Query["v"], bundle.Hash, StringComparison.Ordinal)
                ? Immutable
                : "no-cache";
            http.Response.Headers.Vary = HeaderNames.AcceptEncoding;

            var (body, encoding) = Negotiate(http.Request, bundle);
            if (encoding is not null)
                http.Response.Headers.ContentEncoding = encoding;
            return Results.Bytes(body, "text/css; charset=utf-8", entityTag: new EntityTagHeaderValue($"\"{bundle.Hash}{encoding}\""));
        });
    }

    private static (ReadOnlyMemory<byte> Body, string? Encoding) Negotiate(HttpRequest request, NoeStylesheetBundle bundle)
    {
        var accepted = request.GetTypedHeaders().AcceptEncoding;
        bool Accepts(string name) => accepted.Any(e => e.Quality is not 0 && e.Value.Equals(name, StringComparison.OrdinalIgnoreCase));
        return Accepts("br") ? (bundle.Brotli, "br") : Accepts("gzip") ? (bundle.Gzip, "gzip") : (bundle.Content, null);
    }
}
