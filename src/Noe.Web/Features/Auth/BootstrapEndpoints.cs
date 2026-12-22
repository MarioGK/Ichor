using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.DependencyInjection;
using Noe.Contracts.Policy;
using Noe.Identity.Sessions;
using Noe.Primitives;
using Noe.Web.Middleware;
using SameSiteMode = Microsoft.AspNetCore.Http.SameSiteMode;

namespace Noe.Web.Endpoints;

public static partial class NoeAppEndpoints
{
    private const int MaxBootstrapBodyBytes = 4 * 1024;

    private const string BootstrapScript =
        "(function(){var s=document.getElementById('s');var m=/^#c=([^&]{8,1024})$/.exec(location.hash);"
        + "history.replaceState(null,'',location.pathname);"
        + "if(!m){s.textContent='This sign-in link is missing its code.';return;}"
        + "var code;try{code=decodeURIComponent(m[1]);}catch(e){s.textContent='This sign-in link is malformed.';return;}"
        + "fetch('/auth/bootstrap',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json','X-Noe-Csrf':'1'},body:JSON.stringify({code:code})})"
        + ".then(function(r){if(r.ok){location.replace('/');}else{s.textContent='This sign-in link has expired or was already used.';}},"
        + "function(){s.textContent='Could not reach Noe. Check the connection and reload.';});})();";

    private static readonly string BootstrapScriptHash = Convert.ToBase64String(SHA256.HashData(Encoding.UTF8.GetBytes(BootstrapScript)));

    private static void MapBootstrapEndpoints(IEndpointRouteBuilder endpoints)
    {
        endpoints.MapGet(BootstrapPattern, static context => WriteBootstrapPageAsync(context)).WithDisplayName("Noe bootstrap page");
        endpoints.MapPost(BootstrapPattern, static context => ExchangeBootstrapCodeAsync(context)).WithDisplayName("Noe bootstrap exchange");
    }

    /// <summary>
    /// The loopback sign-in landing page. The one-use code travels in the URL fragment (<c>#c=</c>), which browsers
    /// never send to servers or put in Referer headers; the page strips it from history and POSTs it once.
    /// </summary>
    private static Task WriteBootstrapPageAsync(HttpContext context)
    {
        HttpResponse response = context.Response;
        response.StatusCode = StatusCodes.Status200OK;
        response.ContentType = "text/html; charset=utf-8";
        response.Headers.CacheControl = "no-store";
        response.Headers.XContentTypeOptions = "nosniff";
        response.Headers["Referrer-Policy"] = "no-referrer";
        response.Headers.XFrameOptions = "DENY";
        response.Headers.ContentSecurityPolicy =
            $"default-src 'none'; script-src 'sha256-{BootstrapScriptHash}'; connect-src 'self'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

        string html = "<!DOCTYPE html><html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"robots\" content=\"noindex\">"
            + "<meta name=\"referrer\" content=\"no-referrer\"><title>Signing in · Noe</title>"
            + "<style>body{font:15px system-ui,sans-serif;background:#000;color:#e6e6e6;display:grid;place-items:center;min-height:100vh;margin:0}</style>"
            + "</head><body><p id=\"s\" role=\"status\">Signing you in…</p><script>" + BootstrapScript + "</script></body></html>";
        return response.WriteAsync(html, context.RequestAborted);
    }

    /// <summary>Exchanges a one-use bootstrap code for a device session cookie. The code is never logged or echoed.</summary>
    private static async Task ExchangeBootstrapCodeAsync(HttpContext context)
    {
        HttpRequest request = context.Request;
        CancellationToken ct = context.RequestAborted;
        context.Response.Headers.CacheControl = "no-store";
        if (!HasAntiForgeryHeader(request))
        {
            await WriteJsonAsync(context, StatusCodes.Status403Forbidden, Json(static w => w.WriteString("error", "csrf"))).ConfigureAwait(false);
            return;
        }

        IServiceProvider services = context.RequestServices;
        if (services.GetService<IDeviceSessionTokenService>() is not { } sessions)
        {
            await WriteJsonAsync(context, StatusCodes.Status503ServiceUnavailable, Json(static w => w.WriteString("error", "identity_unavailable"))).ConfigureAwait(false);
            return;
        }

        byte[]? body = await ReadBoundedAsync(request, MaxBootstrapBodyBytes, ct).ConfigureAwait(false);
        if (body is null)
        {
            await WriteJsonAsync(context, StatusCodes.Status413PayloadTooLarge, Json(static w => w.WriteString("error", "too_large"))).ConfigureAwait(false);
            return;
        }

        string? code = null;
        string? deviceId = null;
        try
        {
            using JsonDocument document = JsonDocument.Parse(body);
            if (document.RootElement.ValueKind == JsonValueKind.Object)
            {
                if (document.RootElement.TryGetProperty("code", out JsonElement c) && c.ValueKind == JsonValueKind.String)
                    code = c.GetString();
                if (document.RootElement.TryGetProperty("deviceId", out JsonElement d) && d.ValueKind == JsonValueKind.String)
                    deviceId = d.GetString();
            }
        }
        catch (JsonException)
        {
            code = null;
        }

        if (code is null || code.Length is < 8 or > 1024 || code.Any(char.IsControl))
        {
            await WriteJsonAsync(context, StatusCodes.Status400BadRequest, Json(static w => w.WriteString("error", "invalid_code"))).ConfigureAwait(false);
            return;
        }

        deviceId = ValidDeviceId(deviceId) ?? ValidDeviceId(request.Cookies[DeviceCookieName]) ?? Guid.CreateVersion7().ToString("N", CultureInfo.InvariantCulture);
        Sha256Digest userAgent = IdentityTokens.ComputeUserAgentDigest(request.Headers.UserAgent.ToString());
        NoeResult<IssuedDeviceSession> result = await sessions
            .ExchangeBootstrapCodeWithTokenAsync(new BootstrapCodeExchange(code, deviceId, userAgent), ct)
            .ConfigureAwait(false);

        if (!result.IsSuccess)
        {
            await WriteJsonAsync(context, StatusCodes.Status401Unauthorized, Json(static w => w.WriteString("error", "invalid_or_expired"))).ConfigureAwait(false);
            return;
        }

        IssuedDeviceSession issued = result.Value;
        NoeHostGuardOptions options = GuardOptions(services);
        bool secure = request.IsHttps;
        context.Response.Cookies.Append(DeviceCookieName, deviceId, new CookieOptions
        {
            HttpOnly = true,
            SameSite = SameSiteMode.Strict,
            Secure = secure,
            Path = "/",
            IsEssential = true,
            MaxAge = TimeSpan.FromDays(400),
        });
        NoeHostGuards.AppendSessionCookie(context, issued, options);
        // HostOriginCsrfGuard expects a nonempty custom header, not a second bearer credential.
        context.Response.Headers[options.CsrfHeaderName] = "1";
        await WriteJsonAsync(context, StatusCodes.Status200OK, Json(w =>
        {
            w.WriteString("csrf", "1");
            w.WriteString("expiresAt", issued.AbsoluteExpiresAt);
            if (issued.WorkspaceId is { } workspace)
                w.WriteString("workspaceId", workspace.Value);
        })).ConfigureAwait(false);
    }

    private static string? ValidDeviceId(string? value) =>
        value is { Length: >= 8 and <= 128 } && value.All(static ch => char.IsAsciiLetterOrDigit(ch) || ch is '-' or '_') ? value : null;
}
