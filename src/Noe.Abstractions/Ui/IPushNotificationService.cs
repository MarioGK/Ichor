using Noe.Contracts.Ui;
using Noe.Primitives;

namespace Noe.Abstractions.Ui;

public interface IPushNotificationService
{
    ValueTask SubscribeAsync(PushSubscriptionRecord subscription, CancellationToken ct = default);
    ValueTask<bool> UnsubscribeAsync(UserId userId, string endpoint, CancellationToken ct = default);
    ValueTask SendAsync(UserId userId, PushNotificationMessage message, CancellationToken ct = default);
    ValueTask ScheduleEscalationAsync(UserId userId, PushNotificationMessage message, string idempotencyKey, TimeSpan delay, CancellationToken ct = default);
    ValueTask<bool> CancelEscalationAsync(string idempotencyKey, CancellationToken ct = default);
}
