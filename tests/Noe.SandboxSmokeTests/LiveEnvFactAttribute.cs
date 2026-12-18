namespace Noe.SandboxSmokeTests;

/// <summary>
/// Opt-in xUnit <see cref="FactAttribute"/> for live Agent 37 and NetBird cloud smoke tests (plan §25, T12).
/// Reports tests honestly as <c>Skipped</c> whenever the explicit opt-in guard, required credential
/// environment variables, or optional <c>netbird</c> CLI binary are missing.
/// </summary>
[AttributeUsage(AttributeTargets.Method, AllowMultiple = false)]
public sealed class LiveEnvFactAttribute : FactAttribute
{
    public const string LiveSmokeOptInEnvVar = "NOE_RUN_LIVE_SMOKE";
    public const string LiveSnapshotSmokeOptInEnvVar = "NOE_RUN_LIVE_SNAPSHOT_SMOKE";
    public const string Agent37ApiKeyEnvVar = "AGENT37_API_KEY";
    public const string Agent37BaseUrlEnvVar = "NOE_AGENT37_BASE_URL";
    public const string Agent37RegionEnvVar = "AGENT37_REGION";
    public const string Agent37TemplateEnvVar = "NOE_AGENT37_TEMPLATE";
    public const string NetBirdApiTokenEnvVar = "NETBIRD_API_TOKEN";
    public const string NetBirdApiUrlEnvVar = "NETBIRD_API_URL";
    public const string NetBirdAutoGroupsEnvVar = "NETBIRD_AUTO_GROUPS";
    public const string NetBirdCliPathEnvVar = "NETBIRD_CLI_PATH";

    private readonly string[] _requiredEnvVars;
    private bool _requireLiveOptIn = true;
    private bool _requireSnapshotOptIn;
    private bool _requireNetBirdCli;

    public LiveEnvFactAttribute(params string[] requiredEnvVars)
    {
        _requiredEnvVars = requiredEnvVars ?? [];
        RefreshSkip();
    }

    public IReadOnlyList<string> RequiredEnvVars => _requiredEnvVars;

    /// <summary>
    /// When true (default), requires <c>NOE_RUN_LIVE_SMOKE=1</c> in addition to <see cref="RequiredEnvVars"/>.
    /// </summary>
    public bool RequireLiveOptIn
    {
        get => _requireLiveOptIn;
        set
        {
            _requireLiveOptIn = value;
            RefreshSkip();
        }
    }

    /// <summary>
    /// When true, additionally requires <c>NOE_RUN_LIVE_SNAPSHOT_SMOKE=1</c> for snapshot capture tests.
    /// </summary>
    public bool RequireSnapshotOptIn
    {
        get => _requireSnapshotOptIn;
        set
        {
            _requireSnapshotOptIn = value;
            RefreshSkip();
        }
    }

    /// <summary>
    /// When true, additionally verifies that the <c>netbird</c> CLI executable is available on <c>PATH</c>
    /// (or at <c>NETBIRD_CLI_PATH</c>).
    /// </summary>
    public bool RequireNetBirdCli
    {
        get => _requireNetBirdCli;
        set
        {
            _requireNetBirdCli = value;
            RefreshSkip();
        }
    }

    public static string? EvaluateSkipReason(
        IEnumerable<string>? requiredEnvVars,
        bool requireLiveOptIn = true,
        bool requireSnapshotOptIn = false,
        bool requireNetBirdCli = false,
        Func<string, string?>? getEnvironmentVariable = null,
        Func<bool>? isNetBirdCliAvailable = null)
    {
        Func<string, string?> getEnv = getEnvironmentVariable ?? Environment.GetEnvironmentVariable;
        var missing = new List<string>();
        var seen = new HashSet<string>(StringComparer.Ordinal);

        if (requireLiveOptIn)
        {
            seen.Add(LiveSmokeOptInEnvVar);
            if (!IsOptInEnabled(getEnv(LiveSmokeOptInEnvVar)))
                missing.Add($"{LiveSmokeOptInEnvVar}=1");
        }

        if (requireSnapshotOptIn)
        {
            seen.Add(LiveSnapshotSmokeOptInEnvVar);
            if (!IsOptInEnabled(getEnv(LiveSnapshotSmokeOptInEnvVar)))
                missing.Add($"{LiveSnapshotSmokeOptInEnvVar}=1");
        }

        if (requiredEnvVars is not null)
        {
            foreach (string rawName in requiredEnvVars)
            {
                if (string.IsNullOrWhiteSpace(rawName))
                    continue;

                string name = rawName.Trim();
                if (!seen.Add(name))
                    continue;

                string? value = getEnv(name);
                if (IsOptInFlagName(name))
                {
                    if (!IsOptInEnabled(value))
                        missing.Add($"{name}=1");
                }
                else if (string.IsNullOrWhiteSpace(value))
                {
                    missing.Add(name);
                }
            }
        }

        bool missingCli = requireNetBirdCli &&
            !(isNetBirdCliAvailable ?? (() => IsNetBirdCliAvailable(getEnv)))();

        if (missing.Count > 0 && missingCli)
        {
            return $"Skipped live cloud smoke test: missing env var(s): {string.Join(", ", missing)}; required 'netbird' CLI not found on PATH.";
        }

        if (missing.Count > 0)
        {
            return $"Skipped live cloud smoke test: missing env var(s): {string.Join(", ", missing)}";
        }

        if (missingCli)
        {
            return "Skipped live cloud smoke test: required 'netbird' CLI not found on PATH.";
        }

        return null;
    }

    public static bool IsNetBirdCliAvailable(Func<string, string?>? getEnvironmentVariable = null)
    {
        Func<string, string?> getEnv = getEnvironmentVariable ?? Environment.GetEnvironmentVariable;

        string? explicitPath = getEnv(NetBirdCliPathEnvVar);
        if (!string.IsNullOrWhiteSpace(explicitPath))
            return File.Exists(explicitPath.Trim());

        string? pathValue = getEnv("PATH");
        if (string.IsNullOrWhiteSpace(pathValue))
            return false;

        string[] candidateNames = OperatingSystem.IsWindows()
            ? ["netbird.exe", "netbird.cmd", "netbird"]
            : ["netbird"];

        foreach (string rawDir in pathValue.Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries))
        {
            string dir = rawDir.Trim().Trim('"');
            if (string.IsNullOrWhiteSpace(dir))
                continue;

            foreach (string fileName in candidateNames)
            {
                try
                {
                    if (File.Exists(Path.Combine(dir, fileName)))
                        return true;
                }
                catch (Exception)
                {
                    // Ignore malformed PATH entries during test discovery.
                }
            }
        }

        return false;
    }

    private void RefreshSkip()
    {
        Skip = EvaluateSkipReason(
            _requiredEnvVars,
            _requireLiveOptIn,
            _requireSnapshotOptIn,
            _requireNetBirdCli);
    }

    private static bool IsOptInFlagName(string envVarName) =>
        string.Equals(envVarName, LiveSmokeOptInEnvVar, StringComparison.Ordinal) ||
        string.Equals(envVarName, LiveSnapshotSmokeOptInEnvVar, StringComparison.Ordinal);

    private static bool IsOptInEnabled(string? value) =>
        string.Equals(value?.Trim(), "1", StringComparison.Ordinal);
}
