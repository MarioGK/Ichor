using System.Net.WebSockets;
using Noe.Primitives;

namespace Noe.Web.Pty;

/// <summary>
/// Stored single-use PTY ticket binding. Contains ONLY the SHA-256 hash of the ticket — never the plaintext secret.
/// </summary>
public sealed record PtyTicketRecord(
    Sha256Digest TicketHash,
    UserId UserId,
    WorkspaceId WorkspaceId,
    string SandboxId,
    string PtyId,
    bool ReadOnly,
    DateTimeOffset IssuedAtUtc,
    DateTimeOffset ExpiresAtUtc)
{
    public override string ToString() =>
        $"PtyTicketRecord {{ TicketHash = {TicketHash}, UserId = {UserId}, WorkspaceId = {WorkspaceId}, SandboxId = {SandboxId}, PtyId = {PtyId}, ReadOnly = {ReadOnly}, IssuedAtUtc = {IssuedAtUtc:O}, ExpiresAtUtc = {ExpiresAtUtc:O} }}";
}

/// <summary>
/// Returned once to the authorized issuer. Never prints the plaintext <see cref="Ticket"/> from <see cref="ToString"/>.
/// </summary>
public sealed record IssuedPtyTicket(
    string Ticket,
    Sha256Digest TicketHash,
    DateTimeOffset IssuedAtUtc,
    DateTimeOffset ExpiresAtUtc,
    bool ReadOnly,
    string WsPath)
{
    public override string ToString() =>
        $"IssuedPtyTicket {{ Ticket = [REDACTED], TicketHash = {TicketHash}, IssuedAtUtc = {IssuedAtUtc:O}, ExpiresAtUtc = {ExpiresAtUtc:O}, ReadOnly = {ReadOnly}, WsPath = {WsPath} }}";
}

public enum PtyTicketIssueStatus
{
    Issued,
    InvalidTarget,
    TooManyActiveTickets,
}

public sealed record PtyTicketIssueResult(
    PtyTicketIssueStatus Status,
    IssuedPtyTicket? Ticket = null,
    string? Error = null)
{
    public bool Succeeded => Status == PtyTicketIssueStatus.Issued && Ticket is not null;

    public override string ToString() =>
        $"PtyTicketIssueResult {{ Status = {Status}, Succeeded = {Succeeded}, Ticket = {(Ticket is null ? "null" : "[REDACTED]")}, Error = {Error} }}";
}

public enum PtyTicketRedeemStatus
{
    Redeemed,
    Malformed,
    NotFound,
    Expired,
    TargetMismatch,
}

public sealed record PtyTicketRedeemResult(
    PtyTicketRedeemStatus Status,
    PtyTicketRecord? Record = null)
{
    public bool Succeeded => Status == PtyTicketRedeemStatus.Redeemed && Record is not null;

    public static PtyTicketRedeemResult Redeemed(PtyTicketRecord record) =>
        new(PtyTicketRedeemStatus.Redeemed, record);

    public static PtyTicketRedeemResult Failed(PtyTicketRedeemStatus status) =>
        new(status, null);
}

/// <summary>
/// WebSocket close codes coordinated with <c>src/Noe.Web/wwwroot/js/wc/noe-terminal.js</c> (<c>AUTH_CLOSE_CODES</c>).
/// </summary>
public static class PtyWebSocketCloseCodes
{
    /// <summary>Policy violation (in <c>AUTH_CLOSE_CODES</c>).</summary>
    public const WebSocketCloseStatus PolicyViolation = WebSocketCloseStatus.PolicyViolation; // 1008

    /// <summary>Invalid, missing, expired, reused, or mismatched PTY ticket (in <c>AUTH_CLOSE_CODES</c>).</summary>
    public const WebSocketCloseStatus Unauthorized = (WebSocketCloseStatus)4401;

    /// <summary>Authenticated ticket rejected by backend PTY authorization (in <c>AUTH_CLOSE_CODES</c>).</summary>
    public const WebSocketCloseStatus Forbidden = (WebSocketCloseStatus)4403;

    /// <summary>Inbound WebSocket frame exceeded <see cref="PtyTicketOptions.MaxInboundMessageBytes"/>.</summary>
    public const WebSocketCloseStatus MessageTooBig = WebSocketCloseStatus.MessageTooBig; // 1009

    /// <summary>PTY session bridge is unavailable.</summary>
    public const WebSocketCloseStatus EndpointUnavailable = WebSocketCloseStatus.EndpointUnavailable; // 1001
}
