using System.Globalization;
using System.Net;
using System.Text;
using System.Text.Json;
using Noe.Contracts.Events;

namespace Noe.GitHub.Ingress;

public sealed partial class GitHubAppClient
{
    private const int MaxRememberedDeliveries = 10_000;

    /// <summary>GitHub keeps deliveries redeliverable for three days.</summary>
    public static readonly TimeSpan RedeliveryWindow = TimeSpan.FromDays(3);

    public async Task<GitHubHookDeliveryPage> ListHookDeliveriesAsync(string? cursor, int perPage, CancellationToken ct = default)
    {
        if (perPage is < 1 or > 100)
            throw new ArgumentOutOfRangeException(nameof(perPage), perPage, "perPage must be between 1 and 100.");
        var path = $"app/hook/deliveries?per_page={perPage.ToString(CultureInfo.InvariantCulture)}";
        if (!string.IsNullOrEmpty(cursor))
            path += "&cursor=" + Uri.EscapeDataString(cursor);
        using var response = await SendAsync(HttpMethod.Get, path, Auth.App, null, ct).ConfigureAwait(false);
        EnsureSuccess(response, "List hook deliveries");
        var deliveries = new List<GitHubHookDelivery>();
        foreach (var item in response.Json().RootElement.EnumerateArray())
        {
            var guid = Str(item, "guid");
            var id = Int64(item, "id");
            if (guid is null || id is null)
                continue;
            var deliveredAt = item.TryGetProperty("delivered_at", out var at) && at.TryGetDateTimeOffset(out var when) ? when : DateTimeOffset.MinValue;
            var delivery = new GitHubHookDelivery(id.Value, guid, deliveredAt, Bool(item, "redelivery") == true,
                (int)(Int64(item, "status_code") ?? 0), Str(item, "status") ?? string.Empty, Str(item, "event") ?? string.Empty,
                Str(item, "action"), Int64(item, "installation_id"), Int64(item, "repository_id"));
            deliveries.Add(delivery);
            Remember(delivery);
        }

        return new GitHubHookDeliveryPage(deliveries, CursorFrom(response.NextRelative));
    }

    public async Task<bool> RedeliverHookDeliveryAsync(long hookDeliveryId, CancellationToken ct = default)
    {
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(hookDeliveryId);
        using var response = await SendAsync(HttpMethod.Post,
            $"app/hook/deliveries/{hookDeliveryId.ToString(CultureInfo.InvariantCulture)}/attempts", Auth.App, null, ct).ConfigureAwait(false);
        return (int)response.Status switch
        {
            202 or 200 or 201 => true,
            404 or 422 => false,
            _ => throw Failure(response, "Redeliver hook delivery"),
        };
    }

    public async Task<GitHubHookDeliveryPayload?> GetHookDeliveryPayloadAsync(long hookDeliveryId, CancellationToken ct = default)
    {
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(hookDeliveryId);
        using var response = await SendAbsoluteAsync(HttpMethod.Get,
            new Uri($"{_base}/app/hook/deliveries/{hookDeliveryId.ToString(CultureInfo.InvariantCulture)}"),
            Auth.App, null, _options.MaxDeliveryResponseBytes, ct).ConfigureAwait(false);
        if (response.Status == HttpStatusCode.NotFound)
            return null;
        EnsureSuccess(response, "Get hook delivery");
        var root = response.Json().RootElement;
        var request = Obj(root, "request");
        var payload = request.ValueKind == JsonValueKind.Object && request.TryGetProperty("payload", out var body) ? body : default;
        var guid = Str(root, "guid");
        if (guid is null || payload.ValueKind != JsonValueKind.Object)
            return null;
        return new GitHubHookDeliveryPayload(hookDeliveryId, guid, Str(root, "event") ?? string.Empty,
            Encoding.UTF8.GetBytes(payload.GetRawText()));
    }

    /// <summary>Deliveries since <paramref name="since"/> whose every attempt failed, one entry per delivery GUID.</summary>
    public async Task<IReadOnlyList<GitHubFailedDelivery>> ListFailedDeliveriesAsync(DateTimeOffset since, CancellationToken ct = default)
    {
        var latest = new Dictionary<string, GitHubHookDelivery>(StringComparer.Ordinal);
        var succeeded = new HashSet<string>(StringComparer.Ordinal);
        string? cursor = null;
        for (int page = 0; page < _options.MaxPages; page++)
        {
            var result = await ListHookDeliveriesAsync(cursor, 100, ct).ConfigureAwait(false);
            bool older = false;
            foreach (var delivery in result.Deliveries)
            {
                if (delivery.DeliveredAt < since)
                {
                    older = true;
                    continue;
                }

                if (delivery.Succeeded)
                    succeeded.Add(delivery.Guid);
                if (!latest.TryGetValue(delivery.Guid, out var known) || delivery.DeliveredAt > known.DeliveredAt)
                    latest[delivery.Guid] = delivery;
            }

            cursor = result.NextCursor;
            if (older || cursor is null)
                break;
        }

        var horizon = _time.GetUtcNow() - RedeliveryWindow;
        return latest.Values
            .Where(d => !succeeded.Contains(d.Guid))
            .OrderBy(static d => d.DeliveredAt)
            .Select(d => new GitHubFailedDelivery(d.Guid, d.Event, d.StatusCode, d.DeliveredAt, d.DeliveredAt >= horizon))
            .ToList();
    }

    /// <summary>Redelivers by numeric attempt ID or by delivery GUID (resolved from listings, newest attempt).</summary>
    public async Task<bool> RequestRedeliveryAsync(string deliveryId, CancellationToken ct = default)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(deliveryId);
        if (long.TryParse(deliveryId, NumberStyles.None, CultureInfo.InvariantCulture, out var numeric))
            return await RedeliverHookDeliveryAsync(numeric, ct).ConfigureAwait(false);
        if (!TryGetRememberedDelivery(deliveryId, out var attempt))
        {
            string? cursor = null;
            bool found = false;
            for (int page = 0; page < _options.MaxPages; page++)
            {
                var result = await ListHookDeliveriesAsync(cursor, 100, ct).ConfigureAwait(false);
                if (TryGetRememberedDelivery(deliveryId, out attempt))
                {
                    found = true;
                    break;
                }

                cursor = result.NextCursor;
                if (cursor is null)
                    break;
            }

            if (!found)
                return false;
        }

        return await RedeliverHookDeliveryAsync(attempt, ct).ConfigureAwait(false);
    }

    private bool TryGetRememberedDelivery(string deliveryId, out long attempt)
    {
        lock (_deliveryAttemptsGate)
            return _deliveryAttempts.TryGetValue(deliveryId, out attempt);
    }

    private void Remember(GitHubHookDelivery delivery)
    {
        lock (_deliveryAttemptsGate)
        {
            if (_deliveryAttempts.TryGetValue(delivery.Guid, out var existing))
            {
                if (delivery.Id > existing)
                    _deliveryAttempts[delivery.Guid] = delivery.Id;
                return;
            }

            _deliveryAttempts[delivery.Guid] = delivery.Id;
            _deliveryAttemptOrder.Enqueue(delivery.Guid);
            while (_deliveryAttempts.Count > MaxRememberedDeliveries)
            {
                var oldest = _deliveryAttemptOrder.Dequeue();
                _deliveryAttempts.Remove(oldest);
            }
        }
    }

    private static string? CursorFrom(string? nextRelative)
    {
        if (nextRelative is null)
            return null;
        var query = nextRelative.IndexOf('?');
        if (query < 0)
            return null;
        foreach (var part in nextRelative[(query + 1)..].Split('&'))
        {
            if (part.StartsWith("cursor=", StringComparison.Ordinal))
                return Uri.UnescapeDataString(part["cursor=".Length..]);
        }

        return null;
    }
}
