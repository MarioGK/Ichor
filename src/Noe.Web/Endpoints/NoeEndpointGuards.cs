using System.Text.Json;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using Noe.Primitives;
using Noe.Primitives.Serialization;
using Noe.Web.Middleware;
using Noe.Web.Realtime;

namespace Noe.Web.Endpoints;

/// <summary>Shared auth, CSRF, body-size and JSON error guards for REST/API endpoint groups.</summary>
internal static class NoeEndpointGuards
{
    internal const long DefaultJsonBodyLimit = 256 * 1024;
    internal const long SmallJsonBodyLimit = 64 * 1024;

    internal sealed record ApiError(string Error);

    internal readonly record struct GuardResult(NoeAppEndpoints.RequestAccess? Access, IResult? Denied);

    internal static bool IsSafeMethod(string method) =>
        HttpMethods.IsGet(method) || HttpMethods.IsHead(method) || HttpMethods.IsOptions(method);

    internal static async ValueTask<GuardResult> AuthorizeAsync(
        HttpContext http,
        bool allowDemo = false,
        bool requireAuthenticatedSession = false,
        bool requireWriteRole = false,
        bool requireCsrfOnMutation = false,
        bool requireBrowserCsrfOnMutation = false,
        int missingCircuitStatus = StatusCodes.Status503ServiceUnavailable,
        string? missingCircuitCode = null,
        string cacheControl = "no-store",
        JsonSerializerOptions? errorJsonOptions = null,
        bool jsonErrorBody = true)
    {
        http.Response.Headers.CacheControl = cacheControl;

        if (http.RequestServices.GetService<NoeCircuitContext>() is null)
        {
            IResult unavailable = missingCircuitCode is not null
                ? JsonError(missingCircuitStatus, missingCircuitCode, errorJsonOptions)
                : Results.StatusCode(missingCircuitStatus);
            return new(null, unavailable);
        }

        if (await NoeAppEndpoints.ResolveAccessAsync(http).ConfigureAwait(false) is not { } access)
            return new(null, Results.Empty);

        if ((!allowDemo && access.Demo)
            || (requireAuthenticatedSession && access.Actor.SessionId is null && http.User.Identity?.IsAuthenticated != true))
        {
            return new(null, Results.Unauthorized());
        }

        if (!IsSafeMethod(http.Request.Method))
        {
            bool roleDenied = requireWriteRole
                && access.Viewer.Role is not (WorkspaceRole.Owner or WorkspaceRole.Collaborator);
            bool csrfDenied = (requireCsrfOnMutation && !NoeAppEndpoints.HasAntiForgeryHeader(http.Request))
                || (requireBrowserCsrfOnMutation && !PassesBrowserMutationCsrf(http));
            if (roleDenied || csrfDenied)
            {
                IResult forbidden = jsonErrorBody
                    ? JsonError(StatusCodes.Status403Forbidden, "forbidden", errorJsonOptions)
                    : Results.StatusCode(StatusCodes.Status403Forbidden);
                return new(null, forbidden);
            }
        }

        return new(access, null);
    }

    internal static bool PassesBrowserMutationCsrf(HttpContext context)
    {
        HttpRequest request = context.Request;
        var options = NoeAppEndpoints.GuardOptions(context.RequestServices);
        string origin = request.Headers.Origin.ToString();
        string site = request.Headers["Sec-Fetch-Site"].ToString();
        bool hasSessionCookie = request.Cookies.ContainsKey(options.SessionCookieName)
            || request.Cookies.ContainsKey(NoeHostGuards.SessionCookieNameFor(true, options));
        if (context.GetNoeSession() is null && !hasSessionCookie && origin.Length == 0 && site.Length == 0)
            return true;

        bool sameOrigin = origin.Length == 0
            || string.Equals(origin, $"{request.Scheme}://{request.Host}", StringComparison.OrdinalIgnoreCase);
        return sameOrigin && site is ("" or "same-origin") && NoeAppEndpoints.HasAntiForgeryHeader(request);
    }

    internal static IResult? EnforceBodySizeHeader(
        HttpContext http,
        long maxBytes,
        out long effectiveLimit,
        JsonSerializerOptions? errorJsonOptions = null,
        bool jsonErrorBody = true)
    {
        effectiveLimit = NoeAppEndpoints.LimitBody(http.Request, maxBytes);
        if (http.Request.ContentLength > effectiveLimit)
        {
            return jsonErrorBody
                ? JsonError(StatusCodes.Status413PayloadTooLarge, "body_too_large", errorJsonOptions)
                : Results.StatusCode(StatusCodes.Status413PayloadTooLarge);
        }
        return null;
    }

    internal static async ValueTask<object?> RunWithBodyLimitAsync(
        HttpContext http,
        long maxBytes,
        EndpointFilterInvocationContext invocation,
        EndpointFilterDelegate next,
        JsonSerializerOptions? errorJsonOptions = null,
        bool jsonErrorBody = true)
    {
        if (EnforceBodySizeHeader(http, maxBytes, out long cap, errorJsonOptions, jsonErrorBody) is { } tooLarge)
            return tooLarge;

        Stream original = http.Request.Body;
        using var limited = new NoeAppEndpoints.LimitedBody(original, cap);
        http.Request.Body = limited;
        try
        {
            return await next(invocation).ConfigureAwait(false);
        }
        catch (BadHttpRequestException ex) when (ex.StatusCode == StatusCodes.Status413PayloadTooLarge)
        {
            return jsonErrorBody
                ? JsonError(StatusCodes.Status413PayloadTooLarge, "body_too_large", errorJsonOptions)
                : Results.StatusCode(StatusCodes.Status413PayloadTooLarge);
        }
        finally
        {
            http.Request.Body = original;
        }
    }

    internal static async ValueTask<(T? Body, IResult? Error)> ReadJsonBodyAsync<T>(
        HttpContext http,
        long maxBytes,
        JsonSerializerOptions jsonOptions,
        CancellationToken ct) where T : class
    {
        if (EnforceBodySizeHeader(http, maxBytes, out long cap, jsonOptions) is { } tooLarge)
            return (null, tooLarge);
        if (!http.Request.HasJsonContentType())
            return (null, JsonError(StatusCodes.Status415UnsupportedMediaType, "json_required", jsonOptions));

        Stream original = http.Request.Body;
        using var limited = new NoeAppEndpoints.LimitedBody(original, cap);
        http.Request.Body = limited;
        try
        {
            T? body = await http.Request.ReadFromJsonAsync<T>(jsonOptions, ct).ConfigureAwait(false);
            return body is null
                ? (null, JsonError(StatusCodes.Status400BadRequest, "invalid_json", jsonOptions))
                : (body, null);
        }
        catch (JsonException)
        {
            return (null, JsonError(StatusCodes.Status400BadRequest, "invalid_json", jsonOptions));
        }
        catch (BadHttpRequestException ex) when (ex.StatusCode == StatusCodes.Status413PayloadTooLarge)
        {
            return (null, JsonError(StatusCodes.Status413PayloadTooLarge, "body_too_large", jsonOptions));
        }
        finally
        {
            http.Request.Body = original;
        }
    }

    internal static IResult JsonError(int statusCode, string code, JsonSerializerOptions? options = null) =>
        Results.Json(new ApiError(code), options ?? NoeJsonConventions.Options, statusCode: statusCode);
}
