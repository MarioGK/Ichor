using System.Globalization;

namespace Noe.Host.Config;

/// <summary>Outcome of loading <c>noe.toml</c>. <see cref="Config"/> is always populated (defaults where the file was wrong).</summary>
public sealed class NoeConfigLoadResult
{
    internal NoeConfigLoadResult(NoeConfig config, IReadOnlyList<NoeConfigError> errors, string? sourcePath)
    {
        Config = config;
        Errors = errors;
        SourcePath = sourcePath;
    }

    public NoeConfig Config { get; }

    public IReadOnlyList<NoeConfigError> Errors { get; }

    /// <summary>The file that was read, or <see langword="null"/> when only defaults and the environment applied.</summary>
    public string? SourcePath { get; }

    public bool IsValid => Errors.Count == 0;

    /// <summary>Returns <see cref="Config"/>, or throws <see cref="NoeConfigException"/> listing every error.</summary>
    public NoeConfig GetValidConfigOrThrow() => IsValid ? Config : throw new NoeConfigException(Errors);
}

/// <summary>
/// Loads <c>noe.toml</c> with Tomlyn, overlays <c>NOE_*</c> environment overrides, resolves role defaults,
/// and validates. Precedence: environment &gt; file &gt; built-in defaults.
/// </summary>
/// <remarks>
/// <c>NOE_CONFIG</c> selects the file. <c>NOE_DATA_DIR</c> supersedes <c>NOE_HOME</c>.
/// <c>NOE_PRIVATE_LISTEN</c> and <c>NOE_PUBLIC_LISTEN</c> select listeners before port overrides.
/// <c>NOE_TRUSTED_PROXIES</c> and <c>NOE_ALLOWED_HOSTS</c> are comma-separated lists.
/// Other overrides include <c>NOE_PUBLIC_BASE_URL</c>, <c>NOE_ROLE</c>,
/// <c>NOE_UI_PORT</c> (private UI listener port), <c>NOE_WEBHOOK_PORT</c> (public webhook listener port;
/// setting it enables the listener) and <c>NOE_NETBIRD_URL</c> (mesh management URL).
/// </remarks>
public sealed class NoeConfigLoader
{
    public const string ConfigEnvironmentVariable = "NOE_CONFIG";
    public const string RoleEnvironmentVariable = "NOE_ROLE";
    public const string UiPortEnvironmentVariable = "NOE_UI_PORT";
    public const string WebhookPortEnvironmentVariable = "NOE_WEBHOOK_PORT";
    public const string NetBirdUrlEnvironmentVariable = "NOE_NETBIRD_URL";

    private readonly Func<string, string?> _environment;
    private readonly string _userHome;

    /// <param name="environment">Environment reader; defaults to the process environment.</param>
    /// <param name="userHome">User profile directory for <c>~</c>; defaults to the current user's.</param>
    public NoeConfigLoader(Func<string, string?>? environment = null, string? userHome = null)
    {
        _environment = environment ?? Environment.GetEnvironmentVariable;
        _userHome = userHome ?? Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
    }

    /// <summary>
    /// Loads <paramref name="configPath"/>, or <c>&lt;NOE_HOME&gt;/noe.toml</c> when it is <see langword="null"/>.
    /// A missing default file means "defaults only"; a missing explicit file is an error.
    /// </summary>
    public NoeConfigLoadResult Load(string? configPath = null)
    {
        configPath ??= Read(ConfigEnvironmentVariable);
        var explicitPath = configPath is not null;
        var path = explicitPath
            ? Path.GetFullPath(NoePaths.ExpandHome(configPath!, _userHome))
            : Path.Combine(NoePaths.ResolveHome(_environment, _userHome), NoePaths.ConfigFileName);

        if (!File.Exists(path))
        {
            if (explicitPath)
            {
                var errors = new List<NoeConfigError> { new(Path.GetFileName(path), string.Empty, $"configuration file '{path}' does not exist.") };
                var fallback = Parse(string.Empty);
                errors.AddRange(fallback.Errors);
                return new NoeConfigLoadResult(fallback.Config, errors, path);
            }

            return Parse(string.Empty);
        }

        string text;
        try
        {
            text = File.ReadAllText(path);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            var fallback = Parse(string.Empty);
            var errors = new List<NoeConfigError> { new(Path.GetFileName(path), string.Empty, $"cannot read '{path}': {ex.Message}") };
            errors.AddRange(fallback.Errors);
            return new NoeConfigLoadResult(fallback.Config, errors, path);
        }

        var result = Parse(text, Path.GetFileName(path), Path.GetDirectoryName(path));
        return new NoeConfigLoadResult(result.Config, result.Errors, path);
    }

    /// <summary>Parses TOML text, applies environment overrides and role defaults, and validates.</summary>
    /// <param name="toml">The document; empty means "defaults only".</param>
    /// <param name="sourceName">Name used in error messages.</param>
    /// <param name="baseDirectory">Directory that relative <c>data_dir</c> and certificate paths are resolved against.</param>
    public NoeConfigLoadResult Parse(string toml, string sourceName = NoePaths.ConfigFileName, string? baseDirectory = null)
    {
        ArgumentNullException.ThrowIfNull(toml);
        var errors = new List<NoeConfigError>();
        var config = new NoeConfig();

        var root = TomlSection.ParseRoot(toml, sourceName, errors);
        if (root is not null)
        {
            Bind(root, config);
        }

        ApplyEnvironment(config, errors);
        ResolveDefaults(config, baseDirectory ?? Directory.GetCurrentDirectory());

        // Validation is meaningful only once the document parsed; otherwise it would report defaults.
        if (root is not null)
        {
            errors.AddRange(NoeConfigValidator.Validate(config, sourceName));
        }

        return new NoeConfigLoadResult(config, errors, null);
    }

    private static void Bind(TomlSection root, NoeConfig config)
    {
        if (root.Table("node") is { } node)
        {
            var c = config.Node;
            c.Role = node.Enum("role", c.Role, NoeTomlNames.NodeRole);
            c.Name = node.String("name", c.Name);
            c.DataDir = node.String("data_dir", c.DataDir);
            c.ShutdownTimeoutSeconds = node.Int("shutdown_timeout_seconds", c.ShutdownTimeoutSeconds);
            c.RecoveryIntervalSeconds = node.Int("recovery_interval_seconds", c.RecoveryIntervalSeconds);
            c.ServerPatienceSeconds = node.Int("server_patience_seconds", c.ServerPatienceSeconds);
            node.Complete();
        }

        if (root.Table("authority") is { } authority)
        {
            var c = config.Authority;
            c.Mode = authority.Enum("mode", c.Mode, NoeTomlNames.AuthorityMode);
            c.Voters = authority.StringList("voters", c.Voters);
            c.RecoverRequiresStepUp = authority.Bool("recover_requires_step_up", c.RecoverRequiresStepUp);
            authority.Complete();
        }

        if (root.Table("web") is { } web)
        {
            BindWeb(web, config.Web);
        }

        if (root.Table("storage") is { } storage)
        {
            var c = config.Storage;
            c.NoeDbSynchronous = storage.Enum("noe_db_synchronous", c.NoeDbSynchronous, NoeTomlNames.SqliteSynchronous);
            c.StreamDbSynchronous = storage.Enum("stream_db_synchronous", c.StreamDbSynchronous, NoeTomlNames.SqliteSynchronous);
            c.StreamRetentionRows = storage.Int("stream_retention_rows", c.StreamRetentionRows);
            c.StreamRetentionHours = storage.Int("stream_retention_hours", c.StreamRetentionHours);
            c.WriterMaxBatch = storage.Int("writer_max_batch", c.WriterMaxBatch);
            c.WriterMaxBatchDelayMs = storage.Int("writer_max_batch_delay_ms", c.WriterMaxBatchDelayMs);
            c.WriterMaxBatchBytes = storage.Int("writer_max_batch_bytes", c.WriterMaxBatchBytes);
            c.CacheSizeMb = storage.Int("cache_size_mb", c.CacheSizeMb);
            c.MmapSizeMb = storage.Int("mmap_size_mb", c.MmapSizeMb);
            c.JournalSizeLimitMb = storage.Int("journal_size_limit_mb", c.JournalSizeLimitMb);
            storage.Complete();
        }

        if (root.Table("mesh") is { } mesh)
        {
            var c = config.Mesh;
            c.Provider = mesh.Enum("provider", c.Provider, NoeTomlNames.MeshProvider);
            c.Deployment = mesh.Enum("deployment", c.Deployment, NoeTomlNames.MeshDeployment);
            c.ManagementUrl = mesh.String("management_url", c.ManagementUrl);
            c.AdminTokenSecret = mesh.OptionalString("admin_token_secret", c.AdminTokenSecret);
            c.SandboxTransport = mesh.Enum("sandbox_transport", c.SandboxTransport, NoeTomlNames.SandboxTransport);
            mesh.Complete();
        }

        if (root.Table("sandboxes") is { } sandboxes)
        {
            BindSandboxes(sandboxes, config.Sandboxes);
        }

        if (root.Table("providers") is { } providers)
        {
            BindProviders(providers, config.Providers);
        }

        if (root.Table("policy") is { } policy)
        {
            var c = config.Policy;
            c.ProtectedPaths = policy.StringList("protected_paths", c.ProtectedPaths);
            c.AllowEmpty = policy.Bool("allow_empty", c.AllowEmpty);
            policy.Complete();
        }

        if (root.Table("github") is { } github)
        {
            var c = config.GitHub;
            c.ApiBase = github.String("api_base", c.ApiBase);
            c.AppId = github.OptionalLong("app_id", c.AppId);
            c.PrivateKeySecret = github.OptionalString("private_key_secret", c.PrivateKeySecret);
            c.WebhookSecret = github.OptionalString("webhook_secret", c.WebhookSecret);
            c.WebhookMaxBodyBytes = github.Long("webhook_max_body_bytes", c.WebhookMaxBodyBytes);
            github.Complete();
        }

        if (root.Table("events") is { } events)
        {
            var c = config.Events;
            c.MaxRunsPerHour = events.Int("max_runs_per_hour", c.MaxRunsPerHour);
            c.MaxRunsPerDay = events.Int("max_runs_per_day", c.MaxRunsPerDay);
            c.CoalesceMaxDelaySeconds = events.Int("coalesce_max_delay_seconds", c.CoalesceMaxDelaySeconds);
            c.AutoDisableAfterFailures = events.Int("auto_disable_after_failures", c.AutoDisableAfterFailures);
            c.UntrustedHandlersOutOfProcess = events.Bool("untrusted_handlers_out_of_process", c.UntrustedHandlersOutOfProcess);
            events.Complete();
        }

        if (root.Table("push") is { } push)
        {
            var c = config.Push;
            c.EscalationDelaySeconds = push.Int("escalation_delay_seconds", c.EscalationDelaySeconds);
            c.VapidSubject = push.OptionalString("vapid_subject", c.VapidSubject);
            c.VapidPrivateKeySecret = push.OptionalString("vapid_private_key_secret", c.VapidPrivateKeySecret);
            push.Complete();
        }

        if (root.Table("share") is { } share)
        {
            var c = config.Share;
            c.PublicRoute = share.Bool("public_route", c.PublicRoute);
            c.DefaultExpiryDays = share.Int("default_expiry_days", c.DefaultExpiryDays);
            share.Complete();
        }

        if (root.Table("workspaces") is { } workspaces)
        {
            var c = config.Workspaces;
            c.DriveLearningRequiresOwnerApproval = workspaces.Bool("drive_learning_requires_owner_approval", c.DriveLearningRequiresOwnerApproval);
            workspaces.Complete();
        }

        if (root.Table("telemetry") is { } telemetry)
        {
            var c = config.Telemetry;
            c.Enabled = telemetry.Bool("enabled", c.Enabled);
            c.ServiceName = telemetry.String("service_name", c.ServiceName);
            c.OtlpEndpoint = telemetry.OptionalString("otlp_endpoint", c.OtlpEndpoint);
            c.OtlpProtocol = telemetry.Enum("otlp_protocol", c.OtlpProtocol, NoeTomlNames.OtlpProtocol);
            c.TraceSampleRatio = telemetry.Double("trace_sample_ratio", c.TraceSampleRatio);
            c.IncludePromptContent = telemetry.Bool("include_prompt_content", c.IncludePromptContent);
            telemetry.Complete();
        }

        root.Complete();
    }

    private static void BindWeb(TomlSection web, NoeWebConfig c)
    {
        c.PrivateListen = web.String("private_listen", c.PrivateListen);
        c.PublicListen = web.OptionalString("public_listen", c.PublicListen);
        c.TrustedProxies = web.StringList("trusted_proxies", c.TrustedProxies);
        c.AllowedHosts = web.StringList("allowed_hosts", c.AllowedHosts);
        c.PublicBaseUrl = web.OptionalString("public_base_url", c.PublicBaseUrl);
        c.PrivateHostname = web.OptionalString("private_hostname", c.PrivateHostname);
        c.PublicHostname = web.OptionalString("public_hostname", c.PublicHostname);
        c.Protocols = web.Enum("protocols", c.Protocols, NoeTomlNames.HttpProtocols);
        c.LoopbackPort = web.OptionalInt("loopback_port", c.LoopbackPort);
        c.ThemeDefault = web.Enum("theme_default", c.ThemeDefault, NoeTomlNames.Theme);
        c.MaxRequestBodyBytes = web.Long("max_request_body_bytes", c.MaxRequestBodyBytes);
        c.ResponseCompression = web.Bool("response_compression", c.ResponseCompression);

        if (web.Table("certificate") is { } certificate)
        {
            var cert = c.Certificate;
            cert.Source = certificate.Enum("source", cert.Source, NoeTomlNames.CertificateSource);
            cert.Path = certificate.OptionalString("path", cert.Path);
            cert.KeyPath = certificate.OptionalString("key_path", cert.KeyPath);
            cert.Provider = certificate.OptionalString("provider", cert.Provider);
            cert.TokenSecret = certificate.OptionalString("token_secret", cert.TokenSecret);
            certificate.Complete();
        }

        if (web.Table("sse") is { } sse)
        {
            var s = c.Sse;
            s.KeepaliveSeconds = sse.Int("keepalive_seconds", s.KeepaliveSeconds);
            s.TokenFlushMs = sse.Int("token_flush_ms", s.TokenFlushMs);
            s.BadgeFlushMs = sse.Int("badge_flush_ms", s.BadgeFlushMs);
            s.ReplayCursorTtlSeconds = sse.Int("replay_cursor_ttl_seconds", s.ReplayCursorTtlSeconds);
            s.MaxLagEvents = sse.Int("max_lag_events", s.MaxLagEvents);
            s.MaxLagBytes = sse.Long("max_lag_bytes", s.MaxLagBytes);
            s.FlushTimeoutSeconds = sse.Int("flush_timeout_seconds", s.FlushTimeoutSeconds);
            sse.Complete();
        }

        web.Complete();
    }

    private static void BindSandboxes(TomlSection sandboxes, NoeSandboxesConfig c)
    {
        if (sandboxes.Table("agent37") is { } agent37)
        {
            var a = c.Agent37;
            a.ApiBase = agent37.String("api_base", a.ApiBase);
            a.GuestPort = agent37.Int("guest_port", a.GuestPort);
            a.NativeAutoSleep = agent37.Bool("native_auto_sleep", a.NativeAutoSleep);
            a.NativeIdleTimeoutSeconds = agent37.Int("native_idle_timeout_seconds", a.NativeIdleTimeoutSeconds);
            a.NativeAutoWake = agent37.Bool("native_auto_wake", a.NativeAutoWake);
            a.NativeAutoDelete = agent37.Bool("native_auto_delete", a.NativeAutoDelete);
            a.IdleSleepMinutes = agent37.Int("idle_sleep_minutes", a.IdleSleepMinutes);
            a.IdleDeleteDays = agent37.Int("idle_delete_days", a.IdleDeleteDays);
            a.HeartbeatMinutesWhileHeld = agent37.Int("heartbeat_minutes_while_held", a.HeartbeatMinutesWhileHeld);
            a.MonthlyBudgetUsd = agent37.Decimal("monthly_budget_usd", a.MonthlyBudgetUsd);
            a.SoftCapPct = agent37.Int("soft_cap_pct", a.SoftCapPct);
            agent37.Complete();
        }

        if (sandboxes.Has("pools"))
        {
            c.Pools = [];
            foreach (var pool in sandboxes.TableArray("pools"))
            {
                var p = new NoeSandboxPoolConfig();
                p.Name = pool.String("name", p.Name);
                p.RuntimeType = pool.Enum("runtime_type", p.RuntimeType, NoeTomlNames.SandboxRuntimeType);
                p.Region = pool.String("region", p.Region);
                p.Shape = pool.String("shape", p.Shape);
                p.DiskGb = pool.Int("disk_gb", p.DiskGb);
                p.TrustGroups = pool.EnumList("trust_groups", p.TrustGroups, NoeTomlNames.TrustGroup);
                pool.Complete();
                c.Pools.Add(p);
            }
        }

        sandboxes.Complete();
    }

    private static void BindProviders(TomlSection providers, NoeProvidersConfig c)
    {
        if (providers.Table("accounts") is { } accounts)
        {
            foreach (var (name, account) in accounts.NamedTables())
            {
                var a = new NoeProviderAccountConfig
                {
                    Rpm = account.OptionalInt("rpm", null),
                    Tpm = account.OptionalLong("tpm", null),
                    MaxConcurrency = account.OptionalInt("max_concurrency", null),
                };
                account.Complete();
                c.Accounts[name] = a;
            }
        }

        if (providers.Table("flash") is { } flash)
        {
            var f = c.Flash;
            f.DefaultProfile = flash.String("default_profile", f.DefaultProfile);
            f.CodeProfile = flash.String("code_profile", f.CodeProfile);
            f.PeakOverride = flash.Bool("peak_override", f.PeakOverride);
            f.PeakWindowsUtc = flash.StringList("peak_windows_utc", f.PeakWindowsUtc);
            f.AdaptivePriming = flash.Bool("adaptive_priming", f.AdaptivePriming);
            flash.Complete();
        }

        providers.Complete();
    }

    private void ApplyEnvironment(NoeConfig config, List<NoeConfigError> errors)
    {
        if ((Read(NoePaths.DataDirEnvironmentVariable) ?? Read(NoePaths.HomeEnvironmentVariable)) is { } home)
        {
            config.Node.DataDir = NoePaths.ExpandHome(home, _userHome);
        }

        if (Read(RoleEnvironmentVariable) is { } role)
        {
            if (NoeTomlNames.NodeRole.TryParse(role, out var parsed))
            {
                config.Node.Role = parsed;
            }
            else
            {
                errors.Add(new NoeConfigError(RoleEnvironmentVariable, "node.role", $"'{role}' is not valid; expected {NoeTomlNames.NodeRole.Allowed}."));
            }
        }

        var web = config.Web;
        web.PrivateListen = Read("NOE_PRIVATE_LISTEN") ?? web.PrivateListen;
        web.PublicListen = _environment("NOE_PUBLIC_LISTEN")?.Trim() ?? web.PublicListen;
        web.PublicBaseUrl = Read("NOE_PUBLIC_BASE_URL") ?? web.PublicBaseUrl;
        const StringSplitOptions split = StringSplitOptions.TrimEntries | StringSplitOptions.RemoveEmptyEntries;
        if (_environment("NOE_TRUSTED_PROXIES") is { } proxies)
            web.TrustedProxies = [.. proxies.Split(',', split)];
        if (_environment("NOE_ALLOWED_HOSTS") is { } hosts)
            web.AllowedHosts = [.. hosts.Split(',', split)];

        if (ReadPort(UiPortEnvironmentVariable, "web.private_listen", errors) is { } uiPort)
        {
            config.Web.PrivateListen = WithPort(config.Web.PrivateListen, uiPort);
        }

        if (ReadPort(WebhookPortEnvironmentVariable, "web.public_listen", errors) is { } webhookPort)
        {
            // Asking for a webhook port asks for the webhook listener, even where the role default is off.
            var current = string.IsNullOrWhiteSpace(config.Web.PublicListen) ? NoeWebConfig.DefaultPublicListen : config.Web.PublicListen;
            config.Web.PublicListen = WithPort(current, webhookPort);
        }

        if (Read(NetBirdUrlEnvironmentVariable) is { } netbird)
        {
            if (Uri.TryCreate(netbird, UriKind.Absolute, out var uri) && uri.Scheme is "https" or "http")
            {
                config.Mesh.ManagementUrl = netbird;
            }
            else
            {
                errors.Add(new NoeConfigError(NetBirdUrlEnvironmentVariable, "mesh.management_url", $"'{netbird}' is not an absolute http(s) URL."));
            }
        }
    }

    private void ResolveDefaults(NoeConfig config, string baseDirectory)
    {
        var node = config.Node;
        node.DataDir = string.IsNullOrWhiteSpace(node.DataDir)
            ? NoePaths.ResolveHome(_environment, _userHome)
            : Path.GetFullPath(NoePaths.ExpandHome(node.DataDir, _userHome), baseDirectory);

        var web = config.Web;
        web.PublicListen ??= node.Role == NoeNodeRole.Anchor ? NoeWebConfig.DefaultPublicListen : string.Empty;
        web.LoopbackPort ??= node.Role == NoeNodeRole.Desktop ? NoeWebConfig.DefaultDesktopLoopbackPort : 0;

        var certificate = web.Certificate;
        if (!string.IsNullOrWhiteSpace(certificate.Path))
        {
            certificate.Path = Path.GetFullPath(NoePaths.ExpandHome(certificate.Path, _userHome), baseDirectory);
        }

        if (!string.IsNullOrWhiteSpace(certificate.KeyPath))
        {
            certificate.KeyPath = Path.GetFullPath(NoePaths.ExpandHome(certificate.KeyPath, _userHome), baseDirectory);
        }
    }

    private string? Read(string name)
    {
        var value = _environment(name);
        return string.IsNullOrWhiteSpace(value) ? null : value.Trim();
    }

    private int? ReadPort(string name, string path, List<NoeConfigError> errors)
    {
        if (Read(name) is not { } text)
        {
            return null;
        }

        if (int.TryParse(text, NumberStyles.None, CultureInfo.InvariantCulture, out var port) && port is >= 1 and <= 65535)
        {
            return port;
        }

        errors.Add(new NoeConfigError(name, path, $"'{text}' is not a valid port; expected 1-65535."));
        return null;
    }

    // An unparsable URL is left alone so validation reports the file's mistake instead of hiding it.
    private static string WithPort(string listen, int port) =>
        NoeListenEndpoint.TryParse(listen, out var endpoint, out _) ? endpoint.WithPort(port).ToString() : listen;
}
