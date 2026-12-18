using System.Text.Json.Serialization;

namespace Noe.Vpn;

internal sealed record NetBirdErrorResponse(
    [property: JsonPropertyName("message")] string? Message);

internal sealed record NetBirdProxyCluster(
    [property: JsonPropertyName("id")] string Id,
    [property: JsonPropertyName("address")] string Address,
    [property: JsonPropertyName("type")] string Type,
    [property: JsonPropertyName("online")] bool Online,
    [property: JsonPropertyName("connected_proxies")] int ConnectedProxies,
    [property: JsonPropertyName("supports_custom_ports")] bool SupportsCustomPorts,
    [property: JsonPropertyName("require_subdomain")] bool RequireSubdomain,
    [property: JsonPropertyName("supports_crowdsec")] bool SupportsCrowdsec,
    [property: JsonPropertyName("private")] bool Private);

internal sealed record NetBirdReverseProxyDomain(
    [property: JsonPropertyName("id")] string Id,
    [property: JsonPropertyName("domain")] string Domain,
    [property: JsonPropertyName("validated")] bool Validated,
    [property: JsonPropertyName("type")] string Type,
    [property: JsonPropertyName("target_cluster")] string TargetCluster,
    [property: JsonPropertyName("supports_custom_ports")] bool SupportsCustomPorts,
    [property: JsonPropertyName("require_subdomain")] bool RequireSubdomain,
    [property: JsonPropertyName("supports_crowdsec")] bool SupportsCrowdsec,
    [property: JsonPropertyName("supports_private")] bool SupportsPrivate);

internal sealed record NetBirdProxyServiceTarget(
    [property: JsonPropertyName("target_id")] string TargetId,
    [property: JsonPropertyName("target_type")] string TargetType,
    [property: JsonPropertyName("path")] string Path,
    [property: JsonPropertyName("access_action")] string AccessAction,
    [property: JsonPropertyName("protocol")] string Protocol,
    [property: JsonPropertyName("host")] string Host,
    [property: JsonPropertyName("port")] int Port,
    [property: JsonPropertyName("enabled")] bool Enabled);

internal sealed record NetBirdCreateProxyServiceRequest(
    [property: JsonPropertyName("name")] string Name,
    [property: JsonPropertyName("domain")] string Domain,
    [property: JsonPropertyName("mode")] string Mode,
    [property: JsonPropertyName("enabled")] bool Enabled,
    [property: JsonPropertyName("pass_host_header")] bool PassHostHeader,
    [property: JsonPropertyName("rewrite_redirects")] bool RewriteRedirects,
    [property: JsonPropertyName("private")] bool Private,
    [property: JsonPropertyName("access_groups"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    IReadOnlyList<string>? AccessGroups,
    [property: JsonPropertyName("targets")] IReadOnlyList<NetBirdProxyServiceTarget> Targets);

internal sealed record NetBirdProxyService(
    [property: JsonPropertyName("id")] string Id,
    [property: JsonPropertyName("name")] string Name,
    [property: JsonPropertyName("domain")] string Domain,
    [property: JsonPropertyName("mode")] string Mode,
    [property: JsonPropertyName("listen_port")] int ListenPort,
    [property: JsonPropertyName("port_auto_assigned")] bool PortAutoAssigned,
    [property: JsonPropertyName("proxy_cluster")] string? ProxyCluster,
    [property: JsonPropertyName("enabled")] bool Enabled,
    [property: JsonPropertyName("terminated")] bool Terminated,
    [property: JsonPropertyName("pass_host_header")] bool PassHostHeader,
    [property: JsonPropertyName("rewrite_redirects")] bool RewriteRedirects,
    [property: JsonPropertyName("private")] bool Private,
    [property: JsonPropertyName("access_groups")] IReadOnlyList<string>? AccessGroups,
    [property: JsonPropertyName("targets")] IReadOnlyList<NetBirdProxyServiceTarget>? Targets);

internal sealed record NetBirdCreateSetupKeyRequest(
    [property: JsonPropertyName("name")] string Name,
    [property: JsonPropertyName("type")] string Type,
    [property: JsonPropertyName("expires_in")] int ExpiresIn,
    [property: JsonPropertyName("auto_groups")] IReadOnlyList<string> AutoGroups,
    [property: JsonPropertyName("usage_limit")] int UsageLimit,
    [property: JsonPropertyName("ephemeral")] bool Ephemeral,
    [property: JsonPropertyName("allow_extra_dns_labels")] bool AllowExtraDnsLabels);

internal sealed record NetBirdRevokeSetupKeyRequest(
    [property: JsonPropertyName("revoked")] bool Revoked,
    [property: JsonPropertyName("auto_groups")] IReadOnlyList<string> AutoGroups);

internal sealed record NetBirdSetupKey(
    [property: JsonPropertyName("id")] string Id,
    [property: JsonPropertyName("key")] string Key,
    [property: JsonPropertyName("name")] string Name,
    [property: JsonPropertyName("expires")] string? Expires,
    [property: JsonPropertyName("type")] string Type,
    [property: JsonPropertyName("valid")] bool Valid,
    [property: JsonPropertyName("revoked")] bool Revoked,
    [property: JsonPropertyName("used_times")] int UsedTimes,
    [property: JsonPropertyName("last_used")] string? LastUsed,
    [property: JsonPropertyName("state")] string State,
    [property: JsonPropertyName("auto_groups")] IReadOnlyList<string>? AutoGroups,
    [property: JsonPropertyName("updated_at")] string? UpdatedAt,
    [property: JsonPropertyName("usage_limit")] int UsageLimit,
    [property: JsonPropertyName("ephemeral")] bool Ephemeral,
    [property: JsonPropertyName("allow_extra_dns_labels")] bool AllowExtraDnsLabels)
{
    public override string ToString() => $"NetBirdSetupKey {{ Id = {Id}, Key = [REDACTED] }}";
}

internal sealed record NetBirdPeerGroup(
    [property: JsonPropertyName("id")] string Id,
    [property: JsonPropertyName("name")] string Name,
    [property: JsonPropertyName("peers_count")] int PeersCount,
    [property: JsonPropertyName("resources_count")] int ResourcesCount,
    [property: JsonPropertyName("issued")] string? Issued);

internal sealed record NetBirdPeer(
    [property: JsonPropertyName("id")] string Id,
    [property: JsonPropertyName("name")] string Name,
    [property: JsonPropertyName("created_at")] string? CreatedAt,
    [property: JsonPropertyName("ip")] string Ip,
    [property: JsonPropertyName("ipv6")] string? Ipv6,
    [property: JsonPropertyName("connection_ip")] string? ConnectionIp,
    [property: JsonPropertyName("connected")] bool Connected,
    [property: JsonPropertyName("last_seen")] string? LastSeen,
    [property: JsonPropertyName("os")] string? Os,
    [property: JsonPropertyName("kernel_version")] string? KernelVersion,
    [property: JsonPropertyName("version")] string? Version,
    [property: JsonPropertyName("groups")] IReadOnlyList<NetBirdPeerGroup>? Groups,
    [property: JsonPropertyName("ssh_enabled")] bool SshEnabled,
    [property: JsonPropertyName("user_id")] string? UserId,
    [property: JsonPropertyName("hostname")] string? Hostname,
    [property: JsonPropertyName("dns_label")] string? DnsLabel,
    [property: JsonPropertyName("login_expiration_enabled")] bool LoginExpirationEnabled,
    [property: JsonPropertyName("login_expired")] bool LoginExpired,
    [property: JsonPropertyName("last_login")] string? LastLogin,
    [property: JsonPropertyName("inactivity_expiration_enabled")] bool InactivityExpirationEnabled,
    [property: JsonPropertyName("approval_required")] bool ApprovalRequired,
    [property: JsonPropertyName("country_code")] string? CountryCode,
    [property: JsonPropertyName("city_name")] string? CityName,
    [property: JsonPropertyName("serial_number")] string? SerialNumber,
    [property: JsonPropertyName("extra_dns_labels")] IReadOnlyList<string>? ExtraDnsLabels,
    [property: JsonPropertyName("ephemeral")] bool Ephemeral,
    [property: JsonPropertyName("accessible_peers_count")] int AccessiblePeersCount);

internal sealed record NetBirdCliStatus(
    [property: JsonPropertyName("netbirdIp")] string? NetBirdIp,
    [property: JsonPropertyName("fqdn")] string? Fqdn,
    [property: JsonPropertyName("publicKey")] string? PublicKey,
    [property: JsonPropertyName("management")] NetBirdCliComponentStatus? Management,
    [property: JsonPropertyName("signal")] NetBirdCliComponentStatus? Signal,
    [property: JsonPropertyName("peerId")] string? PeerId);

internal sealed record NetBirdCliComponentStatus(
    [property: JsonPropertyName("connected")] bool Connected);

[JsonSourceGenerationOptions(
    DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
    PropertyNameCaseInsensitive = true)]
[JsonSerializable(typeof(NetBirdErrorResponse))]
[JsonSerializable(typeof(List<NetBirdProxyCluster>))]
[JsonSerializable(typeof(List<NetBirdReverseProxyDomain>))]
[JsonSerializable(typeof(List<NetBirdProxyService>))]
[JsonSerializable(typeof(NetBirdCreateProxyServiceRequest))]
[JsonSerializable(typeof(NetBirdProxyService))]
[JsonSerializable(typeof(NetBirdCreateSetupKeyRequest))]
[JsonSerializable(typeof(NetBirdRevokeSetupKeyRequest))]
[JsonSerializable(typeof(NetBirdSetupKey))]
[JsonSerializable(typeof(NetBirdSetupKeyMetadata))]
[JsonSerializable(typeof(Dictionary<string, string>))]
[JsonSerializable(typeof(List<NetBirdPeer>))]
[JsonSerializable(typeof(NetBirdPeer))]
[JsonSerializable(typeof(NetBirdCliStatus))]
internal sealed partial class NetBirdJsonContext : JsonSerializerContext;
