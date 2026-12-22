namespace Noe.Host.Config;

/// <summary>
/// Strongly typed node configuration, read from <c>noe.toml</c> (§24.1).
/// Every property has a working default; <see cref="NoeConfigLoader"/> overlays the file and the
/// <c>NOE_*</c> environment overrides, then <see cref="NoeConfigValidator"/> checks the result.
/// </summary>
public sealed class NoeConfig
{
    public NoeNodeConfig Node { get; set; } = new();

    public NoeAuthorityConfig Authority { get; set; } = new();

    public NoeWebConfig Web { get; set; } = new();

    public NoeStorageConfig Storage { get; set; } = new();

    public NoeMeshConfig Mesh { get; set; } = new();

    public NoeSandboxesConfig Sandboxes { get; set; } = new();

    public NoeProvidersConfig Providers { get; set; } = new();

    public NoeAdminPolicyConfig Policy { get; set; } = new();

    public NoeGitHubConfig GitHub { get; set; } = new();

    public NoeEventsConfig Events { get; set; } = new();

    public NoePushConfig Push { get; set; } = new();

    public NoeShareConfig Share { get; set; } = new();

    public NoeWorkspacesConfig Workspaces { get; set; } = new();

    public NoeTelemetryConfig Telemetry { get; set; } = new();
}

/// <summary><c>[node]</c></summary>
public sealed class NoeNodeConfig
{
    public NoeNodeRole Role { get; set; } = NoeNodeRole.Anchor;

    /// <summary>Peer name: a DNS label (lowercase letters, digits, '-', at most 63 characters).</summary>
    public string Name { get; set; } = DefaultNodeName();

    /// <summary>Absolute data directory. The loader resolves it from <c>NOE_HOME</c>, the file, or <c>~/.noe</c>.</summary>
    public string DataDir { get; set; } = string.Empty;

    /// <summary>How long graceful shutdown waits for hosted services and open requests.</summary>
    public int ShutdownTimeoutSeconds { get; set; } = 30;

    /// <summary>How often the running host looks for work that nobody runs any more.</summary>
    public int RecoveryIntervalSeconds { get; set; } = 30;

    /// <summary>How long an agent waits for the server with the project's files before another server continues from the copy.</summary>
    public int ServerPatienceSeconds { get; set; } = 120;

    internal static string DefaultNodeName()
    {
        var chars = Environment.MachineName.ToLowerInvariant()
            .Select(c => char.IsAsciiLetterOrDigit(c) ? c : '-')
            .ToArray();
        var name = new string(chars).Trim('-');
        if (name.Length > 63)
        {
            name = name[..63].TrimEnd('-');
        }

        return name.Length == 0 ? "noe" : name;
    }
}

/// <summary><c>[authority]</c></summary>
public sealed class NoeAuthorityConfig
{
    public NoeAuthorityMode Mode { get; set; } = NoeAuthorityMode.Anchor;

    /// <summary>Quorum mode only: exactly 3 or 5 coordinator-eligible peer names.</summary>
    public List<string> Voters { get; set; } = [];

    public bool RecoverRequiresStepUp { get; set; } = true;
}

/// <summary><c>[web]</c>: the private UI listener and the public webhook listener are always separate.</summary>
public sealed class NoeWebConfig
{
    public const string DefaultPrivateListen = "https://0.0.0.0:8443";
    public const string DefaultPublicListen = "https://0.0.0.0:9443";
    public const int DefaultDesktopLoopbackPort = 18400;

    /// <summary>UI, SSE, commands, uploads and PTY. Reachable from mesh source ranges only.</summary>
    public string PrivateListen { get; set; } = DefaultPrivateListen;

    /// <summary>
    /// <c>/hooks/*</c> (and <c>/s/*</c> when <c>share.public_route</c> is on). Empty disables the listener.
    /// <see langword="null"/> means "role default": enabled on anchors, disabled elsewhere.
    /// </summary>
    public string? PublicListen { get; set; }

    public List<string> TrustedProxies { get; set; } = ["127.0.0.1", "::1"];

    public List<string> AllowedHosts { get; set; } = [];

    public string? PublicBaseUrl { get; set; }

    public string? PrivateHostname { get; set; }

    public string? PublicHostname { get; set; }

    public NoeHttpProtocols Protocols { get; set; } = NoeHttpProtocols.Http1AndHttp2;

    /// <summary>Loopback HTTP/1.1 port for the desktop shell. <see langword="null"/> = role default (18400 on desktops, off elsewhere); 0 disables.</summary>
    public int? LoopbackPort { get; set; }

    public NoeCertificateConfig Certificate { get; set; } = new();

    public NoeTheme ThemeDefault { get; set; } = NoeTheme.Oled;

    /// <summary>Largest request body on the private listener (attachment uploads stream through it).</summary>
    public long MaxRequestBodyBytes { get; set; } = 64L * 1024 * 1024;

    /// <summary>Compress responses (never <c>text/event-stream</c>).</summary>
    public bool ResponseCompression { get; set; } = true;

    public NoeSseConfig Sse { get; set; } = new();
}

/// <summary><c>web.certificate</c> inline table.</summary>
public sealed class NoeCertificateConfig
{
    public NoeCertificateSource Source { get; set; } = NoeCertificateSource.KestrelDefault;

    /// <summary><c>file</c>: PKCS#12 (<c>.pfx</c>/<c>.p12</c>) or PEM certificate path.</summary>
    public string? Path { get; set; }

    /// <summary><c>file</c> with a PEM certificate: the private key path.</summary>
    public string? KeyPath { get; set; }

    /// <summary><c>acme-dns01</c>: DNS provider, e.g. <c>cloudflare</c>.</summary>
    public string? Provider { get; set; }

    /// <summary><c>acme-dns01</c>: vault reference to the DNS API token (never the token itself).</summary>
    public string? TokenSecret { get; set; }
}

/// <summary><c>[web.sse]</c></summary>
public sealed class NoeSseConfig
{
    public int KeepaliveSeconds { get; set; } = 15;

    public int TokenFlushMs { get; set; } = 40;

    public int BadgeFlushMs { get; set; } = 500;

    public int ReplayCursorTtlSeconds { get; set; } = 600;

    public int MaxLagEvents { get; set; } = 10_000;

    public long MaxLagBytes { get; set; } = 4 * 1024 * 1024;

    public int FlushTimeoutSeconds { get; set; } = 10;
}

/// <summary><c>[storage]</c>: tuning for <c>noe.db</c> and <c>noe-stream.db</c>.</summary>
public sealed class NoeStorageConfig
{
    public NoeSqliteSynchronous NoeDbSynchronous { get; set; } = NoeSqliteSynchronous.Full;

    public NoeSqliteSynchronous StreamDbSynchronous { get; set; } = NoeSqliteSynchronous.Normal;

    public int StreamRetentionRows { get; set; } = 100_000;

    public int StreamRetentionHours { get; set; } = 24;

    public int WriterMaxBatch { get; set; } = 256;

    public int WriterMaxBatchDelayMs { get; set; } = 2;

    public int WriterMaxBatchBytes { get; set; } = 1024 * 1024;

    public int CacheSizeMb { get; set; } = 64;

    public int MmapSizeMb { get; set; } = 256;

    public int JournalSizeLimitMb { get; set; } = 128;
}

/// <summary><c>[mesh]</c>: NetBird by default.</summary>
public sealed class NoeMeshConfig
{
    public const string DefaultNetBirdManagementUrl = "https://api.netbird.io";

    public NoeMeshProvider Provider { get; set; } = NoeMeshProvider.NetBird;

    public NoeMeshDeployment Deployment { get; set; } = NoeMeshDeployment.CloudByop;

    public string ManagementUrl { get; set; } = DefaultNetBirdManagementUrl;

    /// <summary>Vault reference (admin replicas only), never the token itself.</summary>
    public string? AdminTokenSecret { get; set; }

    public NoeSandboxTransport SandboxTransport { get; set; } = NoeSandboxTransport.Netstack;
}

/// <summary><c>[sandboxes]</c></summary>
public sealed class NoeSandboxesConfig
{
    public NoeAgent37Config Agent37 { get; set; } = new();

    public List<NoeSandboxPoolConfig> Pools { get; set; } = [];
}

/// <summary><c>[sandboxes.agent37]</c>: lifecycle, sleep/delete and budget.</summary>
public sealed class NoeAgent37Config
{
    /// <summary>Guest ports Agent 37 reserves; Noe never listens on them.</summary>
    public static readonly IReadOnlySet<int> ReservedGuestPorts = new HashSet<int> { 22022, 22023, 3737, 7681 };

    public string ApiBase { get; set; } = "https://api.agent37.com/v1";

    public int GuestPort { get; set; } = 18420;

    public bool NativeAutoSleep { get; set; } = true;

    /// <summary>Safety net only; Noe sleeps sandboxes itself after <see cref="IdleSleepMinutes"/>.</summary>
    public int NativeIdleTimeoutSeconds { get; set; } = 3600;

    /// <summary>Must stay <see langword="false"/>: sandboxes wake only through an explicit <c>POST /start</c>.</summary>
    public bool NativeAutoWake { get; set; }

    /// <summary>Must stay <see langword="false"/>: sent as <c>auto_delete_seconds: null</c>; deletion needs a verified receipt.</summary>
    public bool NativeAutoDelete { get; set; }

    public int IdleSleepMinutes { get; set; } = 12;

    public int IdleDeleteDays { get; set; } = 10;

    public int HeartbeatMinutesWhileHeld { get; set; } = 10;

    public decimal MonthlyBudgetUsd { get; set; } = 60m;

    public int SoftCapPct { get; set; } = 80;
}

/// <summary><c>[[sandboxes.pools]]</c></summary>
public sealed class NoeSandboxPoolConfig
{
    public string Name { get; set; } = string.Empty;

    public NoeSandboxRuntimeType RuntimeType { get; set; } = NoeSandboxRuntimeType.Default;

    public string Region { get; set; } = "us";

    /// <summary><c>{vcpu}x{memoryGb}</c>, e.g. <c>4x16</c>.</summary>
    public string Shape { get; set; } = "4x16";

    /// <summary>Requested explicitly (the platform default is 12 GB); at most 100.</summary>
    public int DiskGb { get; set; } = 40;

    public List<NoeTrustGroup> TrustGroups { get; set; } = [NoeTrustGroup.Private];
}

/// <summary><c>[providers]</c></summary>
public sealed class NoeProvidersConfig
{
    /// <summary><c>[providers.accounts.&lt;name&gt;]</c> quota slices, keyed by account name.</summary>
    public Dictionary<string, NoeProviderAccountConfig> Accounts { get; set; } = new(StringComparer.Ordinal);

    public NoeFlashConfig Flash { get; set; } = new();
}

/// <summary><c>[providers.accounts.&lt;name&gt;]</c></summary>
public sealed class NoeProviderAccountConfig
{
    public int? Rpm { get; set; }

    public long? Tpm { get; set; }

    public int? MaxConcurrency { get; set; }
}

/// <summary><c>[providers.flash]</c>: Flash routing and peak-hour handling (§15.4).</summary>
public sealed class NoeFlashConfig
{
    public string DefaultProfile { get; set; } = "flash-default";

    public string CodeProfile { get; set; } = "flash-code";

    /// <summary>Route <see cref="CodeProfile"/> to its peak override during <see cref="PeakWindowsUtc"/>.</summary>
    public bool PeakOverride { get; set; } = true;

    /// <summary>UTC windows as <c>HH:mm-HH:mm</c>; a window may wrap past midnight.</summary>
    public List<string> PeakWindowsUtc { get; set; } = [];

    public bool AdaptivePriming { get; set; } = true;
}

/// <summary>
/// <c>[policy]</c>: admin settings for trusted policy (§7.4). This lives in node config, never in the
/// repository, which is why <see cref="AllowEmpty"/> is accepted here and rejected by <see cref="NoePolicyFileParser"/>.
/// </summary>
public sealed class NoeAdminPolicyConfig
{
    public static readonly IReadOnlyList<string> DefaultProtectedPaths =
    [
        ".github/workflows/**",
        ".github/actions/**",
        ".github/dependabot.yml",
        "**/CODEOWNERS",
        ".noe/policy.toml",
        ".noe/events/**",
        ".noe/agents/**",
        ".noe/skills/**",
    ];

    public List<string> ProtectedPaths { get; set; } = [.. DefaultProtectedPaths];

    /// <summary>Owner opt-out of the default protected set. Admin-only.</summary>
    public bool AllowEmpty { get; set; }
}

/// <summary><c>[github]</c></summary>
public sealed class NoeGitHubConfig
{
    /// <summary>GitHub webhook deliveries can be up to 25 MB.</summary>
    public const long MaxWebhookBodyBytes = 25L * 1024 * 1024;

    public string ApiBase { get; set; } = "https://api.github.com";

    public long? AppId { get; set; }

    /// <summary>Vault reference to the App private key.</summary>
    public string? PrivateKeySecret { get; set; }

    /// <summary>Vault reference to the webhook HMAC secret.</summary>
    public string? WebhookSecret { get; set; }

    /// <summary>Request-body cap on the public webhook listener.</summary>
    public long WebhookMaxBodyBytes { get; set; } = MaxWebhookBodyBytes;
}

/// <summary><c>[events]</c></summary>
public sealed class NoeEventsConfig
{
    public int MaxRunsPerHour { get; set; } = 60;

    public int MaxRunsPerDay { get; set; } = 500;

    public int CoalesceMaxDelaySeconds { get; set; } = 120;

    public int AutoDisableAfterFailures { get; set; } = 10;

    /// <summary>
    /// <c>untrusted_handlers_out_of_process</c>: reserved, not wired yet. No out-of-process worker exists, so every
    /// handler, untrusted ones included, runs in the host process under the Jint resource limits whatever this says.
    /// </summary>
    public bool UntrustedHandlersOutOfProcess { get; set; } = true;
}

/// <summary><c>[push]</c>: VAPID Web Push.</summary>
public sealed class NoePushConfig
{
    public int EscalationDelaySeconds { get; set; } = 180;

    /// <summary>VAPID subject: a <c>mailto:</c> or <c>https:</c> URI.</summary>
    public string? VapidSubject { get; set; }

    /// <summary>Vault reference to the VAPID private key.</summary>
    public string? VapidPrivateKeySecret { get; set; }
}

/// <summary><c>[share]</c></summary>
public sealed class NoeShareConfig
{
    /// <summary>Serve <c>/s/*</c> on the public listener.</summary>
    public bool PublicRoute { get; set; }

    public int DefaultExpiryDays { get; set; } = 14;
}

/// <summary><c>[workspaces]</c></summary>
public sealed class NoeWorkspacesConfig
{
    public bool DriveLearningRequiresOwnerApproval { get; set; } = true;
}

/// <summary><c>[telemetry]</c>: OpenTelemetry. Prompt content is never exported unless explicitly enabled.</summary>
public sealed class NoeTelemetryConfig
{
    public bool Enabled { get; set; } = true;

    public string ServiceName { get; set; } = "noe";

    /// <summary>OTLP collector base URI. Unset = instrument in-process without exporting.</summary>
    public string? OtlpEndpoint { get; set; }

    public NoeOtlpProtocol OtlpProtocol { get; set; } = NoeOtlpProtocol.Grpc;

    public double TraceSampleRatio { get; set; } = 1.0;

    public bool IncludePromptContent { get; set; }
}
