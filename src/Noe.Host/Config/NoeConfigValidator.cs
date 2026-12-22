using System.Globalization;
using System.Text.RegularExpressions;
using Noe.Contracts.Sandboxes;
using Noe.Identity.Sessions;

namespace Noe.Host.Config;

/// <summary>Semantic checks on a fully resolved <see cref="NoeConfig"/>. Returns every problem, never throws.</summary>
public static partial class NoeConfigValidator
{
    public static IReadOnlyList<NoeConfigError> Validate(NoeConfig config, string source = NoePaths.ConfigFileName)
    {
        ArgumentNullException.ThrowIfNull(config);
        var v = new Collector(source);

        ValidateNode(config.Node, v);
        ValidateAuthority(config, v);
        ValidateWeb(config.Web, v);
        ValidateStorage(config.Storage, v);
        ValidateMesh(config.Mesh, v);
        ValidateSandboxes(config.Sandboxes, v);
        ValidateProviders(config.Providers, v);
        ValidatePolicy(config.Policy, v);
        ValidateGitHub(config.GitHub, v);
        ValidateEvents(config.Events, v);
        ValidatePush(config.Push, v);
        v.Range("share.default_expiry_days", config.Share.DefaultExpiryDays, 1, 365);
        ValidateTelemetry(config.Telemetry, v);

        return v.Errors;
    }

    /// <summary>
    /// True for a vault reference name (never a literal secret): <c>[a-z0-9][a-z0-9._/-]{0,127}</c>,
    /// with no leading/trailing <c>/</c> or <c>.</c>, no empty (<c>//</c>), <c>.</c>, or <c>..</c> segments, and no <c>..</c>.
    /// </summary>
    public static bool IsSecretReference(string value)
    {
        if (string.IsNullOrEmpty(value) || !SecretReferenceRegex().IsMatch(value))
        {
            return false;
        }

        if (value.Contains("..", StringComparison.Ordinal))
        {
            return false;
        }

        var span = value.AsSpan();
        foreach (var range in span.Split('/'))
        {
            var segment = span[range];
            if (segment.IsEmpty || segment[0] == '.' || segment[^1] == '.')
            {
                return false;
            }
        }

        return true;
    }

    private static void ValidateNode(NoeNodeConfig node, Collector v)
    {
        if (!DnsLabelRegex().IsMatch(node.Name))
        {
            v.Add("node.name", $"'{node.Name}' is not a valid peer name; use 1-63 lowercase letters, digits or '-', not starting or ending with '-'.");
        }

        if (string.IsNullOrWhiteSpace(node.DataDir) || !Path.IsPathFullyQualified(node.DataDir))
        {
            v.Add("node.data_dir", $"'{node.DataDir}' must be an absolute path after resolution.");
        }

        v.Range("node.shutdown_timeout_seconds", node.ShutdownTimeoutSeconds, 1, 600);
        v.Range("node.recovery_interval_seconds", node.RecoveryIntervalSeconds, 1, 600);
        v.Range("node.server_patience_seconds", node.ServerPatienceSeconds, 5, 3600);
    }

    private static void ValidateAuthority(NoeConfig config, Collector v)
    {
        var authority = config.Authority;
        var voters = authority.Voters;
        for (var i = 0; i < voters.Count; i++)
        {
            if (!DnsLabelRegex().IsMatch(voters[i]))
            {
                v.Add($"authority.voters[{i}]", $"'{voters[i]}' is not a valid peer name.");
            }
        }

        var duplicates = voters.GroupBy(x => x, StringComparer.Ordinal).Where(g => g.Count() > 1).Select(g => g.Key).ToList();
        if (duplicates.Count > 0)
        {
            v.Add("authority.voters", $"duplicate voters: {string.Join(", ", duplicates)}.");
        }

        if (authority.Mode == NoeAuthorityMode.Quorum)
        {
            if (voters.Count is not (3 or 5))
            {
                v.Add("authority.voters", $"quorum mode needs exactly 3 or 5 voters, found {voters.Count}.");
            }
        }
        else if (voters.Count > 0)
        {
            v.Add("authority.voters", "voters are only used in quorum mode; leave the list empty in anchor mode.");
        }

        if (config.Node.Role == NoeNodeRole.Sandbox && voters.Contains(config.Node.Name, StringComparer.Ordinal))
        {
            v.Add("authority.voters", $"sandbox '{config.Node.Name}' can never be a voter.");
        }
    }

    private static void ValidateWeb(NoeWebConfig web, Collector v)
    {
        var used = new Dictionary<int, string>();

        NoeListenEndpoint? privateEndpoint = null;
        if (!NoeListenEndpoint.TryParse(web.PrivateListen, out privateEndpoint, out var privateError))
        {
            v.Add("web.private_listen", privateError);
        }
        else
        {
            Claim(used, privateEndpoint.Port, "web.private_listen", v);
        }

        NoeListenEndpoint? publicEndpoint = null;
        if (!string.IsNullOrEmpty(web.PublicListen))
        {
            if (!NoeListenEndpoint.TryParse(web.PublicListen, out publicEndpoint, out var publicError))
            {
                v.Add("web.public_listen", publicError);
            }
            else
            {
                Claim(used, publicEndpoint.Port, "web.public_listen", v);
            }
        }

        if (web.LoopbackPort is { } loopback && loopback != 0)
        {
            if (loopback is < 1 or > 65535)
            {
                v.Add("web.loopback_port", $"{loopback} is not a valid port; expected 1-65535, or 0 to disable.");
            }
            else
            {
                Claim(used, loopback, "web.loopback_port", v);
            }
        }

        if (web.Protocols == NoeHttpProtocols.Http1AndHttp2AndHttp3 && privateEndpoint is { IsHttps: false })
        {
            v.Add("web.protocols", "HTTP/3 needs an https private_listen.");
        }

        foreach (var proxy in web.TrustedProxies)
        {
            if (!System.Net.IPAddress.TryParse(proxy, out _) && !System.Net.IPNetwork.TryParse(proxy, out _))
                v.Add("web.trusted_proxies", "Expected an IP address or CIDR network.");
        }
        foreach (var host in web.AllowedHosts)
        {
            if (!HostOriginCsrfGuard.TryParseAuthority(host, out var name, out _) || name is "0.0.0.0" or "::")
                v.Add("web.allowed_hosts", "Expected a concrete hostname or IP address with optional port.");
        }
        if (web.PublicBaseUrl is { } url && (!Uri.TryCreate(url, UriKind.Absolute, out var uri)
            || uri.Scheme is not ("http" or "https") || uri.PathAndQuery != "/" || uri.Fragment.Length != 0
            || uri.UserInfo.Length != 0 || !HostOriginCsrfGuard.TryParseAuthority(uri.Authority, out var hostName, out _)
            || hostName is "0.0.0.0" or "::"))
            v.Add("web.public_base_url", "Expected an HTTP(S) origin without credentials, path, query or fragment.");

        ValidateHostname("web.private_hostname", web.PrivateHostname, v);
        ValidateHostname("web.public_hostname", web.PublicHostname, v);
        if (web.PrivateHostname is { Length: > 0 } ph && string.Equals(ph, web.PublicHostname, StringComparison.OrdinalIgnoreCase))
        {
            v.Add("web.public_hostname", "must differ from private_hostname: the UI is never served on the public route.");
        }

        var usesHttps = privateEndpoint?.IsHttps == true || publicEndpoint?.IsHttps == true;
        var certificate = web.Certificate;
        switch (certificate.Source)
        {
            case NoeCertificateSource.File:
                if (string.IsNullOrWhiteSpace(certificate.Path))
                {
                    v.Add("web.certificate.path", "is required when source = \"file\".");
                }

                break;
            case NoeCertificateSource.AcmeDns01:
                if (string.IsNullOrWhiteSpace(certificate.Provider))
                {
                    v.Add("web.certificate.provider", "is required when source = \"acme-dns01\".");
                }

                SecretReference("web.certificate.token_secret", certificate.TokenSecret, required: true, v);
                if (usesHttps && string.IsNullOrWhiteSpace(web.PrivateHostname) && string.IsNullOrWhiteSpace(web.PublicHostname))
                {
                    v.Add("web.certificate", "acme-dns01 needs private_hostname and/or public_hostname to issue certificates for.");
                }

                break;
        }

        v.Range("web.max_request_body_bytes", web.MaxRequestBodyBytes, 1024, 4L * 1024 * 1024 * 1024);

        var sse = web.Sse;
        v.Range("web.sse.keepalive_seconds", sse.KeepaliveSeconds, 1, 300);
        v.Range("web.sse.token_flush_ms", sse.TokenFlushMs, 30, 60);
        v.Range("web.sse.badge_flush_ms", sse.BadgeFlushMs, 250, 1000);
        v.Range("web.sse.replay_cursor_ttl_seconds", sse.ReplayCursorTtlSeconds, 1, 86_400);
        v.Range("web.sse.max_lag_events", sse.MaxLagEvents, 1, 10_000_000);
        v.Range("web.sse.max_lag_bytes", sse.MaxLagBytes, 1024, 1L << 32);
        v.Range("web.sse.flush_timeout_seconds", sse.FlushTimeoutSeconds, 1, 300);
    }

    private static void ValidateStorage(NoeStorageConfig storage, Collector v)
    {
        if (storage.NoeDbSynchronous is not (NoeSqliteSynchronous.Full or NoeSqliteSynchronous.Extra))
        {
            v.Add("storage.noe_db_synchronous", "noe.db is authoritative and must use FULL or EXTRA (durable before acknowledging).");
        }

        if (storage.StreamDbSynchronous == NoeSqliteSynchronous.Off)
        {
            v.Add("storage.stream_db_synchronous", "OFF can corrupt noe-stream.db on power loss; use NORMAL, FULL or EXTRA.");
        }

        v.Range("storage.stream_retention_rows", storage.StreamRetentionRows, 1_000, 100_000_000);
        v.Range("storage.stream_retention_hours", storage.StreamRetentionHours, 1, 24 * 90);
        v.Range("storage.writer_max_batch", storage.WriterMaxBatch, 1, 100_000);
        v.Range("storage.writer_max_batch_delay_ms", storage.WriterMaxBatchDelayMs, 0, 1_000);
        v.Range("storage.writer_max_batch_bytes", storage.WriterMaxBatchBytes, 4_096, 256 * 1024 * 1024);
        v.Range("storage.cache_size_mb", storage.CacheSizeMb, 1, 65_536);
        v.Range("storage.mmap_size_mb", storage.MmapSizeMb, 0, 1_048_576);
        v.Range("storage.journal_size_limit_mb", storage.JournalSizeLimitMb, 1, 65_536);
    }

    private static void ValidateMesh(NoeMeshConfig mesh, Collector v)
    {
        if (!IsHttpUrl(mesh.ManagementUrl, requireHttps: false))
        {
            v.Add("mesh.management_url", $"'{mesh.ManagementUrl}' is not an absolute http(s) URL.");
        }

        SecretReference("mesh.admin_token_secret", mesh.AdminTokenSecret, required: false, v);
    }

    private static void ValidateSandboxes(NoeSandboxesConfig sandboxes, Collector v)
    {
        var a = sandboxes.Agent37;
        if (!IsHttpUrl(a.ApiBase, requireHttps: true))
        {
            v.Add("sandboxes.agent37.api_base", $"'{a.ApiBase}' must be an absolute https URL.");
        }

        v.Range("sandboxes.agent37.guest_port", a.GuestPort, 1, 65535);
        if (NoeAgent37Config.ReservedGuestPorts.Contains(a.GuestPort))
        {
            v.Add("sandboxes.agent37.guest_port", $"{a.GuestPort} is reserved by Agent 37 (reserved: {string.Join(", ", NoeAgent37Config.ReservedGuestPorts.Order())}).");
        }

        if (!a.NativeAutoSleep)
        {
            v.Add("sandboxes.agent37.native_auto_sleep", "must be true: native auto-sleep is required as the safety net on managed Agent 37 sandboxes.");
        }

        if (a.NativeAutoWake)
        {
            v.Add("sandboxes.agent37.native_auto_wake", "must be false: sandboxes wake only through an explicit POST /start.");
        }

        if (a.NativeAutoDelete)
        {
            v.Add("sandboxes.agent37.native_auto_delete", "must be false: deletion needs a verified receipt from Noe.");
        }

        v.Range("sandboxes.agent37.native_idle_timeout_seconds", a.NativeIdleTimeoutSeconds, SandboxDefaults.NativeIdleTimeoutSeconds, 7 * 86_400);
        v.Range("sandboxes.agent37.idle_sleep_minutes", a.IdleSleepMinutes, 1, 24 * 60);
        v.Range("sandboxes.agent37.idle_delete_days", a.IdleDeleteDays, 1, 365);
        v.Range("sandboxes.agent37.heartbeat_minutes_while_held", a.HeartbeatMinutesWhileHeld, 1, 24 * 60);
        v.Range("sandboxes.agent37.soft_cap_pct", a.SoftCapPct, 1, 100);
        if (a.MonthlyBudgetUsd < 0)
        {
            v.Add("sandboxes.agent37.monthly_budget_usd", "must not be negative.");
        }

        if (a.NativeAutoSleep && a.NativeIdleTimeoutSeconds < a.IdleSleepMinutes * 60)
        {
            v.Add("sandboxes.agent37.native_idle_timeout_seconds", "is only a safety net and must not be shorter than idle_sleep_minutes.");
        }

        var names = new HashSet<string>(StringComparer.Ordinal);
        for (var i = 0; i < sandboxes.Pools.Count; i++)
        {
            var pool = sandboxes.Pools[i];
            var path = $"sandboxes.pools[{i}]";
            if (!DnsLabelRegex().IsMatch(pool.Name))
            {
                v.Add($"{path}.name", $"'{pool.Name}' is not a valid pool name; use lowercase letters, digits or '-'.");
            }
            else if (!names.Add(pool.Name))
            {
                v.Add($"{path}.name", $"duplicate pool name '{pool.Name}'.");
            }

            if (string.IsNullOrWhiteSpace(pool.Region))
            {
                v.Add($"{path}.region", "is required.");
            }

            if (!ShapeRegex().IsMatch(pool.Shape))
            {
                v.Add($"{path}.shape", $"'{pool.Shape}' is not a shape; expected {{vcpu}}x{{memoryGb}}, e.g. 4x16.");
            }

            v.Range($"{path}.disk_gb", pool.DiskGb, 1, 100);
            if (pool.TrustGroups.Count == 0)
            {
                v.Add($"{path}.trust_groups", "needs at least one trust group.");
            }
            else if (pool.TrustGroups.Contains(NoeTrustGroup.Public) && pool.TrustGroups.Any(g => g != NoeTrustGroup.Public))
            {
                v.Add($"{path}.trust_groups", "the public trust group is never co-located with private or sensitive groups.");
            }
        }
    }

    private static void ValidateProviders(NoeProvidersConfig providers, Collector v)
    {
        foreach (var (name, account) in providers.Accounts)
        {
            var path = $"providers.accounts.{name}";
            if (!AccountNameRegex().IsMatch(name))
            {
                v.Add(path, $"'{name}' is not a valid account name; use lowercase letters, digits, '-' or '_'.");
            }

            if (account.Rpm is { } rpm)
            {
                v.Range($"{path}.rpm", rpm, 1, 10_000_000);
            }

            if (account.Tpm is { } tpm)
            {
                v.Range($"{path}.tpm", tpm, 1, long.MaxValue);
            }

            if (account.MaxConcurrency is { } concurrency)
            {
                v.Range($"{path}.max_concurrency", concurrency, 1, 1_000_000);
            }
        }

        var flash = providers.Flash;
        if (string.IsNullOrWhiteSpace(flash.DefaultProfile))
        {
            v.Add("providers.flash.default_profile", "is required.");
        }

        if (string.IsNullOrWhiteSpace(flash.CodeProfile))
        {
            v.Add("providers.flash.code_profile", "is required.");
        }

        for (var i = 0; i < flash.PeakWindowsUtc.Count; i++)
        {
            if (!TryParseWindow(flash.PeakWindowsUtc[i]))
            {
                v.Add($"providers.flash.peak_windows_utc[{i}]", $"'{flash.PeakWindowsUtc[i]}' is not a window; expected HH:mm-HH:mm (UTC), e.g. 00:30-08:30.");
            }
        }
    }

    private static void ValidatePolicy(NoeAdminPolicyConfig policy, Collector v)
    {
        if (policy.ProtectedPaths.Count == 0 && !policy.AllowEmpty)
        {
            v.Add("policy.protected_paths", "is empty; the default protected set stays on unless an owner sets allow_empty = true.");
        }

        ValidateGlobs("policy.protected_paths", policy.ProtectedPaths, v);
    }

    private static void ValidateGitHub(NoeGitHubConfig github, Collector v)
    {
        if (!IsHttpUrl(github.ApiBase, requireHttps: true))
        {
            v.Add("github.api_base", $"'{github.ApiBase}' must be an absolute https URL.");
        }

        if (github.AppId is { } appId && appId <= 0)
        {
            v.Add("github.app_id", "must be positive.");
        }

        SecretReference("github.private_key_secret", github.PrivateKeySecret, required: false, v);
        SecretReference("github.webhook_secret", github.WebhookSecret, required: false, v);
        v.Range("github.webhook_max_body_bytes", github.WebhookMaxBodyBytes, 1024, NoeGitHubConfig.MaxWebhookBodyBytes);
    }

    private static void ValidateEvents(NoeEventsConfig events, Collector v)
    {
        v.Range("events.max_runs_per_hour", events.MaxRunsPerHour, 1, 100_000);
        v.Range("events.max_runs_per_day", events.MaxRunsPerDay, 1, 1_000_000);
        if (events.MaxRunsPerDay < events.MaxRunsPerHour)
        {
            v.Add("events.max_runs_per_day", "must be at least max_runs_per_hour.");
        }

        v.Range("events.coalesce_max_delay_seconds", events.CoalesceMaxDelaySeconds, 0, 3_600);
        v.Range("events.auto_disable_after_failures", events.AutoDisableAfterFailures, 1, 1_000);
    }

    private static void ValidatePush(NoePushConfig push, Collector v)
    {
        v.Range("push.escalation_delay_seconds", push.EscalationDelaySeconds, 0, 86_400);
        if (push.VapidSubject is { Length: > 0 } subject
            && !(subject.StartsWith("mailto:", StringComparison.Ordinal) || IsHttpUrl(subject, requireHttps: true)))
        {
            v.Add("push.vapid_subject", $"'{subject}' must be a mailto: or https: URI.");
        }

        SecretReference("push.vapid_private_key_secret", push.VapidPrivateKeySecret, required: false, v);
    }

    private static void ValidateTelemetry(NoeTelemetryConfig telemetry, Collector v)
    {
        if (string.IsNullOrWhiteSpace(telemetry.ServiceName))
        {
            v.Add("telemetry.service_name", "is required.");
        }

        if (telemetry.OtlpEndpoint is { Length: > 0 } endpoint && !IsHttpUrl(endpoint, requireHttps: false))
        {
            v.Add("telemetry.otlp_endpoint", $"'{endpoint}' is not an absolute http(s) URL.");
        }

        if (!(telemetry.TraceSampleRatio is >= 0 and <= 1))
        {
            v.Add("telemetry.trace_sample_ratio", "must be between 0 and 1.");
        }
    }

    internal static void ValidateGlobs(string path, IReadOnlyList<string> globs, Action<string, string> add)
    {
        for (var i = 0; i < globs.Count; i++)
        {
            var glob = globs[i];
            if (string.IsNullOrWhiteSpace(glob))
            {
                add($"{path}[{i}]", "is empty.");
            }
            else if (glob.StartsWith('/') || glob.Contains('\\', StringComparison.Ordinal) || glob.Split('/').Contains(".."))
            {
                add($"{path}[{i}]", $"'{glob}' must be a repository-relative glob using '/' without '..'.");
            }
        }
    }

    private static void ValidateGlobs(string path, IReadOnlyList<string> globs, Collector v) => ValidateGlobs(path, globs, v.Add);

    private static void ValidateHostname(string path, string? hostname, Collector v)
    {
        if (hostname is { Length: > 0 } && Uri.CheckHostName(hostname) != UriHostNameType.Dns)
        {
            v.Add(path, $"'{hostname}' is not a DNS hostname.");
        }
    }

    private static void SecretReference(string path, string? value, bool required, Collector v)
    {
        if (string.IsNullOrEmpty(value))
        {
            if (required)
            {
                v.Add(path, "is required (a vault reference name).");
            }

            return;
        }

        if (!IsSecretReference(value))
        {
            v.Add(path, "must be a vault reference name (e.g. \"netbird-admin\"), never the secret itself.");
        }
    }

    private static void Claim(Dictionary<int, string> used, int port, string path, Collector v)
    {
        if (port == 0)
        {
            return;
        }

        if (used.TryGetValue(port, out var other))
        {
            v.Add(path, $"port {port} is already used by {other}; the private and public listeners must be separate.");
        }
        else
        {
            used[port] = path;
        }
    }

    private static bool IsHttpUrl(string value, bool requireHttps) =>
        Uri.TryCreate(value, UriKind.Absolute, out var uri)
        && (uri.Scheme == Uri.UriSchemeHttps || (!requireHttps && uri.Scheme == Uri.UriSchemeHttp));

    internal static bool TryParseWindow(string text)
    {
        var parts = text.Split('-');
        return parts.Length == 2
            && TimeOnly.TryParseExact(parts[0], "HH:mm", CultureInfo.InvariantCulture, DateTimeStyles.None, out var start)
            && TimeOnly.TryParseExact(parts[1], "HH:mm", CultureInfo.InvariantCulture, DateTimeStyles.None, out var end)
            && start != end;
    }

    [GeneratedRegex("^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$", RegexOptions.CultureInvariant)]
    private static partial Regex DnsLabelRegex();

    [GeneratedRegex("^[a-z0-9][a-z0-9_-]{0,63}$", RegexOptions.CultureInvariant)]
    private static partial Regex AccountNameRegex();

    [GeneratedRegex("^[1-9][0-9]{0,2}x[1-9][0-9]{0,3}$", RegexOptions.CultureInvariant)]
    private static partial Regex ShapeRegex();

    [GeneratedRegex(@"\A[a-z0-9][a-z0-9._/-]{0,127}\z", RegexOptions.CultureInvariant)]
    private static partial Regex SecretReferenceRegex();

    private sealed class Collector(string source)
    {
        public List<NoeConfigError> Errors { get; } = [];

        public void Add(string path, string message) => Errors.Add(new NoeConfigError(source, path, message));

        public void Range(string path, long value, long min, long max)
        {
            if (value < min || value > max)
            {
                Add(path, $"{value.ToString(CultureInfo.InvariantCulture)} is out of range; expected {min.ToString(CultureInfo.InvariantCulture)}-{max.ToString(CultureInfo.InvariantCulture)}.");
            }
        }
    }
}
