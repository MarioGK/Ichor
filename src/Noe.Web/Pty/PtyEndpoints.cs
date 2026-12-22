using System.Buffers;
using System.Net.WebSockets;
using System.Text.Json;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Primitives;
using Noe.Web.Endpoints;

namespace Noe.Web.Pty;

/// <summary>
/// Minimal API endpoints for single-use PTY ticket issuance (<c>POST /cmd/pty/tickets</c>) and
/// authenticated WebSocket PTY streaming (<c>GET /ws/pty/{sandboxId}/{ptyId}?ticket=...</c>) matching
/// <c>src/Noe.Web/wwwroot/js/wc/noe-terminal.js</c>.
/// </summary>
public static class PtyEndpoints
{
    public const string IssueTicketRoute = "/cmd/pty/tickets";
    public const string WebSocketRoute = "/ws/pty/{sandboxId}/{ptyId}";
    public const int MaxFragmentsPerMessage = 64;

    private const int DefaultReadChunkBytes = 4096;

    public static IEndpointRouteBuilder MapNoePtyEndpoints(this IEndpointRouteBuilder endpoints)
    {
        ArgumentNullException.ThrowIfNull(endpoints);

        endpoints.MapPost("/api/pty/ticket", IssueTicketAsync)
            .AddEndpointFilter(NoeAppEndpoints.GuardBrowserMutationAsync)
            .WithDisplayName("Noe PTY ticket API");

        endpoints.MapPost(IssueTicketRoute, IssueTicketAsync)
            .AddEndpointFilter(NoeAppEndpoints.GuardBrowserMutationAsync)
            .WithDisplayName("Noe PTY ticket issuer");

        endpoints.MapMethods(WebSocketRoute, [HttpMethods.Get, HttpMethods.Connect], ConnectWebSocketAsync)
            .WithDisplayName("Noe PTY WebSocket stream")
            .DisableRequestTimeout();

        return endpoints;
    }

    private static async Task<IResult> IssueTicketAsync(
        HttpContext context,
        IPtyAccessAuthorizer authorizer,
        PtyTicketService ticketService,
        CancellationToken ct)
    {
        context.Response.Headers.CacheControl = "no-store";

        PtyTicketIssueRequest? request;
        try
        {
            request = await JsonSerializer.DeserializeAsync(
                context.Request.Body,
                PtyJsonContext.Default.PtyTicketIssueRequest,
                ct).ConfigureAwait(false);
        }
        catch (JsonException)
        {
            return ErrorResult(StatusCodes.Status400BadRequest, "Invalid JSON request body.");
        }

        if (request is null
            || !PtyIdentifierValidator.IsValidSandboxId(request.SandboxId)
            || !PtyIdentifierValidator.IsValidPtyId(request.PtyId))
        {
            return ErrorResult(StatusCodes.Status400BadRequest, "Valid sandboxId and ptyId are required.");
        }

        PtyAccessDecision decision = await authorizer.AuthorizeAsync(
            new PtyAccessRequest(context, request.SandboxId!, request.PtyId!, request.ReadOnly),
            ct).ConfigureAwait(false);

        if (!decision.Allowed)
        {
            int statusCode = decision.FailureStatusCode is >= 400 and <= 599
                ? decision.FailureStatusCode
                : StatusCodes.Status401Unauthorized;
            return ErrorResult(statusCode, decision.Reason ?? "PTY access denied.");
        }

        PtyTicketIssueResult issued = await ticketService.IssueAsync(
            decision.UserId,
            decision.WorkspaceId,
            request.SandboxId!,
            request.PtyId!,
            decision.ReadOnly,
            ct).ConfigureAwait(false);

        if (!issued.Succeeded || issued.Ticket is null)
        {
            int statusCode = issued.Status == PtyTicketIssueStatus.TooManyActiveTickets
                ? StatusCodes.Status429TooManyRequests
                : StatusCodes.Status400BadRequest;
            return ErrorResult(statusCode, issued.Error ?? "Failed to issue PTY ticket.");
        }

        var response = new PtyTicketIssueResponse(
            Ticket: issued.Ticket.Ticket,
            ExpiresAtUtc: issued.Ticket.ExpiresAtUtc,
            ReadOnly: issued.Ticket.ReadOnly,
            WsPath: issued.Ticket.WsPath);

        return Results.Json(
            response,
            PtyJsonContext.Default.PtyTicketIssueResponse,
            statusCode: StatusCodes.Status200OK);
    }

    private static async Task ConnectWebSocketAsync(
        HttpContext context,
        string sandboxId,
        string ptyId,
        PtyTicketOptions options,
        PtyTicketService ticketService,
        IPtySessionBridge sessionBridge,
        ILoggerFactory? loggerFactory = null)
    {
        CancellationToken ct = context.RequestAborted;

        if (!context.WebSockets.IsWebSocketRequest)
        {
            await WritePreUpgradeErrorAsync(
                context,
                StatusCodes.Status400BadRequest,
                "WebSocket upgrade is required.",
                ct).ConfigureAwait(false);
            return;
        }

        if (!PtyOriginValidator.IsAllowed(context, options))
        {
            await WritePreUpgradeErrorAsync(
                context,
                StatusCodes.Status403Forbidden,
                "Missing or cross-origin Origin header.",
                ct).ConfigureAwait(false);
            return;
        }

        if (!PtyIdentifierValidator.IsValidSandboxId(sandboxId)
            || !PtyIdentifierValidator.IsValidPtyId(ptyId))
        {
            await WritePreUpgradeErrorAsync(
                context,
                StatusCodes.Status400BadRequest,
                "Invalid sandboxId or ptyId.",
                ct).ConfigureAwait(false);
            return;
        }

        StringValues ticketValues = context.Request.Query["ticket"];
        string? rawTicket = ticketValues.Count == 1 ? ticketValues[0] : null;

        PtyTicketRedeemResult redeem = await ticketService
            .TryRedeemAsync(rawTicket, sandboxId, ptyId, ct)
            .ConfigureAwait(false);

        if (!redeem.Succeeded || redeem.Record is null)
        {
            await WritePreUpgradeErrorAsync(
                context,
                StatusCodes.Status401Unauthorized,
                "Invalid or expired PTY ticket.",
                ct).ConfigureAwait(false);
            return;
        }

        using WebSocket webSocket = await context.WebSockets.AcceptWebSocketAsync().ConfigureAwait(false);

        PtyTicketRecord record = redeem.Record;
        int initialCols = 80;
        int initialRows = 24;
        if (int.TryParse(context.Request.Query["cols"], out int requestedCols)
            && int.TryParse(context.Request.Query["rows"], out int requestedRows)
            && PtyTerminalLimits.IsValid(requestedCols, requestedRows))
        {
            initialCols = requestedCols;
            initialRows = requestedRows;
        }

        IPtySession session;
        try
        {
            session = await sessionBridge.AttachAsync(
                new PtyAttachRequest(
                    record.UserId,
                    record.WorkspaceId,
                    record.SandboxId,
                    record.PtyId,
                    record.ReadOnly,
                    initialCols,
                    initialRows),
                ct).ConfigureAwait(false);
        }
        catch (UnauthorizedAccessException)
        {
            await SafeCloseOutputAsync(
                webSocket,
                PtyWebSocketCloseCodes.Forbidden,
                "PTY session access denied.",
                ct).ConfigureAwait(false);
            return;
        }
        catch (PtySessionUnavailableException)
        {
            await SafeCloseOutputAsync(
                webSocket,
                PtyWebSocketCloseCodes.EndpointUnavailable,
                "PTY session bridge is unavailable.",
                ct).ConfigureAwait(false);
            return;
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            return;
        }
        catch (Exception ex)
        {
            loggerFactory?.CreateLogger("Noe.Web.Pty.PtyEndpoints")
                .LogWarning(ex, "Failed to attach PTY session for {SandboxId}/{PtyId}.", record.SandboxId, record.PtyId);
            await SafeCloseOutputAsync(
                webSocket,
                WebSocketCloseStatus.InternalServerError,
                "Failed to attach PTY session.",
                CancellationToken.None).ConfigureAwait(false);
            return;
        }

        await using (session.ConfigureAwait(false))
        {
            await PumpSessionAsync(webSocket, session, record.ReadOnly, options.MaxInboundMessageBytes, ct)
                .ConfigureAwait(false);
        }
    }

    private static async Task PumpSessionAsync(
        WebSocket webSocket,
        IPtySession session,
        bool readOnly,
        int maxInboundMessageBytes,
        CancellationToken requestAborted)
    {
        using var sessionCts = CancellationTokenSource.CreateLinkedTokenSource(requestAborted);
        using var sendGate = new SemaphoreSlim(1, 1);

        Task outputTask = PumpOutputAsync(webSocket, session, sendGate, sessionCts);
        Task inputTask = PumpInputAsync(webSocket, session, readOnly, maxInboundMessageBytes, sendGate, sessionCts);

        var finished = await Task.WhenAny(outputTask, inputTask).ConfigureAwait(false);
        // Cancelling a pending ReceiveAsync aborts the socket, which can discard the last
        // terminal bytes and close frame. Let the client acknowledge a normal PTY exit.
        if (finished == outputTask && webSocket.State == WebSocketState.CloseSent)
            sessionCts.CancelAfter(TimeSpan.FromSeconds(2));
        else
            await sessionCts.CancelAsync().ConfigureAwait(false);

        try
        {
            await Task.WhenAll(outputTask, inputTask).ConfigureAwait(false);
        }
        catch (OperationCanceledException)
        {
            // Expected on session teardown.
        }
        catch (WebSocketException)
        {
            // Expected on abrupt client disconnect.
        }
    }

    private static async Task PumpOutputAsync(
        WebSocket webSocket,
        IPtySession session,
        SemaphoreSlim sendGate,
        CancellationTokenSource sessionCts)
    {
        CancellationToken ct = sessionCts.Token;
        try
        {
            await foreach (ReadOnlyMemory<byte> chunk in session.Output.WithCancellation(ct).ConfigureAwait(false))
            {
                if (chunk.IsEmpty)
                {
                    continue;
                }

                await sendGate.WaitAsync(ct).ConfigureAwait(false);
                try
                {
                    if (webSocket.State != WebSocketState.Open)
                    {
                        return;
                    }

                    await webSocket.SendAsync(
                        chunk,
                        WebSocketMessageType.Binary,
                        endOfMessage: true,
                        ct).ConfigureAwait(false);
                }
                finally
                {
                    sendGate.Release();
                }
            }

            // PTY output stream ended cleanly: send normal closure (1000) so noe-terminal.js shows "exited".
            await SafeCloseWithGateAsync(
                webSocket,
                sendGate,
                WebSocketCloseStatus.NormalClosure,
                "PTY exited",
                CancellationToken.None).ConfigureAwait(false);
        }
        catch (PtySessionUnavailableException)
        {
            // The terminal is still open on its server. The page connects again.
            await SafeCloseWithGateAsync(webSocket, sendGate, PtyWebSocketCloseCodes.EndpointUnavailable,
                "The server is not connected.", CancellationToken.None).ConfigureAwait(false);
        }
        catch (OperationCanceledException)
        {
            // Expected on shutdown.
        }
        catch (WebSocketException)
        {
            // Client disconnected.
        }
    }

    private static async Task PumpInputAsync(
        WebSocket webSocket,
        IPtySession session,
        bool readOnly,
        int maxInboundMessageBytes,
        SemaphoreSlim sendGate,
        CancellationTokenSource sessionCts)
    {
        CancellationToken ct = sessionCts.Token;
        int chunkSize = Math.Min(DefaultReadChunkBytes, maxInboundMessageBytes);
        byte[] buffer = ArrayPool<byte>.Shared.Rent(chunkSize);
        MemoryStream? accumulator = null;
        int fragmentCount = 0;

        try
        {
            while (!ct.IsCancellationRequested && webSocket.State is WebSocketState.Open or WebSocketState.CloseSent)
            {
                ValueWebSocketReceiveResult result = await webSocket
                    .ReceiveAsync(buffer.AsMemory(0, chunkSize), ct)
                    .ConfigureAwait(false);

                if (result.MessageType == WebSocketMessageType.Close)
                {
                    await SafeCloseWithGateAsync(
                        webSocket,
                        sendGate,
                        WebSocketCloseStatus.NormalClosure,
                        "Closed",
                        CancellationToken.None).ConfigureAwait(false);
                    return;
                }

                if (webSocket.State != WebSocketState.Open)
                    continue; // Drain until the peer acknowledges close. Never forward more input after exit.

                if (result.EndOfMessage && accumulator is null)
                {
                    if (result.Count > maxInboundMessageBytes)
                    {
                        await RejectOversizedMessageAsync(webSocket, sendGate).ConfigureAwait(false);
                        return;
                    }

                    await DispatchInboundMessageAsync(
                        session,
                        result.MessageType,
                        buffer.AsMemory(0, result.Count),
                        readOnly,
                        ct).ConfigureAwait(false);
                    continue;
                }

                fragmentCount++;
                if (fragmentCount > MaxFragmentsPerMessage)
                {
                    await RejectOversizedMessageAsync(webSocket, sendGate).ConfigureAwait(false);
                    return;
                }

                accumulator ??= new MemoryStream(Math.Min(maxInboundMessageBytes, Math.Max(chunkSize * 2, result.Count)));
                if (accumulator.Length + result.Count > maxInboundMessageBytes)
                {
                    await RejectOversizedMessageAsync(webSocket, sendGate).ConfigureAwait(false);
                    return;
                }

                if (result.Count > 0)
                {
                    accumulator.Write(buffer, 0, result.Count);
                }

                if (result.EndOfMessage)
                {
                    ReadOnlyMemory<byte> completeMessage = accumulator.TryGetBuffer(out ArraySegment<byte> segment)
                        ? segment.AsMemory()
                        : accumulator.ToArray();

                    await DispatchInboundMessageAsync(
                        session,
                        result.MessageType,
                        completeMessage,
                        readOnly,
                        ct).ConfigureAwait(false);

                    accumulator.Dispose();
                    accumulator = null;
                    fragmentCount = 0;
                }
            }
        }
        catch (OperationCanceledException)
        {
            // Expected on shutdown.
        }
        catch (WebSocketException)
        {
            // Client disconnected.
        }
        finally
        {
            accumulator?.Dispose();
            ArrayPool<byte>.Shared.Return(buffer);
        }
    }

    private static async ValueTask DispatchInboundMessageAsync(
        IPtySession session,
        WebSocketMessageType messageType,
        ReadOnlyMemory<byte> payload,
        bool readOnly,
        CancellationToken ct)
    {
        if (payload.IsEmpty)
        {
            return;
        }

        if (messageType == WebSocketMessageType.Text && TryParseControlFrame(payload.Span, out PtyControlFrame? control))
        {
            if (string.Equals(control!.Type, "resize", StringComparison.Ordinal))
            {
                if (!readOnly && control.Cols is int cols && control.Rows is int rows && PtyTerminalLimits.IsValid(cols, rows))
                {
                    await session.ResizeAsync(cols, rows, ct).ConfigureAwait(false);
                }

                return;
            }

            if (string.Equals(control.Type, "ping", StringComparison.Ordinal))
            {
                return;
            }
        }

        if (readOnly)
        {
            return;
        }

        await session.WriteInputAsync(payload, ct).ConfigureAwait(false);
    }

    private static bool TryParseControlFrame(ReadOnlySpan<byte> utf8Payload, out PtyControlFrame? frame)
    {
        frame = null;
        if (utf8Payload.Length < 2 || utf8Payload[0] != (byte)'{' || utf8Payload[^1] != (byte)'}')
        {
            return false;
        }

        try
        {
            PtyControlFrame? parsed = JsonSerializer.Deserialize(utf8Payload, PtyJsonContext.Default.PtyControlFrame);
            if (parsed is null || parsed.Type is not ("resize" or "ping"))
            {
                return false;
            }

            frame = parsed;
            return true;
        }
        catch (JsonException)
        {
            return false;
        }
    }

    private static Task RejectOversizedMessageAsync(WebSocket webSocket, SemaphoreSlim sendGate) =>
        SafeCloseWithGateAsync(
            webSocket,
            sendGate,
            PtyWebSocketCloseCodes.MessageTooBig,
            "Inbound message exceeds maximum allowed size.",
            CancellationToken.None);

    private static async Task SafeCloseWithGateAsync(
        WebSocket webSocket,
        SemaphoreSlim sendGate,
        WebSocketCloseStatus status,
        string reason,
        CancellationToken ct)
    {
        bool acquired = false;
        try
        {
            await sendGate.WaitAsync(ct).ConfigureAwait(false);
            acquired = true;
            await SafeCloseOutputAsync(webSocket, status, reason, ct).ConfigureAwait(false);
        }
        catch (ObjectDisposedException)
        {
            // Gate already disposed.
        }
        catch (OperationCanceledException)
        {
            // Cancelled.
        }
        finally
        {
            if (acquired)
            {
                try
                {
                    sendGate.Release();
                }
                catch (ObjectDisposedException)
                {
                    // Gate already disposed.
                }
            }
        }
    }

    private static async Task SafeCloseOutputAsync(
        WebSocket webSocket,
        WebSocketCloseStatus status,
        string reason,
        CancellationToken ct)
    {
        if (webSocket.State is not (WebSocketState.Open or WebSocketState.CloseReceived))
        {
            return;
        }

        try
        {
            await webSocket.CloseOutputAsync(status, reason, ct).ConfigureAwait(false);
        }
        catch (WebSocketException)
        {
            // Socket already closed/aborted.
        }
        catch (ObjectDisposedException)
        {
            // Socket already disposed.
        }
        catch (OperationCanceledException)
        {
            // Request aborted.
        }
    }

    private static IResult ErrorResult(int statusCode, string message) =>
        Results.Json(
            new PtyErrorResponse(message),
            PtyJsonContext.Default.PtyErrorResponse,
            statusCode: statusCode);

    private static async Task WritePreUpgradeErrorAsync(
        HttpContext context,
        int statusCode,
        string message,
        CancellationToken ct)
    {
        context.Response.StatusCode = statusCode;
        context.Response.Headers.CacheControl = "no-store";
        context.Response.ContentType = "application/json; charset=utf-8";
        await JsonSerializer.SerializeAsync(
            context.Response.Body,
            new PtyErrorResponse(message),
            PtyJsonContext.Default.PtyErrorResponse,
            ct).ConfigureAwait(false);
    }
}
