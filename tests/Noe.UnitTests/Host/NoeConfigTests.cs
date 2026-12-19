using System.Net;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.AspNetCore.Server.Kestrel.Core;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Options;
using Noe.Host.Config;
using Noe.Host.Hosting;
using Noe.Identity.Sessions;
using Noe.Web.Middleware;
using OpenTelemetry.Instrumentation.AspNetCore;

namespace Noe.UnitTests.Host;

public sealed class NoeConfigTests : IDisposable
{
    /// <summary>§24.1 sample, verbatim apart from values the sample leaves as placeholders.</summary>
    private const string SampleToml = """
        [node]
        role = "anchor"                      # anchor | desktop | worker | sandbox | builder
        name = "homelab"
        data_dir = "/var/lib/noe"

        [authority]
        mode = "anchor"
        voters = []
        recover_requires_step_up = true

        [web]
        private_listen = "https://0.0.0.0:8443"
        public_listen  = "https://0.0.0.0:9443"
        private_hostname = "noe.example.dev"
        public_hostname  = "hooks.example.dev"
        protocols = "Http1AndHttp2"
        loopback_port = 18400
        certificate = { source = "acme-dns01", provider = "cloudflare", token_secret = "dns-token" }
        theme_default = "oled"

        [web.sse]
        keepalive_seconds = 15
        token_flush_ms = 40
        badge_flush_ms = 500
        replay_cursor_ttl_seconds = 600
        max_lag_events = 10000
        max_lag_bytes = 4194304
        flush_timeout_seconds = 10

        [storage]
        noe_db_synchronous = "FULL"
        stream_db_synchronous = "NORMAL"
        stream_retention_rows = 100000
        stream_retention_hours = 24
        writer_max_batch = 256
        writer_max_batch_delay_ms = 2
        writer_max_batch_bytes = 1048576
        cache_size_mb = 64
        mmap_size_mb = 256
        journal_size_limit_mb = 128

        [mesh]
        provider = "netbird"
        deployment = "cloud-byop"
        management_url = "https://api.netbird.io"
        admin_token_secret = "netbird-admin"
        sandbox_transport = "netstack"

        [sandboxes.agent37]
        api_base = "https://api.agent37.com/v1"
        guest_port = 18420
        native_auto_sleep = true
        native_idle_timeout_seconds = 3600
        native_auto_wake = false
        native_auto_delete = false
        idle_sleep_minutes = 12
        idle_delete_days = 10
        heartbeat_minutes_while_held = 10
        monthly_budget_usd = 60
        soft_cap_pct = 80

        [[sandboxes.pools]]
        name = "default"
        runtime_type = "default"
        region = "us"
        shape = "4x16"
        disk_gb = 40
        trust_groups = ["private", "sensitive"]

        [[sandboxes.pools]]
        name = "public"
        runtime_type = "default"
        region = "us"
        shape = "4x16"
        disk_gb = 40
        trust_groups = ["public"]

        [[sandboxes.pools]]
        name = "vm"
        runtime_type = "vm"
        region = "eu"
        shape = "4x32"
        disk_gb = 80

        [providers.accounts.deepseek]
        rpm = 3000
        tpm = 50000000
        max_concurrency = 2500
        [providers.accounts.meta-muse]
        rpm = 150
        tpm = 3000000

        [events]
        max_runs_per_hour = 60
        max_runs_per_day = 500
        coalesce_max_delay_seconds = 120
        auto_disable_after_failures = 10
        untrusted_handlers_out_of_process = true

        [push]
        escalation_delay_seconds = 180

        [share]
        public_route = false
        default_expiry_days = 14

        [workspaces]
        drive_learning_requires_owner_approval = true
        """;

    /// <summary>§24.2 sample.</summary>
    private const string SamplePolicyToml = """
        schema = 2

        [merge]
        auto_merge = true
        method = "squash"
        prefer_merge_queue = true
        require_strict_up_to_date = true
        max_update_attempts = 3
        required_checks = ["build", "test", "lint"]
        external_checks = [
          { name = "ci / test", app = "github-actions" },
        ]

        [merge.protected_paths]
        paths = [
          ".github/workflows/**", ".github/actions/**", ".github/dependabot.yml", "**/CODEOWNERS",
          ".noe/policy.toml", ".noe/events/**", ".noe/agents/**", ".noe/skills/**",
          "deploy/**", "infra/**",
        ]
        # allow_empty can be set only in admin settings, never from the repository

        [checks.build]
        command = ["dotnet", "build", "-c", "Release"]
        timeout_minutes = 20
        [checks.test]
        command = ["dotnet", "test", "-c", "Release", "--no-build"]
        timeout_minutes = 30
        [checks.lint]
        command = ["dotnet", "format", "--verify-no-changes"]

        [trust]
        group = "private"

        [handlers]
        auto_enable_within_granted = true
        granted_capabilities = ["gates.run", "dispatch:*", "merge.request", "bot.*", "emit:custom.*"]
        outbound_allowlist = []

        [agents]
        review_angles = ["bugs", "security", "tests"]
        max_returns = { "review->coding" = 2, "gates->coding" = 3 }
        """;

    private static readonly CancellationToken Ct = CancellationToken.None;

    private readonly string _root = Directory.CreateTempSubdirectory("noe-config-tests-").FullName;
    private readonly Dictionary<string, string?> _env = new(StringComparer.Ordinal);

    private string UserHome => Path.Combine(_root, "home");

    public void Dispose()
    {
        try
        {
            Directory.Delete(_root, recursive: true);
        }
        catch (IOException)
        {
            // Best effort: a lingering handle must not fail the test.
        }
    }

    private NoeConfigLoader Loader() => new(name => _env.GetValueOrDefault(name), UserHome);

    private NoeConfig ParseValid(string toml)
    {
        var result = Loader().Parse(toml);
        Assert.True(result.IsValid, string.Join(Environment.NewLine, result.Errors));
        return result.Config;
    }

    private IReadOnlyList<NoeConfigError> ParseErrors(string toml)
    {
        var result = Loader().Parse(toml);
        Assert.False(result.IsValid);
        return result.Errors;
    }

    // ---- defaults ----------------------------------------------------------------------------

    [Fact]
    public void ProxyConfigurationRoundTripsAndEnvironmentOverridesListeners()
    {
        var path = Path.Combine(_root, "custom.toml");
        File.WriteAllText(path, """
            [web]
            trusted_proxies = ["10.11.99.0/24", "::1"]
            allowed_hosts = ["noe.example"]
            public_base_url = "https://noe.example"
            """);
        _env["NOE_CONFIG"] = path;
        var config = Loader().Load().GetValidConfigOrThrow();
        var web = Loader().Parse(NoeConfigWriter.Write(config)).GetValidConfigOrThrow().Web;
        Assert.Equal(config.Web.TrustedProxies, web.TrustedProxies);
        Assert.Equal("noe.example", Assert.Single(web.AllowedHosts));
        Assert.Equal("https://noe.example", web.PublicBaseUrl);
        _env["NOE_DATA_DIR"] = _root;
        _env["NOE_PRIVATE_LISTEN"] = "http://0.0.0.0:8420";
        _env["NOE_PUBLIC_LISTEN"] = "http://0.0.0.0:8421";
        _env["NOE_UI_PORT"] = "9000";
        _env["NOE_TRUSTED_PROXIES"] = "127.0.0.1, 10.11.99.0/24";
        _env["NOE_ALLOWED_HOSTS"] = "app.example, localhost";
        _env["NOE_PUBLIC_BASE_URL"] = "https://app.example";
        config = Loader().Load().GetValidConfigOrThrow();
        Assert.Equal(_root, config.Node.DataDir);
        Assert.Equal("http://0.0.0.0:9000", config.Web.PrivateListen);
        Assert.Equal("http://0.0.0.0:8421", config.Web.PublicListen);
        Assert.Equal(["127.0.0.1", "10.11.99.0/24"], config.Web.TrustedProxies);
        Assert.Equal(["app.example", "localhost"], config.Web.AllowedHosts);
        Assert.Equal("https://app.example", config.Web.PublicBaseUrl);
        _env["NOE_TRUSTED_PROXIES"] = "bad";
        _env["NOE_ALLOWED_HOSTS"] = "*";
        _env["NOE_PUBLIC_BASE_URL"] = "https://app.example/path";
        Assert.Equal(3, Loader().Load().Errors.Count);
    }

    [Fact]
    public void Defaults_AreValidAndResolveHome()
    {
        var result = Loader().Load();

        Assert.True(result.IsValid, string.Join(Environment.NewLine, result.Errors));
        Assert.Null(result.SourcePath);
        var config = result.Config;
        Assert.Equal(NoeNodeRole.Anchor, config.Node.Role);
        Assert.Equal(Path.Combine(UserHome, ".noe"), config.Node.DataDir);
        Assert.Equal(NoeAuthorityMode.Anchor, config.Authority.Mode);
        Assert.Empty(config.Authority.Voters);
        Assert.Equal("https://0.0.0.0:8443", config.Web.PrivateListen);
        Assert.Equal("https://0.0.0.0:9443", config.Web.PublicListen);
        Assert.Equal(0, config.Web.LoopbackPort);
        Assert.Equal(NoeHttpProtocols.Http1AndHttp2, config.Web.Protocols);
        Assert.Equal(NoeSqliteSynchronous.Full, config.Storage.NoeDbSynchronous);
        Assert.Equal(NoeSqliteSynchronous.Normal, config.Storage.StreamDbSynchronous);
        Assert.Equal("https://api.netbird.io", config.Mesh.ManagementUrl);
        Assert.False(config.Sandboxes.Agent37.NativeAutoWake);
        Assert.False(config.Sandboxes.Agent37.NativeAutoDelete);
        Assert.Equal(25L * 1024 * 1024, config.GitHub.WebhookMaxBodyBytes);
        Assert.Equal(NoeAdminPolicyConfig.DefaultProtectedPaths, config.Policy.ProtectedPaths);
        Assert.False(config.Policy.AllowEmpty);
        Assert.True(config.Telemetry.Enabled);
        Assert.False(config.Telemetry.IncludePromptContent);
    }

    [Fact]
    public void Defaults_DependOnRole()
    {
        var desktop = ParseValid("[node]\nrole = \"desktop\"\n");
        Assert.Equal(string.Empty, desktop.Web.PublicListen);
        Assert.Equal(18400, desktop.Web.LoopbackPort);

        var worker = ParseValid("[node]\nrole = \"worker\"\n");
        Assert.Equal(string.Empty, worker.Web.PublicListen);
        Assert.Equal(0, worker.Web.LoopbackPort);
    }

    [Fact]
    public void NoePaths_LayoutUnderHome()
    {
        var home = Path.Combine(_root, "noe-home");
        var paths = new NoePaths(home);

        Assert.Equal(Path.Combine(home, "noe.db"), paths.MainDatabase);
        Assert.Equal(Path.Combine(home, "noe-stream.db"), paths.StreamDatabase);
        Assert.Equal(Path.Combine(home, "noe.lock"), paths.LockFile);
        Assert.Equal(Path.Combine(home, "noe.toml"), paths.ConfigFile);
        Assert.Equal(Path.Combine(home, "backups"), paths.Backups);
        Assert.Equal(Path.Combine(home, "journals"), paths.Journals);
        Assert.Equal(Path.Combine(home, "attachments"), paths.Attachments);
        Assert.Equal(Path.Combine(home, "blobs"), paths.Blobs);
        Assert.Equal(Path.Combine(home, "worktrees"), paths.Worktrees);
        Assert.Equal(Path.Combine(home, "repos"), paths.Repos);
        Assert.Equal(Path.Combine(home, "logs"), paths.Logs);
        Assert.Equal(Path.Combine(home, "tmp"), paths.Tmp);
        Assert.Equal(Path.Combine(home, "journals", "t-1"), paths.ThreadJournalDirectory("t-1"));
        Assert.Throws<ArgumentException>(() => paths.ThreadJournalDirectory("../escape"));
        Assert.Throws<ArgumentException>(() => new NoePaths("relative/home"));

        paths.EnsureCreated();
        Assert.All(paths.Directories, d => Assert.True(Directory.Exists(d), d));
        if (!OperatingSystem.IsWindows())
        {
            Assert.Equal(UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute, File.GetUnixFileMode(paths.Root));
        }
    }

    [Fact]
    public void NoePaths_EnsureCreated_TightensPreExistingUnixDirectoryWithoutFollowingSymlinks()
    {
        if (OperatingSystem.IsWindows())
        {
            return;
        }

        const UnixFileMode ownerOnly = UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute;
        const UnixFileMode worldReadable =
            UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute |
            UnixFileMode.GroupRead | UnixFileMode.GroupExecute |
            UnixFileMode.OtherRead | UnixFileMode.OtherExecute;

        var home = Path.Combine(_root, "preexisting-home");
        var paths = new NoePaths(home);
        Directory.CreateDirectory(paths.Root);
        Directory.CreateDirectory(paths.Journals);
        File.SetUnixFileMode(paths.Root, worldReadable);
        File.SetUnixFileMode(paths.Journals, worldReadable);

        var externalTarget = Path.Combine(_root, "external-target");
        Directory.CreateDirectory(externalTarget);
        File.SetUnixFileMode(externalTarget, worldReadable);
        Directory.CreateSymbolicLink(paths.Logs, externalTarget);

        paths.EnsureCreated();

        Assert.Equal(ownerOnly, File.GetUnixFileMode(paths.Root));
        Assert.Equal(ownerOnly, File.GetUnixFileMode(paths.Journals));
        Assert.Equal(worldReadable, File.GetUnixFileMode(externalTarget));
    }

    [Fact]
    public void NoePaths_ResolveHome_UsesNoeHomeThenDefault()
    {
        Assert.Equal(Path.Combine(UserHome, ".noe"), NoePaths.ResolveHome(_ => null, UserHome));
        Assert.Equal(Path.Combine(UserHome, "custom"), NoePaths.ResolveHome(_ => "~/custom", UserHome));
        Assert.Equal("/srv/noe", NoePaths.ResolveHome(n => n == "NOE_HOME" ? "/srv/noe" : null, UserHome));
    }

    // ---- parsing & round-trip ------------------------------------------------------------------

    [Fact]
    public void Parse_Section24Sample()
    {
        var config = ParseValid(SampleToml);

        Assert.Equal("homelab", config.Node.Name);
        Assert.Equal("/var/lib/noe", config.Node.DataDir);
        Assert.Equal("noe.example.dev", config.Web.PrivateHostname);
        Assert.Equal(NoeCertificateSource.AcmeDns01, config.Web.Certificate.Source);
        Assert.Equal("cloudflare", config.Web.Certificate.Provider);
        Assert.Equal("dns-token", config.Web.Certificate.TokenSecret);
        Assert.Equal(18400, config.Web.LoopbackPort);
        Assert.Equal(4194304, config.Web.Sse.MaxLagBytes);
        Assert.Equal("netbird-admin", config.Mesh.AdminTokenSecret);
        Assert.Equal(60m, config.Sandboxes.Agent37.MonthlyBudgetUsd);
        Assert.Equal(["default", "public", "vm"], config.Sandboxes.Pools.Select(p => p.Name));
        Assert.Equal([NoeTrustGroup.Private, NoeTrustGroup.Sensitive], config.Sandboxes.Pools[0].TrustGroups);
        Assert.Equal([NoeTrustGroup.Private], config.Sandboxes.Pools[2].TrustGroups);
        Assert.Equal(NoeSandboxRuntimeType.Vm, config.Sandboxes.Pools[2].RuntimeType);
        Assert.Equal(80, config.Sandboxes.Pools[2].DiskGb);
        Assert.Equal(50_000_000, config.Providers.Accounts["deepseek"].Tpm);
        Assert.Equal(2500, config.Providers.Accounts["deepseek"].MaxConcurrency);
        Assert.Equal(150, config.Providers.Accounts["meta-muse"].Rpm);
        Assert.Null(config.Providers.Accounts["meta-muse"].MaxConcurrency);
        Assert.Equal(180, config.Push.EscalationDelaySeconds);
    }

    [Fact]
    public void Write_RoundTripsThroughParse()
    {
        var original = ParseValid(SampleToml);
        original.Providers.Flash.PeakWindowsUtc = ["00:30-08:30"];
        original.Sandboxes.Agent37.MonthlyBudgetUsd = 72.5m;
        original.Telemetry.OtlpEndpoint = "http://collector:4317";
        original.GitHub.AppId = 12345;

        var written = NoeConfigWriter.Write(original);
        var reparsed = ParseValid(written);

        Assert.Equal(written, NoeConfigWriter.Write(reparsed));
        Assert.Equal(original.Web.Certificate.Provider, reparsed.Web.Certificate.Provider);
        Assert.Equal(72.5m, reparsed.Sandboxes.Agent37.MonthlyBudgetUsd);
        Assert.Equal(["00:30-08:30"], reparsed.Providers.Flash.PeakWindowsUtc);
        Assert.Equal(12345, reparsed.GitHub.AppId);
        Assert.Equal(3, reparsed.Sandboxes.Pools.Count);
        Assert.Equal(original.Providers.Accounts.Keys.Order(), reparsed.Providers.Accounts.Keys.Order());
    }

    [Fact]
    public void Write_DefaultsRoundTrip()
    {
        var defaults = ParseValid(string.Empty);
        var written = NoeConfigWriter.Write(defaults);
        Assert.Equal(written, NoeConfigWriter.Write(ParseValid(written)));
    }

    [Fact]
    public void Load_ReadsNoeTomlFromNoeHome_AndResolvesRelativePaths()
    {
        var home = Path.Combine(_root, "home-from-env");
        Directory.CreateDirectory(home);
        File.WriteAllText(Path.Combine(home, "noe.toml"), "[node]\nname = \"laptop\"\nrole = \"desktop\"\n");
        _env["NOE_HOME"] = home;

        var result = Loader().Load();

        Assert.True(result.IsValid, string.Join(Environment.NewLine, result.Errors));
        Assert.Equal(Path.Combine(home, "noe.toml"), result.SourcePath);
        Assert.Equal("laptop", result.Config.Node.Name);
        Assert.Equal(home, result.Config.Node.DataDir);

        var explicitPath = Path.Combine(_root, "conf", "noe.toml");
        Directory.CreateDirectory(Path.GetDirectoryName(explicitPath)!);
        File.WriteAllText(explicitPath, "[node]\ndata_dir = \"state\"\n");
        _env.Clear();
        var relative = Loader().Load(explicitPath);
        Assert.True(relative.IsValid, string.Join(Environment.NewLine, relative.Errors));
        Assert.Equal(Path.Combine(_root, "conf", "state"), relative.Config.Node.DataDir);
    }

    [Fact]
    public void Load_MissingExplicitFile_IsAnError()
    {
        var result = Loader().Load(Path.Combine(_root, "nope.toml"));
        Assert.False(result.IsValid);
        Assert.Contains(result.Errors, e => e.Message.Contains("does not exist", StringComparison.Ordinal));
        Assert.Throws<NoeConfigException>(result.GetValidConfigOrThrow);
    }

    // ---- environment overrides -------------------------------------------------------------------

    [Fact]
    public void EnvironmentOverrides_BeatTheFile()
    {
        _env["NOE_HOME"] = Path.Combine(_root, "env-home");
        _env["NOE_ROLE"] = "worker";
        _env["NOE_UI_PORT"] = "9000";
        _env["NOE_WEBHOOK_PORT"] = "9100";
        _env["NOE_NETBIRD_URL"] = "https://netbird.internal:33073";

        var config = ParseValid("""
            [node]
            role = "anchor"
            data_dir = "/var/lib/noe"
            [web]
            private_listen = "https://10.0.0.5:8443"
            [mesh]
            management_url = "https://api.netbird.io"
            """);

        Assert.Equal(Path.Combine(_root, "env-home"), config.Node.DataDir);
        Assert.Equal(NoeNodeRole.Worker, config.Node.Role);
        Assert.Equal("https://10.0.0.5:9000", config.Web.PrivateListen);
        // Asking for a webhook port enables the public listener even though workers default to none.
        Assert.Equal("https://0.0.0.0:9100", config.Web.PublicListen);
        Assert.Equal("https://netbird.internal:33073", config.Mesh.ManagementUrl);
    }

    [Fact]
    public void EnvironmentOverrides_InvalidValuesAreReported()
    {
        _env["NOE_ROLE"] = "king";
        _env["NOE_UI_PORT"] = "70000";
        _env["NOE_WEBHOOK_PORT"] = "abc";
        _env["NOE_NETBIRD_URL"] = "not a url";

        var errors = ParseErrors(string.Empty);

        Assert.Contains(errors, e => e.Source == "NOE_ROLE" && e.Path == "node.role");
        Assert.Contains(errors, e => e.Source == "NOE_UI_PORT" && e.Path == "web.private_listen");
        Assert.Contains(errors, e => e.Source == "NOE_WEBHOOK_PORT");
        Assert.Contains(errors, e => e.Source == "NOE_NETBIRD_URL" && e.Path == "mesh.management_url");
    }

    // ---- dual listeners ------------------------------------------------------------------------

    [Fact]
    public void Listeners_PrivateUiAndPublicWebhookAreSeparate()
    {
        var config = ParseValid(SampleToml);

        var listeners = NoeListeners.Describe(config);

        var ui = Assert.Single(listeners, l => l.Kind == NoeListenerKind.PrivateUi);
        Assert.Equal(8443, ui.Endpoint.Port);
        Assert.True(ui.Endpoint.IsHttps);
        Assert.Equal(HttpProtocols.Http1AndHttp2, ui.Protocols);

        var hooks = Assert.Single(listeners, l => l.Kind == NoeListenerKind.PublicWebhook);
        Assert.Equal(9443, hooks.Endpoint.Port);
        Assert.Equal(25L * 1024 * 1024, hooks.MaxRequestBodyBytes);
        Assert.Equal(HttpProtocols.Http1AndHttp2, hooks.Protocols);

        var loopback = Assert.Single(listeners, l => l.Kind == NoeListenerKind.Loopback);
        Assert.Equal("127.0.0.1", loopback.Endpoint.Host);
        Assert.Equal(HttpProtocols.Http1, loopback.Protocols);
    }

    [Fact]
    public void Listeners_SamePortIsRejected()
    {
        var errors = ParseErrors("""
            [web]
            private_listen = "https://0.0.0.0:8443"
            public_listen = "https://0.0.0.0:8443"
            """);

        Assert.Contains(errors, e => e.Path == "web.public_listen" && e.Message.Contains("must be separate", StringComparison.Ordinal));
    }

    [Theory]
    [InlineData("https://0.0.0.0:8443", true)]
    [InlineData("http://127.0.0.1:0", true)]
    [InlineData("https://[::]:8443", true)]
    [InlineData("http://*:8080", true)]
    [InlineData("https://0.0.0.0", false)]
    [InlineData("ftp://0.0.0.0:21", false)]
    [InlineData("https://example.com:8443", false)]
    [InlineData("https://0.0.0.0:8443/ui", false)]
    [InlineData("http://localhost:0", false)]
    [InlineData("https://::1:8443", false)]
    public void ListenEndpoint_Parsing(string text, bool valid)
    {
        Assert.Equal(valid, NoeListenEndpoint.TryParse(text, out _, out _));
    }

    // ---- strict validation ---------------------------------------------------------------------

    [Fact]
    public void Parse_UnknownKeysAndWrongTypesAreErrors()
    {
        var errors = ParseErrors("""
            [web.sse]
            keepalive_secs = 15
            [storage]
            cache_size_mb = "big"
            [nodes]
            name = "typo"
            """);

        Assert.Contains(errors, e => e.Path == "web.sse.keepalive_secs" && e.Message == "unknown key.");
        Assert.Contains(errors, e => e.Path == "storage.cache_size_mb" && e.Message.Contains("expected integer, found a string", StringComparison.Ordinal));
        Assert.Contains(errors, e => e.Path == "nodes" && e.Message == "unknown key.");
    }

    [Fact]
    public void Parse_SyntaxErrorsCarryLineNumbers()
    {
        var errors = ParseErrors("[node]\nname = \n");
        var error = Assert.Single(errors);
        Assert.Equal(2, error.Line);
        Assert.StartsWith("noe.toml(2,", error.ToString(), StringComparison.Ordinal);

        var duplicate = Assert.Single(ParseErrors("[node]\nname = \"a\"\nname = \"b\"\n"));
        Assert.Equal(3, duplicate.Line);

        var redefined = Assert.Single(ParseErrors("[web]\nprotocols = \"Http1AndHttp2\"\n[web]\ntheme_default = \"light\"\n"));
        Assert.Equal(3, redefined.Line);
    }

    [Fact]
    public void Validation_RejectsUnsafeOrInconsistentSettings()
    {
        var errors = ParseErrors("""
            [node]
            name = "Bad_Name"
            [authority]
            mode = "quorum"
            voters = ["homelab", "laptop"]
            [storage]
            noe_db_synchronous = "NORMAL"
            [sandboxes.agent37]
            guest_port = 7681
            native_auto_sleep = false
            native_idle_timeout_seconds = 600
            native_auto_wake = true
            native_auto_delete = true
            [[sandboxes.pools]]
            name = "mixed"
            trust_groups = ["public", "private"]
            disk_gb = 200
            [mesh]
            admin_token_secret = "nbp_Secret Token!"
            [github]
            webhook_max_body_bytes = 52428800
            [providers.flash]
            peak_windows_utc = ["25:00-26:00"]
            """);

        string[] expected =
        [
            "node.name",
            "authority.voters",
            "storage.noe_db_synchronous",
            "sandboxes.agent37.guest_port",
            "sandboxes.agent37.native_auto_sleep",
            "sandboxes.agent37.native_idle_timeout_seconds",
            "sandboxes.agent37.native_auto_wake",
            "sandboxes.agent37.native_auto_delete",
            "sandboxes.pools[0].trust_groups",
            "sandboxes.pools[0].disk_gb",
            "mesh.admin_token_secret",
            "github.webhook_max_body_bytes",
            "providers.flash.peak_windows_utc[0]",
        ];
        Assert.All(expected, path => Assert.Contains(errors, e => e.Path == path));
    }

    [Fact]
    public void Validation_EnforcesAgent37NativeAutoSleepAndMinimumIdleTimeout()
    {
        var disabledErrors = ParseErrors("""
            [sandboxes.agent37]
            native_auto_sleep = false
            """);
        Assert.Contains(disabledErrors, e => e.Path == "sandboxes.agent37.native_auto_sleep");

        var shortTimeoutErrors = ParseErrors("""
            [sandboxes.agent37]
            native_idle_timeout_seconds = 3599
            """);
        Assert.Contains(shortTimeoutErrors, e => e.Path == "sandboxes.agent37.native_idle_timeout_seconds");

        var valid = ParseValid("""
            [sandboxes.agent37]
            native_auto_sleep = true
            native_idle_timeout_seconds = 3600
            """);
        Assert.True(valid.Sandboxes.Agent37.NativeAutoSleep);
        Assert.Equal(3600, valid.Sandboxes.Agent37.NativeIdleTimeoutSeconds);
    }

    [Theory]
    [InlineData("github/app-key", true)]
    [InlineData("agent37.api_key", true)]
    [InlineData("netbird-pat", true)]
    [InlineData("dns-token", true)]
    [InlineData("vault-valid-ref-1", true)]
    [InlineData("a", true)]
    [InlineData("a/b_c.d-e/1", true)]
    [InlineData("", false)]
    [InlineData("a\n", false)]
    [InlineData(".", false)]
    [InlineData("..", false)]
    [InlineData(".a", false)]
    [InlineData("a.", false)]
    [InlineData("/a", false)]
    [InlineData("a/", false)]
    [InlineData("a//b", false)]
    [InlineData("a/../b", false)]
    [InlineData("a/..", false)]
    [InlineData("../a", false)]
    [InlineData("a/./b", false)]
    [InlineData("a/.", false)]
    [InlineData("./a", false)]
    [InlineData("a/.b", false)]
    [InlineData("a/b.", false)]
    [InlineData("a..b", false)]
    public void IsSecretReference_ValidatesStrictSegmentSyntax(string value, bool expected)
    {
        Assert.Equal(expected, NoeConfigValidator.IsSecretReference(value));
    }

    [Fact]
    public void Validation_QuorumAcceptsThreeVoters()
    {
        var config = ParseValid("""
            [authority]
            mode = "quorum"
            voters = ["homelab", "laptop", "nas"]
            """);
        Assert.Equal(NoeAuthorityMode.Quorum, config.Authority.Mode);
    }

    [Fact]
    public void AdminPolicy_EmptyProtectedPathsNeedAllowEmpty()
    {
        var errors = ParseErrors("[policy]\nprotected_paths = []\n");
        Assert.Contains(errors, e => e.Path == "policy.protected_paths");

        var optedOut = ParseValid("[policy]\nprotected_paths = []\nallow_empty = true\n");
        Assert.True(optedOut.Policy.AllowEmpty);
        Assert.Empty(optedOut.Policy.ProtectedPaths);
    }

    [Fact]
    public void ConfigException_ListsEveryError()
    {
        var result = Loader().Parse("[web.sse]\ntoken_flush_ms = 5\nbadge_flush_ms = 5\n");
        var ex = Assert.Throws<NoeConfigException>(result.GetValidConfigOrThrow);
        Assert.Equal(2, ex.Errors.Count);
        Assert.Contains("web.sse.token_flush_ms", ex.Message, StringComparison.Ordinal);
        Assert.Contains("web.sse.badge_flush_ms", ex.Message, StringComparison.Ordinal);
    }

    // ---- .noe/policy.toml ------------------------------------------------------------------------

    [Fact]
    public void PolicyFile_Section24Sample()
    {
        var result = NoePolicyFileParser.Parse(SamplePolicyToml);

        Assert.True(result.IsValid, string.Join(Environment.NewLine, result.Errors));
        var policy = result.Policy!;
        Assert.Equal(NoeMergeMethod.Squash, policy.Merge.Method);
        Assert.Equal(["build", "test", "lint"], policy.Merge.RequiredChecks);
        Assert.Equal(new NoePolicyExternalCheck("ci / test", "github-actions"), Assert.Single(policy.Merge.ExternalChecks));
        Assert.Contains("infra/**", policy.Merge.ProtectedPaths);
        Assert.Equal(["dotnet", "test", "-c", "Release", "--no-build"], policy.Checks["test"].Command);
        Assert.Equal(30, policy.Checks["lint"].TimeoutMinutes);
        Assert.Equal(NoeTrustGroup.Private, policy.TrustGroup);
        Assert.Equal(2, policy.Agents.MaxReturns["review->coding"]);
        Assert.Equal(3, policy.Agents.MaxReturns["gates->coding"]);
    }

    [Theory]
    [InlineData("schema = 2\nallow_empty = true\n")]
    [InlineData("schema = 2\n[merge]\nallow_empty = true\n")]
    [InlineData("schema = 2\n[merge.protected_paths]\npaths = []\nallow_empty = true\n")]
    [InlineData("schema = 2\n[merge.protected_paths]\nallow_empty = false\n")]
    public void PolicyFile_RejectsAllowEmptyFromRepository(string toml)
    {
        var result = NoePolicyFileParser.Parse(toml);

        Assert.False(result.IsValid);
        Assert.Null(result.Policy);
        Assert.Contains(result.Errors, e => e.Path.EndsWith("allow_empty", StringComparison.Ordinal) && e.Message.Contains("admin-only", StringComparison.Ordinal));
    }

    [Fact]
    public void PolicyFile_RepositoryCanOnlyAddProtectedPaths()
    {
        var policy = NoePolicyFileParser.Parse("schema = 2\n[merge.protected_paths]\npaths = [\"infra/**\"]\n").GetValidPolicyOrThrow();

        var admin = new NoeAdminPolicyConfig { ProtectedPaths = ["deploy/**"] };
        var effective = policy.EffectiveProtectedPaths(admin);
        Assert.Contains("deploy/**", effective);
        Assert.Contains("infra/**", effective);
        Assert.All(NoeAdminPolicyConfig.DefaultProtectedPaths, p => Assert.Contains(p, effective));

        var optedOut = policy.EffectiveProtectedPaths(new NoeAdminPolicyConfig { ProtectedPaths = [], AllowEmpty = true });
        Assert.Equal(["infra/**"], optedOut);
    }

    [Fact]
    public void PolicyFile_StrictValidation()
    {
        var result = NoePolicyFileParser.Parse("""
            schema = 2
            [merge]
            required_checks = ["build"]
            auto_merg = true
            [handlers]
            granted_capabilities = ["emit:pr.opened", "root.access"]
            outbound_allowlist = [{ id = "status", url = "http://status.example.com/" }]
            [merge.protected_paths]
            paths = ["/etc/**"]
            """);

        Assert.False(result.IsValid);
        Assert.Contains(result.Errors, e => e.Path == "merge.auto_merg");
        Assert.Contains(result.Errors, e => e.Path == "merge.required_checks" && e.Message.Contains("[checks.build]", StringComparison.Ordinal));
        Assert.Contains(result.Errors, e => e.Path == "handlers.granted_capabilities[0]");
        Assert.Contains(result.Errors, e => e.Path == "handlers.granted_capabilities[1]");
        Assert.Contains(result.Errors, e => e.Path == "handlers.outbound_allowlist[0].url");
        Assert.Contains(result.Errors, e => e.Path == "merge.protected_paths.paths[0]");

        var missingSchema = NoePolicyFileParser.Parse("[trust]\ngroup = \"public\"\n");
        Assert.Contains(missingSchema.Errors, e => e.Path == "schema");
    }

    // ---- host builder --------------------------------------------------------------------------

    private NoeConfig HostConfig(string home) => ParseValid($"""
        [node]
        name = "test-node"
        data_dir = "{home.Replace("\\", "\\\\", StringComparison.Ordinal)}"
        shutdown_timeout_seconds = 5
        [web]
        private_listen = "http://127.0.0.1:0"
        public_listen = "http://127.0.0.1:0"
        """);

    [Theory]
    [InlineData(true, HttpStatusCode.OK)]
    [InlineData(false, HttpStatusCode.MisdirectedRequest)]
    public async Task HostBuilder_TrustsForwardedOriginOnlyForConfiguredProxies(bool trust, HttpStatusCode expected)
    {
        var config = HostConfig(Path.Combine(_root, "proxy"));
        config.Web.PublicListen = "";
        config.Web.PublicBaseUrl = "https://noe.example";
        if (!trust)
            config.Web.TrustedProxies.Clear();
        await using var app = NoeHostBuilder.CreateWebApplication([], config, services => services.AddNoeIdentitySessions());
        app.UseNoeHostGuards();
        app.MapPost("/auth/login", (HttpContext context) => Results.Text(context.Request.Scheme));
        await app.StartAsync(Ct);
        try
        {
            var address = Assert.Single(app.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses);
            using var http = new HttpClient();
            http.DefaultRequestHeaders.Add("X-Forwarded-Host", "noe.example");
            http.DefaultRequestHeaders.Add("X-Forwarded-Proto", "https");
            http.DefaultRequestHeaders.Add("X-Forwarded-For", "192.0.2.1");
            http.DefaultRequestHeaders.Add("Origin", "https://noe.example");
            http.DefaultRequestHeaders.Add("X-Noe-Csrf", "1");
            using var response = await http.PostAsync(address + "/auth/login", null, Ct);
            Assert.Equal(expected, response.StatusCode);
            if (trust)
                Assert.Equal("https", await response.Content.ReadAsStringAsync(Ct));
        }
        finally
        {
            await app.StopAsync(Ct);
        }
    }

    [Fact]
    public async Task HostBuilder_ServesReadyzOnPrivateListenerOnly_AndCapsWebhookBodies()
    {
        var home = Path.Combine(_root, "host-home");
        var config = HostConfig(home);
        await using var app = NoeHostBuilder.CreateWebApplication([], config);
        app.MapPost("/hooks/github", (HttpContext context) =>
            Results.Text(context.Features.Get<IHttpMaxRequestBodySizeFeature>()?.MaxRequestBodySize?.ToString(System.Globalization.CultureInfo.InvariantCulture) ?? "none"));

        await app.StartAsync(Ct);
        try
        {
            var addresses = app.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.ToList();
            Assert.Equal(2, addresses.Count);
            using var http = new HttpClient();

            var statuses = new Dictionary<string, HttpStatusCode>();
            foreach (var address in addresses)
            {
                using var response = await http.GetAsync(address + NoeHostBuilder.ReadinessPath, Ct);
                statuses[address] = response.StatusCode;
            }

            var privateAddress = Assert.Single(statuses, s => s.Value == HttpStatusCode.OK).Key;
            var publicAddress = Assert.Single(statuses, s => s.Value == HttpStatusCode.NotFound).Key;

            var ready = await http.GetStringAsync(privateAddress + NoeHostBuilder.ReadinessPath, Ct);
            Assert.Contains("\"stage\":\"ready\"", ready, StringComparison.Ordinal);
            Assert.Contains("\"node\":\"test-node\"", ready, StringComparison.Ordinal);

            using (var live = await http.GetAsync(privateAddress + NoeHostBuilder.LivenessPath, Ct))
            {
                Assert.Equal(HttpStatusCode.OK, live.StatusCode);
            }

            // Agent 37 reserves /health; Noe never serves it.
            using (var health = await http.GetAsync(privateAddress + "/health", Ct))
            {
                Assert.Equal(HttpStatusCode.NotFound, health.StatusCode);
            }

            // Webhooks only on the public listener, with the 25 MB GitHub cap.
            foreach (var hookPath in new[] { "/hooks/github", "/Hooks/github", "/HOOKS/github" })
            {
                using var hooksOnPrivate = await http.PostAsync(privateAddress + hookPath, new StringContent("{}"), Ct);
                Assert.Equal(HttpStatusCode.NotFound, hooksOnPrivate.StatusCode);
            }

            using (var hooksOnPublic = await http.PostAsync(publicAddress + "/hooks/github", new StringContent("{}"), Ct))
            {
                Assert.Equal(HttpStatusCode.OK, hooksOnPublic.StatusCode);
                Assert.Equal((25L * 1024 * 1024).ToString(System.Globalization.CultureInfo.InvariantCulture), await hooksOnPublic.Content.ReadAsStringAsync(Ct));
            }

            // Public allowlist stays strict (Ordinal) and fail-closed on non-canonical casing.
            using (var wrongCaseOnPublic = await http.PostAsync(publicAddress + "/Hooks/github", new StringContent("{}"), Ct))
            {
                Assert.Equal(HttpStatusCode.NotFound, wrongCaseOnPublic.StatusCode);
            }

            Assert.True(File.Exists(Path.Combine(home, "noe.lock")));
            Assert.True(Directory.Exists(Path.Combine(home, "journals")));
        }
        finally
        {
            await app.StopAsync(Ct);
        }

        Assert.Equal(NoeLifecycleStage.Stopped, app.Services.GetRequiredService<NoeReadiness>().Stage);
    }

    [Fact]
    public async Task HostBuilder_SecondProcessOnSameHomeFailsToStart()
    {
        var home = Path.Combine(_root, "locked-home");
        await using var first = NoeHostBuilder.CreateWebApplication([], HostConfig(home));
        await first.StartAsync(Ct);
        try
        {
            await using var second = NoeHostBuilder.CreateWebApplication([], HostConfig(home));
            var ex = await Assert.ThrowsAsync<InvalidOperationException>(() => second.StartAsync(Ct));
            Assert.Contains("noe.lock", ex.Message, StringComparison.Ordinal);
        }
        finally
        {
            await first.StopAsync(Ct);
        }
    }

    [Fact]
    public async Task HostBuilder_RunsShutdownHooksAndRegistersModules()
    {
        await using var app = NoeHostBuilder.CreateWebApplication([], HostConfig(Path.Combine(_root, "hook-home")), services =>
        {
            services.AddSingleton<RecordingHook>();
            services.AddSingleton<INoeShutdownHook>(sp => sp.GetRequiredService<RecordingHook>());
        });

        var hook = app.Services.GetRequiredService<RecordingHook>();
        Assert.Null(hook.StageWhenCalled);
        await app.StartAsync(Ct);
        Assert.Equal(NoeLifecycleStage.Ready, app.Services.GetRequiredService<NoeReadiness>().Stage);
        await app.StopAsync(Ct);

        Assert.Equal(NoeLifecycleStage.Draining, hook.StageWhenCalled);
    }

    [Fact]
    public void HostBuilder_RejectsInvalidConfig()
    {
        var config = HostConfig(Path.Combine(_root, "bad-home"));
        config.Web.PrivateListen = "http://127.0.0.1:8443";
        config.Web.PublicListen = "http://127.0.0.1:8443";

        var ex = Assert.Throws<NoeConfigException>(() => NoeHostBuilder.CreateWebApplication([], config));
        Assert.Contains(ex.Errors, e => e.Path == "web.public_listen");
    }

    [Fact]
    public void HostBuilder_TelemetryFilterExcludesNoePathsCaseInsensitively()
    {
        var config = HostConfig(Path.Combine(_root, "otel-home"));
        config.Telemetry.Enabled = true;
        var app = NoeHostBuilder.CreateWebApplication([], config);

        var filter = app.Services.GetRequiredService<IOptions<AspNetCoreTraceInstrumentationOptions>>().Value.Filter;
        Assert.NotNull(filter);

        Assert.False(filter(ContextForPath("/_noe/livez")));
        Assert.False(filter(ContextForPath("/_NOE/readyz")));
        Assert.False(filter(ContextForPath("/_Noe/livez")));
        Assert.True(filter(ContextForPath("/_noex/livez")));
        Assert.True(filter(ContextForPath("/threads/123")));

        static DefaultHttpContext ContextForPath(string path)
        {
            var ctx = new DefaultHttpContext();
            ctx.Request.Path = path;
            return ctx;
        }
    }

    private sealed class RecordingHook(NoeReadiness readiness) : INoeShutdownHook
    {
        public NoeLifecycleStage? StageWhenCalled { get; private set; }

        public ValueTask OnShutdownAsync(CancellationToken cancellationToken)
        {
            StageWhenCalled = readiness.Stage;
            return ValueTask.CompletedTask;
        }
    }
}
