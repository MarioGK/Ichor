using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Noe.Primitives;

namespace Noe.Web.Pty;

/// <summary>
/// Issues and atomically redeems short-lived, single-use PTY WebSocket attach tickets.
/// Plaintext tickets are returned once to the caller and are NEVER stored or logged.
/// </summary>
public sealed partial class PtyTicketService
{
    private readonly IPtyTicketStore _store;
    private readonly PtyTicketOptions _options;
    private readonly TimeProvider _timeProvider;
    private readonly ILogger _logger;

    public PtyTicketService(
        IPtyTicketStore store,
        PtyTicketOptions options,
        TimeProvider? timeProvider = null,
        ILogger<PtyTicketService>? logger = null)
    {
        ArgumentNullException.ThrowIfNull(store);
        ArgumentNullException.ThrowIfNull(options);
        options.Validate();

        _store = store;
        _options = options;
        _timeProvider = timeProvider ?? TimeProvider.System;
        _logger = logger ?? NullLogger<PtyTicketService>.Instance;
    }

    public async ValueTask<PtyTicketIssueResult> IssueAsync(
        UserId userId,
        WorkspaceId workspaceId,
        string sandboxId,
        string ptyId,
        bool readOnly,
        CancellationToken ct = default)
    {
        if (!PtyIdentifierValidator.IsValidSandboxId(sandboxId)
            || !PtyIdentifierValidator.IsValidPtyId(ptyId))
        {
            return new PtyTicketIssueResult(
                PtyTicketIssueStatus.InvalidTarget,
                Error: "Invalid sandboxId or ptyId.");
        }

        DateTimeOffset nowUtc = _timeProvider.GetUtcNow();
        DateTimeOffset expiresAtUtc = nowUtc + _options.TicketTtl;
        (string ticket, Sha256Digest ticketHash) = PtyTicketCrypto.GenerateTicketAndHash();

        var record = new PtyTicketRecord(
            TicketHash: ticketHash,
            UserId: userId,
            WorkspaceId: workspaceId,
            SandboxId: sandboxId,
            PtyId: ptyId,
            ReadOnly: readOnly,
            IssuedAtUtc: nowUtc,
            ExpiresAtUtc: expiresAtUtc);

        bool stored = await _store.TryStoreAsync(record, _options.MaxActiveTicketsPerUser, nowUtc, ct)
            .ConfigureAwait(false);
        if (!stored)
        {
            Log.TicketCapReached(_logger, sandboxId, ptyId, _options.MaxActiveTicketsPerUser);
            return new PtyTicketIssueResult(
                PtyTicketIssueStatus.TooManyActiveTickets,
                Error: "Maximum active PTY tickets per user exceeded.");
        }

        string wsPath = $"/ws/pty/{Uri.EscapeDataString(sandboxId)}/{Uri.EscapeDataString(ptyId)}";
        Log.TicketIssued(_logger, sandboxId, ptyId, readOnly, expiresAtUtc);

        return new PtyTicketIssueResult(
            PtyTicketIssueStatus.Issued,
            new IssuedPtyTicket(ticket, ticketHash, nowUtc, expiresAtUtc, readOnly, wsPath));
    }

    public async ValueTask<PtyTicketRedeemResult> TryRedeemAsync(
        string? ticket,
        string? sandboxId,
        string? ptyId,
        CancellationToken ct = default)
    {
        if (!PtyIdentifierValidator.IsValidSandboxId(sandboxId)
            || !PtyIdentifierValidator.IsValidPtyId(ptyId))
        {
            return PtyTicketRedeemResult.Failed(PtyTicketRedeemStatus.Malformed);
        }

        if (!PtyTicketCrypto.TryComputeHash(ticket, _options.MaxTicketLength, out Sha256Digest ticketHash))
        {
            Log.TicketRedeemFailed(_logger, PtyTicketRedeemStatus.Malformed, sandboxId!, ptyId!);
            return PtyTicketRedeemResult.Failed(PtyTicketRedeemStatus.Malformed);
        }

        DateTimeOffset nowUtc = _timeProvider.GetUtcNow();
        PtyTicketRedeemResult result = await _store.TryRedeemAsync(ticketHash, sandboxId!, ptyId!, nowUtc, ct)
            .ConfigureAwait(false);

        if (result.Succeeded && result.Record is not null)
        {
            Log.TicketRedeemed(_logger, sandboxId!, ptyId!, result.Record.ReadOnly);
        }
        else
        {
            Log.TicketRedeemFailed(_logger, result.Status, sandboxId!, ptyId!);
        }

        return result;
    }

    private static partial class Log
    {
        [LoggerMessage(EventId = 1, Level = LogLevel.Debug, Message = "Issued PTY ticket for {SandboxId}/{PtyId} (readOnly={ReadOnly}, expiresAt={ExpiresAtUtc:O}).")]
        public static partial void TicketIssued(ILogger logger, string sandboxId, string ptyId, bool readOnly, DateTimeOffset expiresAtUtc);

        [LoggerMessage(EventId = 2, Level = LogLevel.Warning, Message = "PTY ticket cap ({MaxActive}) reached for target {SandboxId}/{PtyId}.")]
        public static partial void TicketCapReached(ILogger logger, string sandboxId, string ptyId, int maxActive);

        [LoggerMessage(EventId = 3, Level = LogLevel.Debug, Message = "Redeemed PTY ticket for {SandboxId}/{PtyId} (readOnly={ReadOnly}).")]
        public static partial void TicketRedeemed(ILogger logger, string sandboxId, string ptyId, bool readOnly);

        [LoggerMessage(EventId = 4, Level = LogLevel.Information, Message = "Rejected PTY ticket redemption ({Status}) for {SandboxId}/{PtyId}.")]
        public static partial void TicketRedeemFailed(ILogger logger, PtyTicketRedeemStatus status, string sandboxId, string ptyId);
    }
}
