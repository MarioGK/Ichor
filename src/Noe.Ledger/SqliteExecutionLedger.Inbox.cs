using Noe.Abstractions.Queues;
using Noe.Primitives;

namespace Noe.Ledger;

public sealed record InboxReceipt(string Source, string DeliveryId, Sha256Digest PayloadDigest,
    string Status, DateTimeOffset ReceivedAt, DateTimeOffset ExpiresAt);

public sealed class InboxReceiptConflictException(string source, string deliveryId)
    : InvalidOperationException($"Delivery '{deliveryId}' from '{source}' already has a different payload digest.");

public sealed partial class SqliteExecutionLedger
{
    private const string RecordInboxReceiptSql = """
        INSERT INTO inbox_receipts (source, delivery_id, payload_digest, status, received_at_ms, expires_at_ms,
            webhook_id, event_name, content_length, signature_verified, authority_term)
        VALUES ($source, $delivery, $digest, $status, $now, $expires, '', '', 0, 0, 0)
        ON CONFLICT(source, delivery_id) DO NOTHING
        """;

    private const string GetInboxReceiptSql = """
        SELECT payload_digest, coalesce(status, ''), received_at_ms, expires_at_ms FROM inbox_receipts
        WHERE source = $source AND delivery_id = $delivery
        """;

    /// <returns>True for a new receipt, false for an identical redelivery.</returns>
    public ValueTask<bool> RecordInboxReceiptAsync(string source, string deliveryId, Sha256Digest payloadDigest,
        string status, DateTimeOffset expiresAt, CancellationToken ct = default) =>
        ExecuteAsync(unit => RecordInboxReceipt(unit, source, deliveryId, payloadDigest, status, expiresAt), ct);

    /// <summary>Enqueue the ingress item on this same write unit only when the receipt is new.</summary>
    public bool RecordInboxReceipt(IWriteUnit unit, string source, string deliveryId, Sha256Digest payloadDigest,
        string status, DateTimeOffset expiresAt)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(source);
        ArgumentException.ThrowIfNullOrWhiteSpace(deliveryId);
        ArgumentException.ThrowIfNullOrEmpty(payloadDigest.Value);
        ArgumentException.ThrowIfNullOrWhiteSpace(status);
        if (SqliteLedgerCommandCache.ExecuteNonQuery(unit, LedgerCommandSlot.RecordInboxReceipt, RecordInboxReceiptSql,
            ("$source", source), ("$delivery", deliveryId), ("$digest", payloadDigest.Value), ("$status", status),
            ("$now", NowMs), ("$expires", expiresAt.ToUnixTimeMilliseconds())) == 1)
            return true;
        if (GetInboxReceipt(unit, source, deliveryId)?.PayloadDigest != payloadDigest)
            throw new InboxReceiptConflictException(source, deliveryId);
        return false;
    }

    public ValueTask<InboxReceipt?> GetInboxReceiptAsync(string source, string deliveryId, CancellationToken ct = default) =>
        ExecuteAsync(unit => GetInboxReceipt(unit, source, deliveryId), ct);

    private static InboxReceipt? GetInboxReceipt(IWriteUnit unit, string source, string deliveryId) =>
        SqliteLedgerCommandCache.Execute(
            unit,
            LedgerCommandSlot.GetInboxReceipt,
            GetInboxReceiptSql,
            (Source: source, DeliveryId: deliveryId),
            static (command, state) =>
            {
                using var reader = command.ExecuteReader();
                return reader.Read() ? new InboxReceipt(state.Source, state.DeliveryId, new Sha256Digest(reader.GetString(0)), reader.GetString(1),
                    DateTimeOffset.FromUnixTimeMilliseconds(reader.GetInt64(2)), reader.IsDBNull(3)
                        ? DateTimeOffset.MaxValue : DateTimeOffset.FromUnixTimeMilliseconds(reader.GetInt64(3))) : (InboxReceipt?)null;
            },
            ("$source", source), ("$delivery", deliveryId));
}
