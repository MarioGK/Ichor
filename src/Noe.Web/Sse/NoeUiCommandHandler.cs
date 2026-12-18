using System.Buffers;
using System.Text.Json;
using System.Text.Json.Serialization.Metadata;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Logging;
using Noe.Abstractions.Ui;

namespace Noe.Web.Sse;

/// <summary>Command-request guard shared by every <c>/cmd/*</c> endpoint (plan §18.4).</summary>
public static class NoeCommandRequest
{
    public const string DatastarRequestHeader = "Datastar-Request";
    public const string CsrfHeader = "X-Noe-Csrf";

    /// <summary>
    /// True when the request carries <c>Datastar-Request: true</c> (sent by Datastar actions) or a non-empty
    /// <c>X-Noe-Csrf</c> (sent by <c>noe.js</c> and the Web Components). Cross-site forms cannot set either header.
    /// </summary>
    public static bool HasAntiForgeryHeader(HttpRequest request)
    {
        ArgumentNullException.ThrowIfNull(request);
        if (string.Equals(request.Headers[DatastarRequestHeader], "true", StringComparison.OrdinalIgnoreCase))
            return true;

        return !string.IsNullOrWhiteSpace(request.Headers[CsrfHeader]);
    }
}

/// <summary><c>POST /cmd/ui/focus</c> and <c>POST /cmd/ui/heartbeat</c>.</summary>
public sealed class NoeUiCommandHandler(
    ITopicConnectionManager connections,
    INoeSseViewerResolver viewers,
    NoeSseConnectionRegistry registry,
    TimeProvider timeProvider,
    ILogger<NoeUiCommandHandler> logger)
{
    /// <summary>UI commands are tiny JSON objects; anything larger is rejected before parsing.</summary>
    public const int MaxBodyBytes = 16 * 1024;

    /// <summary>
    /// Retargets the tab's SSE topic set: 204 when applied, 404 when the tab has no live stream (or belongs to another
    /// user), 400 for a bad body or cid, 403 without an anti-forgery header, 401 without a viewer.
    /// </summary>
    public async Task HandleFocusAsync(HttpContext context)
    {
        ArgumentNullException.ThrowIfNull(context);
        CancellationToken ct = context.RequestAborted;
        if (!NoeCommandRequest.HasAntiForgeryHeader(context.Request))
        {
            context.Response.StatusCode = StatusCodes.Status403Forbidden;
            return;
        }

        NoeSseViewer? viewer = await viewers.ResolveAsync(context, ct).ConfigureAwait(false);
        if (viewer is null)
        {
            context.Response.StatusCode = StatusCodes.Status401Unauthorized;
            return;
        }

        (bool ok, UiFocusCommand? command) = await TryReadAsync(context, NoeWebJsonContext.Default.UiFocusCommand).ConfigureAwait(false);
        if (!ok)
            return;

        command ??= new UiFocusCommand();
        string? cid = command.Cid ?? context.Request.Query["cid"];
        if (!NoeConnectionIds.IsValid(cid))
        {
            context.Response.StatusCode = StatusCodes.Status400BadRequest;
            return;
        }

        NoeSseConnection? connection = registry.GetActive(cid);
        if (connection is null || connection.Viewer.UserId != viewer.UserId || connection.Viewer.WorkspaceId != viewer.WorkspaceId)
        {
            context.Response.StatusCode = StatusCodes.Status404NotFound;
            return;
        }

        NoeSseFocus focus = await viewers.ResolveFocusAsync(connection.Viewer, command with { Cid = cid }, ct).ConfigureAwait(false);
        connections.UpdateFocus(cid, focus.ProjectId, focus.ThreadId, focus.Topics);
        connection.SetFocus(focus);
        connection.Touch(timeProvider.GetUtcNow());
        logger.LogDebug("SSE {ConnectionId} focus → {Topics}.", cid, focus.Topics);
        context.Response.StatusCode = StatusCodes.Status204NoContent;
    }

    /// <summary>
    /// Touches presence and the server-side cursor of the tab. Always 204 once the request is valid: a heartbeat may
    /// legitimately arrive before the tab's stream is (re)connected.
    /// </summary>
    public async Task HandleHeartbeatAsync(HttpContext context)
    {
        ArgumentNullException.ThrowIfNull(context);
        CancellationToken ct = context.RequestAborted;
        if (!NoeCommandRequest.HasAntiForgeryHeader(context.Request))
        {
            context.Response.StatusCode = StatusCodes.Status403Forbidden;
            return;
        }

        NoeSseViewer? viewer = await viewers.ResolveAsync(context, ct).ConfigureAwait(false);
        if (viewer is null)
        {
            context.Response.StatusCode = StatusCodes.Status401Unauthorized;
            return;
        }

        (bool ok, UiHeartbeatCommand? command) = await TryReadAsync(context, NoeWebJsonContext.Default.UiHeartbeatCommand).ConfigureAwait(false);
        if (!ok)
            return;

        string? cid = command?.Cid ?? context.Request.Query["cid"];
        if (!NoeConnectionIds.IsValid(cid))
        {
            context.Response.StatusCode = StatusCodes.Status400BadRequest;
            return;
        }

        if (registry.GetActive(cid) is { } connection && connection.Viewer.UserId == viewer.UserId)
        {
            connection.Touch(timeProvider.GetUtcNow(), command?.Focused, command?.IdleMs);
            connections.AdvanceCursor(cid, connection.Cursor); // refreshes the manager's last-seen for presence
        }

        context.Response.StatusCode = StatusCodes.Status204NoContent;
    }

    private static async Task<(bool Ok, T? Value)> TryReadAsync<T>(HttpContext context, JsonTypeInfo<T> typeInfo)
        where T : class
    {
        HttpRequest request = context.Request;
        if (request.ContentLength is > MaxBodyBytes)
        {
            context.Response.StatusCode = StatusCodes.Status413PayloadTooLarge;
            return (false, null);
        }

        if (request.ContentLength == 0)
            return (true, null);

        if (request.ContentType is { } contentType && !contentType.Contains("json", StringComparison.OrdinalIgnoreCase))
        {
            context.Response.StatusCode = StatusCodes.Status415UnsupportedMediaType;
            return (false, null);
        }

        byte[] buffer = ArrayPool<byte>.Shared.Rent(MaxBodyBytes + 1);
        try
        {
            int total = 0;
            while (total <= MaxBodyBytes)
            {
                int read = await request.Body.ReadAsync(buffer.AsMemory(total, MaxBodyBytes + 1 - total), context.RequestAborted).ConfigureAwait(false);
                if (read == 0)
                    break;
                total += read;
            }

            if (total > MaxBodyBytes)
            {
                context.Response.StatusCode = StatusCodes.Status413PayloadTooLarge;
                return (false, null);
            }

            if (total == 0)
                return (true, null);

            return (true, JsonSerializer.Deserialize(buffer.AsSpan(0, total), typeInfo));
        }
        catch (JsonException)
        {
            context.Response.StatusCode = StatusCodes.Status400BadRequest;
            return (false, null);
        }
        finally
        {
            ArrayPool<byte>.Shared.Return(buffer);
        }
    }
}
