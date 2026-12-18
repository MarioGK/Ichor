using Noe.Contracts.Events;
using Noe.Primitives;

namespace Noe.Abstractions.Events;

public interface IWebhookIngress
{
    ValueTask<NoeResult<WebhookReceipt>> IngestAsync(string provider, IReadOnlyDictionary<string, string> headers, Stream body, CancellationToken ct = default);
    ValueTask<int> ReconcileFailedDeliveriesAsync(string provider, CancellationToken ct = default);
    ValueTask<WebhookReceipt?> GetReceiptAsync(string provider, string deliveryId, CancellationToken ct = default);
}
