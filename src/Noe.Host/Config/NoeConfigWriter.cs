using System.Globalization;
using Tomlyn;
using Tomlyn.Model;

namespace Noe.Host.Config;

/// <summary>
/// Writes a <see cref="NoeConfig"/> as <c>noe.toml</c> (used by <c>noe init</c>). Every value is written
/// explicitly, so <c>Parse(Write(config))</c> reproduces the same configuration.
/// </summary>
public static class NoeConfigWriter
{
    public static string Write(NoeConfig config)
    {
        ArgumentNullException.ThrowIfNull(config);
        var root = new TomlTable();

        root["node"] = Table(
            ("role", NoeTomlNames.NodeRole.Name(config.Node.Role)),
            ("name", config.Node.Name),
            ("data_dir", config.Node.DataDir),
            ("shutdown_timeout_seconds", (long)config.Node.ShutdownTimeoutSeconds),
            ("recovery_interval_seconds", (long)config.Node.RecoveryIntervalSeconds),
            ("server_patience_seconds", (long)config.Node.ServerPatienceSeconds));

        root["authority"] = Table(
            ("mode", NoeTomlNames.AuthorityMode.Name(config.Authority.Mode)),
            ("voters", Array(config.Authority.Voters)),
            ("recover_requires_step_up", config.Authority.RecoverRequiresStepUp));

        var web = config.Web;
        var certificate = new TomlTable(inline: true) { ["source"] = NoeTomlNames.CertificateSource.Name(web.Certificate.Source) };
        AddIfSet(certificate, "path", web.Certificate.Path);
        AddIfSet(certificate, "key_path", web.Certificate.KeyPath);
        AddIfSet(certificate, "provider", web.Certificate.Provider);
        AddIfSet(certificate, "token_secret", web.Certificate.TokenSecret);
        var webTable = Table(
            ("private_listen", web.PrivateListen),
            ("trusted_proxies", Array(web.TrustedProxies)),
            ("allowed_hosts", Array(web.AllowedHosts)),
            ("public_listen", web.PublicListen ?? string.Empty),
            ("protocols", NoeTomlNames.HttpProtocols.Name(web.Protocols)),
            ("loopback_port", (long)(web.LoopbackPort ?? 0)),
            ("certificate", certificate),
            ("theme_default", NoeTomlNames.Theme.Name(web.ThemeDefault)),
            ("max_request_body_bytes", web.MaxRequestBodyBytes),
            ("response_compression", web.ResponseCompression));
        AddIfSet(webTable, "public_base_url", web.PublicBaseUrl);
        AddIfSet(webTable, "private_hostname", web.PrivateHostname);
        AddIfSet(webTable, "public_hostname", web.PublicHostname);
        webTable["sse"] = Table(
            ("keepalive_seconds", (long)web.Sse.KeepaliveSeconds),
            ("token_flush_ms", (long)web.Sse.TokenFlushMs),
            ("badge_flush_ms", (long)web.Sse.BadgeFlushMs),
            ("replay_cursor_ttl_seconds", (long)web.Sse.ReplayCursorTtlSeconds),
            ("max_lag_events", (long)web.Sse.MaxLagEvents),
            ("max_lag_bytes", web.Sse.MaxLagBytes),
            ("flush_timeout_seconds", (long)web.Sse.FlushTimeoutSeconds));
        root["web"] = webTable;

        var storage = config.Storage;
        root["storage"] = Table(
            ("noe_db_synchronous", NoeTomlNames.SqliteSynchronous.Name(storage.NoeDbSynchronous)),
            ("stream_db_synchronous", NoeTomlNames.SqliteSynchronous.Name(storage.StreamDbSynchronous)),
            ("stream_retention_rows", (long)storage.StreamRetentionRows),
            ("stream_retention_hours", (long)storage.StreamRetentionHours),
            ("writer_max_batch", (long)storage.WriterMaxBatch),
            ("writer_max_batch_delay_ms", (long)storage.WriterMaxBatchDelayMs),
            ("writer_max_batch_bytes", (long)storage.WriterMaxBatchBytes),
            ("cache_size_mb", (long)storage.CacheSizeMb),
            ("mmap_size_mb", (long)storage.MmapSizeMb),
            ("journal_size_limit_mb", (long)storage.JournalSizeLimitMb));

        var mesh = Table(
            ("provider", NoeTomlNames.MeshProvider.Name(config.Mesh.Provider)),
            ("deployment", NoeTomlNames.MeshDeployment.Name(config.Mesh.Deployment)),
            ("management_url", config.Mesh.ManagementUrl),
            ("sandbox_transport", NoeTomlNames.SandboxTransport.Name(config.Mesh.SandboxTransport)));
        AddIfSet(mesh, "admin_token_secret", config.Mesh.AdminTokenSecret);
        root["mesh"] = mesh;

        var a = config.Sandboxes.Agent37;
        var sandboxes = new TomlTable
        {
            ["agent37"] = Table(
                ("api_base", a.ApiBase),
                ("guest_port", (long)a.GuestPort),
                ("native_auto_sleep", a.NativeAutoSleep),
                ("native_idle_timeout_seconds", (long)a.NativeIdleTimeoutSeconds),
                ("native_auto_wake", a.NativeAutoWake),
                ("native_auto_delete", a.NativeAutoDelete),
                ("idle_sleep_minutes", (long)a.IdleSleepMinutes),
                ("idle_delete_days", (long)a.IdleDeleteDays),
                ("heartbeat_minutes_while_held", (long)a.HeartbeatMinutesWhileHeld),
                ("monthly_budget_usd", Number(a.MonthlyBudgetUsd)),
                ("soft_cap_pct", (long)a.SoftCapPct)),
        };
        if (config.Sandboxes.Pools.Count > 0)
        {
            var pools = new TomlTableArray();
            foreach (var pool in config.Sandboxes.Pools)
            {
                pools.Add(Table(
                    ("name", pool.Name),
                    ("runtime_type", NoeTomlNames.SandboxRuntimeType.Name(pool.RuntimeType)),
                    ("region", pool.Region),
                    ("shape", pool.Shape),
                    ("disk_gb", (long)pool.DiskGb),
                    ("trust_groups", Array(pool.TrustGroups.Select(NoeTomlNames.TrustGroup.Name)))));
            }

            sandboxes["pools"] = pools;
        }

        root["sandboxes"] = sandboxes;

        var providers = new TomlTable();
        if (config.Providers.Accounts.Count > 0)
        {
            var accounts = new TomlTable();
            foreach (var (name, account) in config.Providers.Accounts.OrderBy(x => x.Key, StringComparer.Ordinal))
            {
                var table = new TomlTable();
                if (account.Rpm is { } rpm)
                {
                    table["rpm"] = (long)rpm;
                }

                if (account.Tpm is { } tpm)
                {
                    table["tpm"] = tpm;
                }

                if (account.MaxConcurrency is { } concurrency)
                {
                    table["max_concurrency"] = (long)concurrency;
                }

                accounts[name] = table;
            }

            providers["accounts"] = accounts;
        }

        var flash = config.Providers.Flash;
        providers["flash"] = Table(
            ("default_profile", flash.DefaultProfile),
            ("code_profile", flash.CodeProfile),
            ("peak_override", flash.PeakOverride),
            ("peak_windows_utc", Array(flash.PeakWindowsUtc)),
            ("adaptive_priming", flash.AdaptivePriming));
        root["providers"] = providers;

        root["policy"] = Table(
            ("protected_paths", Array(config.Policy.ProtectedPaths)),
            ("allow_empty", config.Policy.AllowEmpty));

        var github = Table(
            ("api_base", config.GitHub.ApiBase),
            ("webhook_max_body_bytes", config.GitHub.WebhookMaxBodyBytes));
        if (config.GitHub.AppId is { } appId)
        {
            github["app_id"] = appId;
        }

        AddIfSet(github, "private_key_secret", config.GitHub.PrivateKeySecret);
        AddIfSet(github, "webhook_secret", config.GitHub.WebhookSecret);
        root["github"] = github;

        root["events"] = Table(
            ("max_runs_per_hour", (long)config.Events.MaxRunsPerHour),
            ("max_runs_per_day", (long)config.Events.MaxRunsPerDay),
            ("coalesce_max_delay_seconds", (long)config.Events.CoalesceMaxDelaySeconds),
            ("auto_disable_after_failures", (long)config.Events.AutoDisableAfterFailures),
            ("untrusted_handlers_out_of_process", config.Events.UntrustedHandlersOutOfProcess));

        var push = Table(("escalation_delay_seconds", (long)config.Push.EscalationDelaySeconds));
        AddIfSet(push, "vapid_subject", config.Push.VapidSubject);
        AddIfSet(push, "vapid_private_key_secret", config.Push.VapidPrivateKeySecret);
        root["push"] = push;

        root["share"] = Table(
            ("public_route", config.Share.PublicRoute),
            ("default_expiry_days", (long)config.Share.DefaultExpiryDays));

        root["workspaces"] = Table(
            ("drive_learning_requires_owner_approval", config.Workspaces.DriveLearningRequiresOwnerApproval));

        var telemetry = Table(
            ("enabled", config.Telemetry.Enabled),
            ("service_name", config.Telemetry.ServiceName),
            ("otlp_protocol", NoeTomlNames.OtlpProtocol.Name(config.Telemetry.OtlpProtocol)),
            ("trace_sample_ratio", config.Telemetry.TraceSampleRatio),
            ("include_prompt_content", config.Telemetry.IncludePromptContent));
        AddIfSet(telemetry, "otlp_endpoint", config.Telemetry.OtlpEndpoint);
        root["telemetry"] = telemetry;

        return TomlSerializer.Serialize(root);
    }

    private static TomlTable Table(params (string Key, object Value)[] entries)
    {
        var table = new TomlTable();
        foreach (var (key, value) in entries)
        {
            table[key] = value;
        }

        return table;
    }

    private static TomlArray Array(IEnumerable<string> values)
    {
        var array = new TomlArray();
        foreach (var value in values)
        {
            array.Add(value);
        }

        return array;
    }

    private static void AddIfSet(TomlTable table, string key, string? value)
    {
        if (!string.IsNullOrEmpty(value))
        {
            table[key] = value;
        }
    }

    /// <summary>Whole amounts stay integers; fractional amounts become floats.</summary>
    private static object Number(decimal value) =>
        decimal.Truncate(value) == value && value is >= long.MinValue and <= long.MaxValue
            ? (long)value
            : double.Parse(value.ToString(CultureInfo.InvariantCulture), CultureInfo.InvariantCulture);
}
