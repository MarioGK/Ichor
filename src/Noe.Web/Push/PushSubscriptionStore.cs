using System.Collections.Concurrent;
using System.Net;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text;
using Noe.Contracts.Ui;
using Noe.Primitives;

namespace Noe.Web.Push;

/// <summary>
/// Stored Web Push subscription keyed by <c>(UserId, EndpointHash)</c>.
/// Raw <see cref="P256dh"/> and <see cref="Auth"/> keys are strictly redacted from <see cref="ToString"/>.
/// </summary>
public sealed record StoredPushSubscription
{
    public required UserId UserId { get; init; }
    public required string Endpoint { get; init; }
    public required string EndpointHash { get; init; }
    public required string P256dh { get; init; }
    public required string Auth { get; init; }
    public string? DeviceLabel { get; init; }
    public DateTimeOffset CreatedAt { get; init; }
    public DateTimeOffset UpdatedAt { get; init; }

    public PushSubscriptionRecord ToRecord() =>
        new(UserId, Endpoint, P256dh, Auth, DeviceLabel, CreatedAt);

    public override string ToString()
    {
        string origin = Uri.TryCreate(Endpoint, UriKind.Absolute, out Uri? uri)
            ? uri.GetLeftPart(UriPartial.Authority)
            : "[invalid]";
        return $"StoredPushSubscription {{ UserId = {UserId.Value}, EndpointHash = {EndpointHash}, Origin = {origin}, DeviceLabel = {DeviceLabel}, P256dh = [REDACTED], Auth = [REDACTED] }}";
    }
}

public sealed record PushSubscriptionValidationResult(
    bool IsValid,
    string? NormalizedEndpoint = null,
    string? Error = null)
{
    public static PushSubscriptionValidationResult Ok(string normalizedEndpoint) =>
        new(true, normalizedEndpoint);

    public static PushSubscriptionValidationResult Fail(string error) =>
        new(false, null, error);
}

/// <summary>
/// Validates Web Push subscription endpoints and key fields with SSRF protections.
/// </summary>
public static class PushSubscriptionValidator
{
    public const int MaxEndpointLength = 2048;
    public const int MaxKeyLength = 512;

    private static readonly string[] BlockedHostSuffixes =
    [
        ".localhost",
        ".local",
        ".internal"
    ];

    public static PushSubscriptionValidationResult Validate(PushSubscriptionRecord? subscription)
    {
        if (subscription is null)
        {
            return PushSubscriptionValidationResult.Fail("Subscription cannot be null.");
        }

        if (string.IsNullOrWhiteSpace(subscription.UserId.Value))
        {
            return PushSubscriptionValidationResult.Fail("Subscription UserId is required.");
        }

        PushSubscriptionValidationResult endpointResult = ValidateEndpoint(subscription.Endpoint);
        if (!endpointResult.IsValid)
        {
            return endpointResult;
        }

        if (!IsValidKeyMaterial(subscription.P256dh))
        {
            return PushSubscriptionValidationResult.Fail("Subscription p256dh key is required and must be valid base64url.");
        }

        if (!IsValidKeyMaterial(subscription.Auth))
        {
            return PushSubscriptionValidationResult.Fail("Subscription auth key is required and must be valid base64url.");
        }

        return endpointResult;
    }

    public static PushSubscriptionValidationResult ValidateEndpoint(string? endpoint)
    {
        if (string.IsNullOrWhiteSpace(endpoint))
        {
            return PushSubscriptionValidationResult.Fail("Endpoint URI is required.");
        }

        string trimmed = endpoint.Trim();
        if (trimmed.Length > MaxEndpointLength)
        {
            return PushSubscriptionValidationResult.Fail($"Endpoint URI exceeds maximum length of {MaxEndpointLength} characters.");
        }

        if (trimmed.Any(char.IsControl))
        {
            return PushSubscriptionValidationResult.Fail("Endpoint URI cannot contain control characters.");
        }

        if (!Uri.TryCreate(trimmed, UriKind.Absolute, out Uri? uri))
        {
            return PushSubscriptionValidationResult.Fail("Endpoint must be a valid absolute URI.");
        }

        if (!string.Equals(uri.Scheme, Uri.UriSchemeHttps, StringComparison.OrdinalIgnoreCase))
        {
            return PushSubscriptionValidationResult.Fail("Endpoint URI must use the https:// scheme.");
        }

        if (!string.IsNullOrEmpty(uri.UserInfo))
        {
            return PushSubscriptionValidationResult.Fail("Endpoint URI cannot contain userinfo credentials.");
        }

        string host = uri.Host.Trim().TrimEnd('.').ToLowerInvariant();
        if (string.IsNullOrEmpty(host))
        {
            return PushSubscriptionValidationResult.Fail("Endpoint URI must include a valid host.");
        }

        if (string.Equals(host, "localhost", StringComparison.Ordinal)
            || host.EndsWith(".localhost", StringComparison.Ordinal))
        {
            return PushSubscriptionValidationResult.Fail("Loopback endpoints are not allowed.");
        }

        foreach (string suffix in BlockedHostSuffixes)
        {
            if (host.EndsWith(suffix, StringComparison.Ordinal))
            {
                return PushSubscriptionValidationResult.Fail("Internal or local network endpoints are not allowed.");
            }
        }

        string unbracketedHost = host.Trim('[', ']');
        if (IPAddress.TryParse(unbracketedHost, out IPAddress? ip))
        {
            if (IsBlockedIpAddress(ip))
            {
                return PushSubscriptionValidationResult.Fail("Private, loopback, link-local, or metadata IP endpoints are not allowed.");
            }
        }

        string normalized = uri.AbsoluteUri;
        return PushSubscriptionValidationResult.Ok(normalized);
    }

    public static string ComputeEndpointHash(string endpoint)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(endpoint);
        string trimmed = endpoint.Trim();
        string canonical = Uri.TryCreate(trimmed, UriKind.Absolute, out Uri? uri)
            ? uri.AbsoluteUri
            : trimmed;
        byte[] hash = SHA256.HashData(Encoding.UTF8.GetBytes(canonical));
        return Convert.ToHexStringLower(hash);
    }

    private static bool IsValidKeyMaterial(string? key)
    {
        if (string.IsNullOrWhiteSpace(key))
        {
            return false;
        }

        string trimmed = key.Trim();
        if (trimmed.Length > MaxKeyLength)
        {
            return false;
        }

        foreach (char c in trimmed)
        {
            bool allowed = char.IsAsciiLetterOrDigit(c) || c is '-' or '_' or '=' or '+' or '/';
            if (!allowed)
            {
                return false;
            }
        }

        return true;
    }

    private static bool IsBlockedIpAddress(IPAddress ip)
    {
        if (ip.IsIPv4MappedToIPv6)
        {
            ip = ip.MapToIPv4();
        }

        if (IPAddress.IsLoopback(ip) || ip.Equals(IPAddress.Any) || ip.Equals(IPAddress.IPv6Any) || ip.Equals(IPAddress.IPv6None))
        {
            return true;
        }

        if (ip.AddressFamily == AddressFamily.InterNetwork)
        {
            byte[] b = ip.GetAddressBytes();
            if (b[0] == 0) return true;                                  // 0.0.0.0/8
            if (b[0] == 10) return true;                                 // 10.0.0.0/8 (RFC 1918)
            if (b[0] == 100 && b[1] >= 64 && b[1] <= 127) return true;   // 100.64.0.0/10 (CGNAT)
            if (b[0] == 127) return true;                                // 127.0.0.0/8 (loopback)
            if (b[0] == 169 && b[1] == 254) return true;                 // 169.254.0.0/16 (link-local / metadata)
            if (b[0] == 172 && b[1] >= 16 && b[1] <= 31) return true;    // 172.16.0.0/12 (RFC 1918)
            if (b[0] == 192 && b[1] == 168) return true;                 // 192.168.0.0/16 (RFC 1918)
            if (b[0] >= 224) return true;                                // multicast / reserved
            return false;
        }

        if (ip.AddressFamily == AddressFamily.InterNetworkV6)
        {
            if (ip.IsIPv6LinkLocal || ip.IsIPv6Multicast || ip.IsIPv6SiteLocal || ip.IsIPv6UniqueLocal)
            {
                return true;
            }

            byte[] b = ip.GetAddressBytes();
            // fc00::/7 (ULA) fallback check and ff00::/8 multicast
            if ((b[0] & 0xFE) == 0xFC || b[0] == 0xFF)
            {
                return true;
            }

            // fe80::/10 link-local
            if (b[0] == 0xFE && (b[1] & 0xC0) == 0x80)
            {
                return true;
            }
        }

        return false;
    }
}

/// <summary>
/// Persistence seam for Web Push subscriptions keyed by <c>(UserId, EndpointHash)</c>.
/// Production hosts plug in a SQLite-backed implementation over <c>PushSubscriptionEntity</c>.
/// </summary>
public interface IPushSubscriptionStore
{
    ValueTask UpsertAsync(StoredPushSubscription subscription, CancellationToken ct = default);
    ValueTask<bool> RemoveAsync(UserId userId, string endpointHash, CancellationToken ct = default);
    ValueTask<int> RemoveByEndpointHashAsync(string endpointHash, CancellationToken ct = default);
    ValueTask<IReadOnlyList<StoredPushSubscription>> ListByUserAsync(UserId userId, CancellationToken ct = default);
    ValueTask<IReadOnlyList<StoredPushSubscription>> ListByUsersAsync(IReadOnlyCollection<UserId> userIds, CancellationToken ct = default);
}

/// <summary>
/// Thread-safe in-memory <see cref="IPushSubscriptionStore"/> keyed by <c>(UserId, EndpointHash)</c>.
/// </summary>
public sealed class InMemoryPushSubscriptionStore : IPushSubscriptionStore
{
    private readonly ConcurrentDictionary<SubscriptionKey, StoredPushSubscription> _entries = new();

    public int Count => _entries.Count;

    public ValueTask UpsertAsync(StoredPushSubscription subscription, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        ArgumentNullException.ThrowIfNull(subscription);

        var key = new SubscriptionKey(subscription.UserId, subscription.EndpointHash);
        _entries.AddOrUpdate(
            key,
            subscription,
            (_, existing) => subscription with
            {
                CreatedAt = existing.CreatedAt != default ? existing.CreatedAt : subscription.CreatedAt
            });

        return ValueTask.CompletedTask;
    }

    public ValueTask<bool> RemoveAsync(UserId userId, string endpointHash, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        var key = new SubscriptionKey(userId, endpointHash);
        return ValueTask.FromResult(_entries.TryRemove(key, out _));
    }

    public ValueTask<int> RemoveByEndpointHashAsync(string endpointHash, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        int removed = 0;
        foreach (SubscriptionKey key in _entries.Keys.ToArray())
        {
            if (string.Equals(key.EndpointHash, endpointHash, StringComparison.Ordinal)
                && _entries.TryRemove(key, out _))
            {
                removed++;
            }
        }

        return ValueTask.FromResult(removed);
    }

    public ValueTask<IReadOnlyList<StoredPushSubscription>> ListByUserAsync(UserId userId, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        var results = _entries.Values
            .Where(s => s.UserId == userId)
            .OrderBy(s => s.CreatedAt)
            .ThenBy(s => s.EndpointHash, StringComparer.Ordinal)
            .ToArray();
        return ValueTask.FromResult<IReadOnlyList<StoredPushSubscription>>(results);
    }

    public ValueTask<IReadOnlyList<StoredPushSubscription>> ListByUsersAsync(
        IReadOnlyCollection<UserId> userIds,
        CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        ArgumentNullException.ThrowIfNull(userIds);
        if (userIds.Count == 0)
        {
            return ValueTask.FromResult<IReadOnlyList<StoredPushSubscription>>(Array.Empty<StoredPushSubscription>());
        }

        var userSet = userIds is ISet<UserId> existingSet ? existingSet : new HashSet<UserId>(userIds);
        var results = _entries.Values
            .Where(s => userSet.Contains(s.UserId))
            .OrderBy(s => s.UserId.Value, StringComparer.Ordinal)
            .ThenBy(s => s.CreatedAt)
            .ThenBy(s => s.EndpointHash, StringComparer.Ordinal)
            .ToArray();
        return ValueTask.FromResult<IReadOnlyList<StoredPushSubscription>>(results);
    }

    private readonly record struct SubscriptionKey(UserId UserId, string EndpointHash);
}
