using Noe.Primitives;

namespace Noe.Contracts.Sandboxes;

/// <summary>
/// Verified Agent 37 platform invariants, pricing constants, and Noe sandbox lifecycle defaults (§10, §24.1).
/// </summary>
public static class SandboxDefaults
{
    public const string WorkspaceMetadataKey = "workspace_id";

    public const string DefaultApiBase = "https://api.agent37.com/v1";
    public const int DefaultGuestPort = 18420;
    public const string GuestLivezPath = "/_noe/livez";
    public const string GuestReadyzPath = "/_noe/readyz";
    public const string GuestBootstrapPath = "/_noe/bootstrap";

    public static IReadOnlyList<int> ReservedGuestPorts { get; } = [22022, 22023, 3737, 7681];

    // Agent 37 auto-sleep / auto-wake / auto-delete contract (§10.2)
    public const bool NativeAutoSleep = true;
    public const int NativeIdleTimeoutSeconds = 3600;
    public const bool NativeAutoWake = false;
    public static int? NativeAutoDeleteSeconds => null;

    // Disk limits (§10.2)
    public const int PlatformDefaultDiskGb = 12;
    public const int DefaultDiskGb = 40;
    public const int VmMaxDiskGb = 100;

    // Pricing constants (§10.2, §10.10): disk and snapshots are $0.08/GB-mo.
    public const decimal DiskUsdPerGbMonth = 0.08m;
    public const decimal SnapshotUsdPerGbMonth = 0.08m;
    public const decimal DefaultPoolComputeUsdPerMonth = 14.40m;
    public const decimal BillingHoursPerMonth = 720m;

    // Lifecycle & budget defaults (§10.4–§10.10, §24.1)
    public const int DefaultIdleSleepMinutes = 12;
    public const int DefaultIdleDeleteDays = 10;
    public const int MinIdleDeleteDays = 7;
    public const int MaxIdleDeleteDays = 14;
    public const int DefaultHeartbeatMinutesWhileHeld = 10;
    public const int MaxConcurrentTemplateBuilds = 10;
    public const decimal DefaultMonthlyBudgetUsd = 60m;
    public const int DefaultSoftCapPercent = 80;
    public const int DefaultDispatchCapPercent = 100;

    // Placement admission thresholds (§10.9)
    public const int MaxTurnsPerVCpu = 2;
    public const int MaxMemoryUtilizationPercent = 80;
    public const int MinFreeDiskGiB = 4;

    // Golden image size limits (§10.7)
    public const int ImageSizeWarningGb = 12;
    public const int ImageSizeHardCapGb = 15;
    public const int WritableOsLayerCapGb = 10;

    public static TimeSpan IdempotencyWindow { get; } = TimeSpan.FromHours(24);
    public static TimeSpan PreWakeComposerFocusDelay { get; } = TimeSpan.FromMilliseconds(1500);
    public static TimeSpan ClaudeWarmCacheLeadTime { get; } = TimeSpan.FromMinutes(2);

    public static bool IsReservedGuestPort(int port) => port is 22022 or 22023 or 3737 or 7681;

    public static bool IsValidGuestPath(string? path)
    {
        if (string.IsNullOrWhiteSpace(path) || !path.StartsWith('/') || path.StartsWith("//", StringComparison.Ordinal))
            return false;

        if (path.IndexOfAny(['\0', '\\']) >= 0)
            return false;

        int queryOrFragment = path.IndexOfAny(['?', '#']);
        string pathOnly = queryOrFragment >= 0 ? path[..queryOrFragment] : path;
        if (pathOnly.Length == 0 || !pathOnly.StartsWith('/'))
            return false;

        string collapsedPath = CollapseSlashes(pathOnly);
        string normalized = collapsedPath.TrimEnd('/');
        if (string.Equals(normalized, "/health", StringComparison.OrdinalIgnoreCase))
            return false;

        if (!IsSafeNormalizedPath(pathOnly))
            return false;

        string candidateUri = queryOrFragment >= 0 ? $"{collapsedPath}{path[queryOrFragment..]}" : collapsedPath;
        if (!Uri.TryCreate($"https://localhost{candidateUri}", UriKind.Absolute, out Uri? parsed))
            return false;

        if (!string.Equals(parsed.AbsolutePath, pathOnly, StringComparison.Ordinal) &&
            !IsSafeNormalizedPath(parsed.AbsolutePath))
        {
            return false;
        }

        return true;
    }

    private static bool IsSafeNormalizedPath(string rawPath)
    {
        const int MaxUnescapePasses = 16;
        string unescaped = rawPath;
        bool stabilized = false;
        for (int pass = 0; pass < MaxUnescapePasses; pass++)
        {
            string next = Uri.UnescapeDataString(unescaped);
            if (string.Equals(next, unescaped, StringComparison.Ordinal))
            {
                stabilized = true;
                break;
            }

            unescaped = next;
        }

        if (!stabilized)
            return false;

        if (!unescaped.StartsWith('/') ||
            unescaped.StartsWith("//", StringComparison.Ordinal) ||
            unescaped.IndexOfAny(['\0', '\\', '?', '#']) >= 0)
        {
            return false;
        }

        string collapsedUnescaped = CollapseSlashes(unescaped);
        if (!Uri.TryCreate($"https://localhost{collapsedUnescaped}", UriKind.Absolute, out Uri? norm))
            return false;

        string uriPath = CollapseSlashes(norm.AbsolutePath).TrimEnd('/');
        if (string.Equals(uriPath, "/health", StringComparison.OrdinalIgnoreCase))
            return false;

        return true;
    }

    private static string CollapseSlashes(string path)
    {
        if (!path.Contains("//", StringComparison.Ordinal))
            return path;

        var chars = new char[path.Length];
        int length = 0;
        bool prevSlash = false;
        for (int i = 0; i < path.Length; i++)
        {
            char c = path[i];
            if (c == '/')
            {
                if (prevSlash)
                    continue;
                prevSlash = true;
            }
            else
            {
                prevSlash = false;
            }

            chars[length++] = c;
        }

        return new string(chars, 0, length);
    }

    public static string FormatCreateIdempotencyKey(IntentKey intentKey)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(intentKey.Value);
        return $"sbx-create-{intentKey.Value}";
    }
}

/// <summary>
/// Configuration corresponding to <c>[sandboxes.agent37]</c> in <c>noe.toml</c> (§24.1).
/// </summary>
public sealed record Agent37ProviderOptions(
    string ApiBase = SandboxDefaults.DefaultApiBase,
    int GuestPort = SandboxDefaults.DefaultGuestPort,
    bool NativeAutoSleep = SandboxDefaults.NativeAutoSleep,
    int NativeIdleTimeoutSeconds = SandboxDefaults.NativeIdleTimeoutSeconds,
    bool NativeAutoWake = SandboxDefaults.NativeAutoWake,
    int? NativeAutoDeleteSeconds = null,
    int IdleSleepMinutes = SandboxDefaults.DefaultIdleSleepMinutes,
    int IdleDeleteDays = SandboxDefaults.DefaultIdleDeleteDays,
    int HeartbeatMinutesWhileHeld = SandboxDefaults.DefaultHeartbeatMinutesWhileHeld,
    decimal MonthlyBudgetUsd = SandboxDefaults.DefaultMonthlyBudgetUsd,
    int SoftCapPercent = SandboxDefaults.DefaultSoftCapPercent)
{
    public NoeResult<Agent37ProviderOptions> Validate()
    {
        if (!Uri.TryCreate(ApiBase, UriKind.Absolute, out var uri) ||
            !string.Equals(uri.Scheme, Uri.UriSchemeHttps, StringComparison.OrdinalIgnoreCase))
        {
            return NoeResult<Agent37ProviderOptions>.Failure(
                NoeErrorCode.ValidationFailed, "Agent 37 api_base must be an absolute HTTPS URI.");
        }

        if (GuestPort is < 1 or > 65535 || SandboxDefaults.IsReservedGuestPort(GuestPort))
        {
            return NoeResult<Agent37ProviderOptions>.Failure(
                NoeErrorCode.ValidationFailed, $"Guest port {GuestPort} is invalid or reserved by Agent 37.");
        }

        if (!NativeAutoSleep)
        {
            return NoeResult<Agent37ProviderOptions>.Failure(
                NoeErrorCode.ValidationFailed, "native_auto_sleep must remain true.");
        }

        if (NativeAutoWake)
        {
            return NoeResult<Agent37ProviderOptions>.Failure(
                NoeErrorCode.ValidationFailed, "native_auto_wake must remain false; waking is always explicit.");
        }

        if (NativeAutoDeleteSeconds is not null)
        {
            return NoeResult<Agent37ProviderOptions>.Failure(
                NoeErrorCode.ValidationFailed, "auto_delete_seconds must be null; deletion requires evacuation and a verified receipt.");
        }

        if (NativeIdleTimeoutSeconds < SandboxDefaults.NativeIdleTimeoutSeconds)
        {
            return NoeResult<Agent37ProviderOptions>.Failure(
                NoeErrorCode.ValidationFailed,
                $"native_idle_timeout_seconds must be at least {SandboxDefaults.NativeIdleTimeoutSeconds}.");
        }

        if (IdleSleepMinutes <= 0)
        {
            return NoeResult<Agent37ProviderOptions>.Failure(
                NoeErrorCode.ValidationFailed, "idle_sleep_minutes must be positive.");
        }

        if (IdleDeleteDays is < SandboxDefaults.MinIdleDeleteDays or > SandboxDefaults.MaxIdleDeleteDays)
        {
            return NoeResult<Agent37ProviderOptions>.Failure(
                NoeErrorCode.ValidationFailed,
                $"idle_delete_days must be between {SandboxDefaults.MinIdleDeleteDays} and {SandboxDefaults.MaxIdleDeleteDays}.");
        }

        if (HeartbeatMinutesWhileHeld <= 0)
        {
            return NoeResult<Agent37ProviderOptions>.Failure(
                NoeErrorCode.ValidationFailed, "heartbeat_minutes_while_held must be positive.");
        }

        if (MonthlyBudgetUsd <= 0m)
        {
            return NoeResult<Agent37ProviderOptions>.Failure(
                NoeErrorCode.ValidationFailed, "monthly_budget_usd must be positive.");
        }

        if (SoftCapPercent is < 1 or > 100)
        {
            return NoeResult<Agent37ProviderOptions>.Failure(
                NoeErrorCode.ValidationFailed, "soft_cap_pct must be between 1 and 100.");
        }

        return NoeResult<Agent37ProviderOptions>.Success(this);
    }
}
