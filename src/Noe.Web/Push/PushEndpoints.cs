using System.Security.Claims;
using System.Text.Json;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.AspNetCore.Routing;
using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Endpoints;

namespace Noe.Web.Push;

/// <summary>
/// Minimal API endpoints for Web Push VAPID public key retrieval and subscription lifecycle.
/// Mount from <c>Program.cs</c> alongside <c>NoeWebEndpoints</c>.
/// </summary>
public static class PushEndpoints
{
    public const string VapidPublicKeyRoute = "/api/push/vapid-public-key";
    public const string SubscribeRoute = "/cmd/push/subscribe";
    public const string UnsubscribeRoute = "/cmd/push/unsubscribe";

    public static IEndpointRouteBuilder MapNoePushEndpoints(this IEndpointRouteBuilder endpoints)
    {
        ArgumentNullException.ThrowIfNull(endpoints);

        endpoints.MapGet(VapidPublicKeyRoute, GetVapidPublicKeyAsync);
        endpoints.MapPost(SubscribeRoute, SubscribeAsync)
            .AddEndpointFilter(NoeAppEndpoints.GuardBrowserMutationAsync);
        endpoints.MapDelete(UnsubscribeRoute, UnsubscribeAsync)
            .AddEndpointFilter(NoeAppEndpoints.GuardBrowserMutationAsync);

        return endpoints;
    }

    private static async Task<IResult> GetVapidPublicKeyAsync(
        IVapidKeyProvider keyProvider,
        CancellationToken ct)
    {
        string publicKey = await keyProvider.GetPublicKeyAsync(ct).ConfigureAwait(false);
        return Results.Json(
            new VapidPublicKeyResponse(publicKey),
            WebPushJsonContext.Default.VapidPublicKeyResponse);
    }

    private static async Task<IResult> SubscribeAsync(
        HttpContext context,
        IPushNotificationService pushService,
        CancellationToken ct)
    {
        if (!TryResolveUserId(context.User, out UserId userId))
        {
            return Results.Json(
                new PushErrorResponse("Authentication is required to register a push subscription."),
                WebPushJsonContext.Default.PushErrorResponse,
                statusCode: StatusCodes.Status401Unauthorized);
        }

        PushSubscribeRequest? request;
        try
        {
            request = await JsonSerializer.DeserializeAsync(
                context.Request.Body,
                WebPushJsonContext.Default.PushSubscribeRequest,
                ct).ConfigureAwait(false);
        }
        catch (JsonException)
        {
            return Results.Json(
                new PushErrorResponse("Invalid JSON request body."),
                WebPushJsonContext.Default.PushErrorResponse,
                statusCode: StatusCodes.Status400BadRequest);
        }

        if (request is null)
        {
            return Results.Json(
                new PushErrorResponse("Request body is required."),
                WebPushJsonContext.Default.PushErrorResponse,
                statusCode: StatusCodes.Status400BadRequest);
        }

        string p256dh = request.P256dh ?? request.Keys?.P256dh ?? string.Empty;
        string auth = request.Auth ?? request.Keys?.Auth ?? string.Empty;

        var record = new PushSubscriptionRecord(
            UserId: userId,
            Endpoint: request.Endpoint ?? string.Empty,
            P256dh: p256dh,
            Auth: auth,
            DeviceLabel: request.DeviceLabel);

        PushSubscriptionValidationResult validation = PushSubscriptionValidator.Validate(record);
        if (!validation.IsValid || validation.NormalizedEndpoint is null)
        {
            return Results.Json(
                new PushErrorResponse(validation.Error ?? "Invalid push subscription."),
                WebPushJsonContext.Default.PushErrorResponse,
                statusCode: StatusCodes.Status400BadRequest);
        }

        await pushService.SubscribeAsync(record with { Endpoint = validation.NormalizedEndpoint }, ct).ConfigureAwait(false);
        string endpointHash = PushSubscriptionValidator.ComputeEndpointHash(validation.NormalizedEndpoint);

        return Results.Json(
            new PushSubscribeResponse(true, endpointHash),
            WebPushJsonContext.Default.PushSubscribeResponse);
    }

    private static async Task<IResult> UnsubscribeAsync(
        HttpContext context,
        IPushNotificationService pushService,
        CancellationToken ct)
    {
        if (!TryResolveUserId(context.User, out UserId userId))
        {
            return Results.Json(
                new PushErrorResponse("Authentication is required to remove a push subscription."),
                WebPushJsonContext.Default.PushErrorResponse,
                statusCode: StatusCodes.Status401Unauthorized);
        }

        string? endpoint = context.Request.Query["endpoint"].ToString();
        if (string.IsNullOrWhiteSpace(endpoint)
            && context.Features.Get<IHttpRequestBodyDetectionFeature>()?.CanHaveBody == true)
        {
            try
            {
                PushUnsubscribeRequest? request = await JsonSerializer.DeserializeAsync(
                    context.Request.Body,
                    WebPushJsonContext.Default.PushUnsubscribeRequest,
                    ct).ConfigureAwait(false);
                endpoint = request?.Endpoint;
            }
            catch (JsonException)
            {
                return Results.Json(
                    new PushErrorResponse("Invalid JSON request body."),
                    WebPushJsonContext.Default.PushErrorResponse,
                    statusCode: StatusCodes.Status400BadRequest);
            }
        }

        if (string.IsNullOrWhiteSpace(endpoint))
        {
            return Results.Json(
                new PushErrorResponse("Endpoint is required."),
                WebPushJsonContext.Default.PushErrorResponse,
                statusCode: StatusCodes.Status400BadRequest);
        }

        bool removed = await pushService.UnsubscribeAsync(userId, endpoint, ct).ConfigureAwait(false);
        return Results.Json(
            new PushUnsubscribeResponse(removed),
            WebPushJsonContext.Default.PushUnsubscribeResponse);
    }

    private static bool TryResolveUserId(ClaimsPrincipal user, out UserId userId)
    {
        userId = default;
        if (user.Identity?.IsAuthenticated != true)
        {
            return false;
        }

        string? rawId =
            user.FindFirstValue("noe:user_id")
            ?? user.FindFirstValue(ClaimTypes.NameIdentifier)
            ?? user.FindFirstValue("sub");

        return UserId.TryParse(rawId, out userId);
    }
}
