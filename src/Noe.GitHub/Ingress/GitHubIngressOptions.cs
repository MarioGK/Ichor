using System.Collections.Frozen;
using Microsoft.AspNetCore.Http;
using Noe.Primitives;

namespace Noe.GitHub.Ingress;

/// <summary>How one-shot reconciliation repairs a delivery that is missing from <c>inbox_receipts</c>.</summary>
public enum GitHubReconcileMode
{
    /// <summary>Ask GitHub to redeliver. The redelivery arrives signed through <c>POST /hooks/github</c>.</summary>
    Redeliver,

    /// <summary>Fetch the payload through the authenticated App API and ingest it through the same receipt guard.</summary>
    FetchAndIngest,
}

/// <summary>Project and workspace a repository's events belong to.</summary>
public sealed record GitHubRepositoryBinding(ProjectId ProjectId, WorkspaceId WorkspaceId);

/// <summary>Webhook ingress settings (§16.1, Astra H21/B03). Call <see cref="Validate"/> before use.</summary>
public sealed class GitHubIngressOptions
{
    /// <summary>GitHub delivers webhook bodies of up to 25 MB.</summary>
    public const long DefaultMaxBodyBytes = 25L * 1024 * 1024;

    public const string ProviderName = "github";

    public static IReadOnlyList<string> DefaultAllowedEvents { get; } =
    [
        "pull_request", "pull_request_review", "issue_comment", "check_run", "check_suite", "status", "push", "merge_group", "ping",
    ];

    /// <summary>Hard cap on the streamed body. Exceeding it returns 413 mid-stream without reading further.</summary>
    public long MaxBodyBytes { get; set; } = DefaultMaxBodyBytes;

    /// <summary>Bodies up to this size stay in a bounded memory buffer; larger ones spill to a staging file.</summary>
    public int InlineThresholdBytes { get; set; } = 256 * 1024;

    /// <summary>Size of the pooled read buffer used to stream the body through the hashes.</summary>
    public int ReadChunkBytes { get; set; } = 64 * 1024;

    /// <summary>Largest single JSON token normalization buffers before it stops extracting fields.</summary>
    public int MaxJsonTokenBytes { get; set; } = 4 * 1024 * 1024;

    /// <summary>Longest accepted string field (comment and review bodies, titles) in the normalized event.</summary>
    public int MaxCapturedStringChars { get; set; } = 65_536;

    public int MaxDeliveryIdLength { get; set; } = 128;

    /// <summary>
    /// Root of the content-addressed payload store and its staging directory, created owner-only (0700). Defaults to
    /// <c>$NOE_HOME/github-payloads</c>; with <c>NOE_HOME</c> unset it must be configured. Never a shared temp directory.
    /// </summary>
    public string PayloadDirectory { get; set; } = DefaultPayloadDirectory();

    /// <summary>
    /// A signed body seen again under a different delivery ID within this window is a replay and is deduplicated
    /// against the original receipt. <see cref="TimeSpan.Zero"/> disables the check.
    /// </summary>
    public TimeSpan PayloadReplayWindow { get; set; } = TimeSpan.FromDays(7);

    /// <summary>Webhook HMAC secrets. The first is current; later entries are accepted during rotation overlap.</summary>
    public List<string> WebhookSecrets { get; set; } = [];

    /// <summary>Event names accepted at the door. Anything else is refused with 400 before the body is read.</summary>
    public HashSet<string> AllowedEvents { get; set; } = new(DefaultAllowedEvents, StringComparer.Ordinal);

    /// <summary>Stored webhook payload blob retention. Expired unreferenced payloads are purged after this window while dedupe receipts remain for <see cref="ReceiptRetention"/>.</summary>
    public TimeSpan PayloadRetention { get; set; } = TimeSpan.FromDays(7);

    /// <summary>Receipt and dedupe retention. Must exceed GitHub's 3-day redelivery window and the 7-day payload retention.</summary>
    public TimeSpan ReceiptRetention { get; set; } = TimeSpan.FromDays(35);

    /// <summary>Bot logins whose <c>&lt;!-- noe:</c> markers and commit trailers are trusted (the App's own bot user).</summary>
    public HashSet<string> TrustedBotLogins { get; set; } = new(StringComparer.OrdinalIgnoreCase);

    /// <summary>Logins allowed to answer remote prompts regardless of repository permission.</summary>
    public HashSet<string> CollaboratorAllowlist { get; set; } = new(StringComparer.OrdinalIgnoreCase);

    /// <summary>The App's numeric ID. Check runs from this App carry trusted <c>external_id</c> effect markers.</summary>
    public long? AppId { get; set; }

    /// <summary>Repository full name (<c>owner/repo</c>, case-insensitive) to project binding.</summary>
    public Dictionary<string, GitHubRepositoryBinding> RepositoryBindings { get; set; } = new(StringComparer.OrdinalIgnoreCase);

    /// <summary>Project used for events from unbound repositories. Such events are stored and routed as ignore.</summary>
    public string UnboundProjectId { get; set; } = "unbound";

    public string DefaultWorkspaceId { get; set; } = "default";

    /// <summary>When set, the endpoint answers 404 unless <see cref="IsPublicListener"/> confirms the public webhook listener.</summary>
    public bool RequirePublicListener { get; set; }

    /// <summary>Host-supplied listener check, e.g. <c>ctx =&gt; ctx.GetNoeListener() == NoeListenerKind.PublicWebhook</c>.</summary>
    public Func<HttpContext, bool>? IsPublicListener { get; set; }

    /// <summary>Reconciliation looks back this far. GitHub keeps redeliverable deliveries for 3 days.</summary>
    public TimeSpan ReconcileWindow { get; set; } = TimeSpan.FromDays(3);

    public int ReconcileMaxPages { get; set; } = 10;

    public int ReconcileMaxActions { get; set; } = 200;

    public GitHubReconcileMode ReconcileMode { get; set; } = GitHubReconcileMode.Redeliver;

    /// <summary>Run one reconciliation pass after host start. It never repeats on a timer.</summary>
    public bool ReconcileOnStartup { get; set; } = true;

    internal FrozenSet<string> AllowedEventSet { get; private set; } = FrozenSet<string>.Empty;

    public GitHubIngressOptions Validate()
    {
        if (MaxBodyBytes < 1024 || MaxBodyBytes > DefaultMaxBodyBytes)
            throw new ArgumentOutOfRangeException(nameof(MaxBodyBytes), MaxBodyBytes, "MaxBodyBytes must be between 1 KiB and 25 MiB.");
        if (InlineThresholdBytes < 1024 || InlineThresholdBytes > 16 * 1024 * 1024)
            throw new ArgumentOutOfRangeException(nameof(InlineThresholdBytes), InlineThresholdBytes, "InlineThresholdBytes must be between 1 KiB and 16 MiB.");
        if (ReadChunkBytes < 1024 || ReadChunkBytes > 1024 * 1024)
            throw new ArgumentOutOfRangeException(nameof(ReadChunkBytes), ReadChunkBytes, "ReadChunkBytes must be between 1 KiB and 1 MiB.");
        if (MaxJsonTokenBytes < 64 * 1024)
            throw new ArgumentOutOfRangeException(nameof(MaxJsonTokenBytes), MaxJsonTokenBytes, "MaxJsonTokenBytes must be at least 64 KiB.");
        if (MaxCapturedStringChars < 256)
            throw new ArgumentOutOfRangeException(nameof(MaxCapturedStringChars), MaxCapturedStringChars, "MaxCapturedStringChars must be at least 256.");
        if (MaxDeliveryIdLength is < 16 or > 256)
            throw new ArgumentOutOfRangeException(nameof(MaxDeliveryIdLength), MaxDeliveryIdLength, "MaxDeliveryIdLength must be between 16 and 256.");
        if (ReceiptRetention < TimeSpan.FromDays(30))
            throw new ArgumentOutOfRangeException(nameof(ReceiptRetention), ReceiptRetention, "Dedupe receipts must be kept for at least 30 days.");
        if (PayloadRetention <= TimeSpan.Zero || PayloadRetention > ReceiptRetention)
            throw new ArgumentOutOfRangeException(nameof(PayloadRetention), PayloadRetention, "PayloadRetention must be positive and at most ReceiptRetention.");
        if (ReconcileWindow <= TimeSpan.Zero || ReconcileWindow > TimeSpan.FromDays(30))
            throw new ArgumentOutOfRangeException(nameof(ReconcileWindow), ReconcileWindow, "ReconcileWindow must be positive and at most 30 days.");
        if (ReconcileMaxPages is < 1 or > 100)
            throw new ArgumentOutOfRangeException(nameof(ReconcileMaxPages), ReconcileMaxPages, "ReconcileMaxPages must be between 1 and 100.");
        if (ReconcileMaxActions is < 1 or > 10_000)
            throw new ArgumentOutOfRangeException(nameof(ReconcileMaxActions), ReconcileMaxActions, "ReconcileMaxActions must be between 1 and 10000.");
        if (PayloadReplayWindow < TimeSpan.Zero || PayloadReplayWindow > ReceiptRetention)
            throw new ArgumentOutOfRangeException(nameof(PayloadReplayWindow), PayloadReplayWindow, "PayloadReplayWindow must be between 0 and ReceiptRetention.");
        RequirePrivatePayloadDirectory(PayloadDirectory);
        if (!IdTextIsOpaque(UnboundProjectId) || !IdTextIsOpaque(DefaultWorkspaceId))
            throw new ArgumentException("UnboundProjectId and DefaultWorkspaceId must be valid identifiers.");
        foreach (var name in AllowedEvents)
        {
            if (!GitHubWebhookHeaders.IsWellFormedEventName(name))
                throw new ArgumentException($"Allowed event '{name}' is not a valid GitHub event name.", nameof(AllowedEvents));
        }

        AllowedEventSet = AllowedEvents.ToFrozenSet(StringComparer.Ordinal);
        return this;
    }

    internal bool TryResolveBinding(string? repositoryFullName, out GitHubRepositoryBinding binding)
    {
        if (repositoryFullName is not null && RepositoryBindings.TryGetValue(repositoryFullName, out var found))
        {
            binding = found;
            return true;
        }

        binding = new GitHubRepositoryBinding(new ProjectId(UnboundProjectId), new WorkspaceId(DefaultWorkspaceId));
        return false;
    }

    private static bool IdTextIsOpaque(string? value) => ProjectId.TryParse(value, out _);

    /// <summary><c>$NOE_HOME/github-payloads</c>, or empty when <c>NOE_HOME</c> is unset.</summary>
    public static string DefaultPayloadDirectory() =>
        Environment.GetEnvironmentVariable("NOE_HOME") is { Length: > 0 } home && !string.IsNullOrWhiteSpace(home)
            ? Path.Combine(home, "github-payloads")
            : string.Empty;

    /// <summary>Refuses an unset payload directory or the bare system temp directory (T15-L3).</summary>
    internal static string RequirePrivatePayloadDirectory(string? directory)
    {
        if (string.IsNullOrWhiteSpace(directory))
            throw new InvalidOperationException(
                "The GitHub payload directory is not configured. Set GitHubIngressOptions.PayloadDirectory or NOE_HOME.");
        var full = Path.TrimEndingDirectorySeparator(Path.GetFullPath(directory));
        var temp = Path.TrimEndingDirectorySeparator(Path.GetFullPath(Path.GetTempPath()));
        var comparison = OperatingSystem.IsWindows() || OperatingSystem.IsMacOS() ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal;
        if (string.Equals(full, temp, comparison) || string.Equals(full, Path.TrimEndingDirectorySeparator(Path.GetPathRoot(full) ?? string.Empty), comparison))
            throw new InvalidOperationException("The GitHub payload directory must be a dedicated directory, not the temp or root directory.");
        return full;
    }
}

/// <summary>GitHub App REST/GraphQL client settings.</summary>
public sealed class GitHubAppClientOptions
{
    public const string ApiVersion = "2022-11-28";

    /// <summary>REST base, e.g. <c>https://api.github.com</c> or <c>https://ghe.example.com/api/v3</c>. Must be https.</summary>
    public Uri ApiBase { get; set; } = new("https://api.github.com");

    /// <summary>Optional GraphQL endpoint; derived from <see cref="ApiBase"/> when null.</summary>
    public Uri? GraphQlEndpoint { get; set; }

    /// <summary>App ID or client ID used as the JWT issuer.</summary>
    public string? AppId { get; set; }

    /// <summary>Fixed installation. When null the installation is resolved per repository and cached.</summary>
    public long? InstallationId { get; set; }

    /// <summary>App JWT lifetime counted from the backdated <c>iat</c>. GitHub caps it at 10 minutes.</summary>
    public TimeSpan JwtLifetime { get; set; } = TimeSpan.FromMinutes(10);

    /// <summary><c>iat</c> backdate absorbing clock skew.</summary>
    public TimeSpan JwtClockSkew { get; set; } = TimeSpan.FromSeconds(60);

    /// <summary>Installation tokens are refreshed when they expire within this margin.</summary>
    public TimeSpan TokenRefreshMargin { get; set; } = TimeSpan.FromMinutes(5);

    public string UserAgent { get; set; } = "noe-github-app";

    /// <summary>Largest response body read into memory for ordinary API calls.</summary>
    public long MaxResponseBytes { get; set; } = 8L * 1024 * 1024;

    /// <summary>Largest response body for hook delivery detail reads, which embed a webhook payload.</summary>
    public long MaxDeliveryResponseBytes { get; set; } = 64L * 1024 * 1024;

    public int MaxPages { get; set; } = 10;

    /// <summary>Repository names (without owner) every installation token is narrowed to by default. Empty: not narrowed.</summary>
    public List<string> InstallationTokenRepositories { get; set; } = [];

    /// <summary>Repository IDs every installation token is narrowed to by default. Empty: not narrowed.</summary>
    public List<long> InstallationTokenRepositoryIds { get; set; } = [];

    /// <summary>Permissions (name to read/write/admin) every installation token is narrowed to by default. Empty: not narrowed.</summary>
    public Dictionary<string, string> InstallationTokenPermissions { get; set; } = new(StringComparer.Ordinal);

    internal GitHubInstallationTokenScope DefaultTokenScope { get; private set; } = GitHubInstallationTokenScope.Unrestricted;

    public GitHubAppClientOptions Validate()
    {
        ArgumentNullException.ThrowIfNull(ApiBase);
        if (!ApiBase.IsAbsoluteUri || ApiBase.Scheme != Uri.UriSchemeHttps)
            throw new ArgumentException("ApiBase must be an absolute https URI.", nameof(ApiBase));
        if (GraphQlEndpoint is { } graphQl && (!graphQl.IsAbsoluteUri || graphQl.Scheme != Uri.UriSchemeHttps))
            throw new ArgumentException("GraphQlEndpoint must be an absolute https URI.", nameof(GraphQlEndpoint));
        if (JwtLifetime <= TimeSpan.FromMinutes(1) || JwtLifetime > TimeSpan.FromMinutes(10))
            throw new ArgumentOutOfRangeException(nameof(JwtLifetime), JwtLifetime, "JwtLifetime must be above 1 minute and at most 10 minutes.");
        if (JwtClockSkew < TimeSpan.Zero || JwtClockSkew > TimeSpan.FromMinutes(2))
            throw new ArgumentOutOfRangeException(nameof(JwtClockSkew), JwtClockSkew, "JwtClockSkew must be between 0 and 2 minutes.");
        if (TokenRefreshMargin < TimeSpan.Zero || TokenRefreshMargin > TimeSpan.FromMinutes(30))
            throw new ArgumentOutOfRangeException(nameof(TokenRefreshMargin), TokenRefreshMargin, "TokenRefreshMargin must be between 0 and 30 minutes.");
        if (MaxResponseBytes < 64 * 1024 || MaxDeliveryResponseBytes < MaxResponseBytes)
            throw new ArgumentOutOfRangeException(nameof(MaxResponseBytes), "Response limits are too small.");
        if (MaxPages is < 1 or > 100)
            throw new ArgumentOutOfRangeException(nameof(MaxPages), MaxPages, "MaxPages must be between 1 and 100.");
        ArgumentException.ThrowIfNullOrWhiteSpace(UserAgent);
        DefaultTokenScope = new GitHubInstallationTokenScope(
            InstallationTokenRepositories, InstallationTokenRepositoryIds, InstallationTokenPermissions);
        return this;
    }

    internal Uri ResolveGraphQlEndpoint()
    {
        if (GraphQlEndpoint is { } explicitEndpoint)
            return explicitEndpoint;
        var text = ApiBase.AbsoluteUri.TrimEnd('/');
        return text.EndsWith("/api/v3", StringComparison.OrdinalIgnoreCase)
            ? new Uri(text[..^"/v3".Length] + "/graphql")
            : new Uri(text + "/graphql");
    }
}
