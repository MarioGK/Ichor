namespace Noe.E2E;

/// <summary>
/// Opt-in xUnit <see cref="FactAttribute"/> for real Playwright Chromium browser E2E tests.
/// Reports tests honestly as <c>Skipped</c> whenever <c>NOE_RUN_BROWSER_E2E=1</c> is unset
/// or no Chromium executable is already installed in <c>PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH</c>,
/// <c>PLAYWRIGHT_BROWSERS_PATH</c>, <c>$HOME/.cache/ms-playwright</c>, or <c>PATH</c>.
/// Never attempts to download browsers.
/// </summary>
[AttributeUsage(AttributeTargets.Method, AllowMultiple = false)]
public sealed class PlaywrightFactAttribute : FactAttribute
{
    public const string OptInEnvVar = "NOE_RUN_BROWSER_E2E";
    public const string BrowsersPathEnvVar = "PLAYWRIGHT_BROWSERS_PATH";
    public const string ChromiumExecutableEnvVar = "PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH";

    public const string DefaultSkipReason =
        "Playwright Chromium browser executable not installed in this environment (or NOE_RUN_BROWSER_E2E!=1).";

    public PlaywrightFactAttribute()
    {
        Skip = EvaluateSkipReason();
    }

    public static string? EvaluateSkipReason(
        Func<string, string?>? getEnvironmentVariable = null,
        Func<string?>? findChromiumExecutable = null)
    {
        Func<string, string?> getEnv = getEnvironmentVariable ?? Environment.GetEnvironmentVariable;
        if (!IsOptInEnabled(getEnv(OptInEnvVar)))
            return DefaultSkipReason;

        string? executable = (findChromiumExecutable ?? (() => FindChromiumExecutable(getEnv)))();
        if (string.IsNullOrWhiteSpace(executable))
            return DefaultSkipReason;

        return null;
    }

    /// <summary>
    /// Searches local paths for an already-installed Chromium executable without downloading anything.
    /// </summary>
    public static string? FindChromiumExecutable(Func<string, string?>? getEnvironmentVariable = null)
    {
        Func<string, string?> getEnv = getEnvironmentVariable ?? Environment.GetEnvironmentVariable;

        string? explicitPath = getEnv(ChromiumExecutableEnvVar)?.Trim();
        if (!string.IsNullOrWhiteSpace(explicitPath) && File.Exists(explicitPath))
            return explicitPath;

        string? browsersPath = getEnv(BrowsersPathEnvVar)?.Trim();
        if (!string.IsNullOrWhiteSpace(browsersPath) && !string.Equals(browsersPath, "0", StringComparison.Ordinal))
        {
            if (FindInPlaywrightCacheDir(browsersPath) is { } fromEnvCache)
                return fromEnvCache;
        }

        string? home = getEnv("HOME");
        if (string.IsNullOrWhiteSpace(home))
            home = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);

        if (!string.IsNullOrWhiteSpace(home))
        {
            string defaultCache = OperatingSystem.IsMacOS()
                ? Path.Combine(home, "Library", "Caches", "ms-playwright")
                : Path.Combine(home, ".cache", "ms-playwright");

            if (FindInPlaywrightCacheDir(defaultCache) is { } fromHomeCache)
                return fromHomeCache;
        }

        if (OperatingSystem.IsWindows())
        {
            string localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            if (!string.IsNullOrWhiteSpace(localAppData))
            {
                string winCache = Path.Combine(localAppData, "ms-playwright");
                if (FindInPlaywrightCacheDir(winCache) is { } fromWinCache)
                    return fromWinCache;
            }
        }

        return FindOnPath(getEnv);
    }

    internal static string? FindInPlaywrightCacheDir(string cacheRoot)
    {
        if (string.IsNullOrWhiteSpace(cacheRoot) || !Directory.Exists(cacheRoot))
            return null;

        try
        {
            IEnumerable<string> browserDirs = Directory
                .EnumerateDirectories(cacheRoot, "chromium*", SearchOption.TopDirectoryOnly)
                .OrderByDescending(static d => d, StringComparer.Ordinal);

            string[][] candidateRelativePaths =
            [
                ["chrome-linux64", "chrome"],
                ["chrome-linux", "chrome"],
                ["chrome-headless-shell-linux64", "chrome-headless-shell"],
                ["chrome-linux", "headless_shell"],
                ["chrome-mac", "Chromium.app", "Contents", "MacOS", "Chromium"],
                ["chrome-mac-arm64", "Chromium.app", "Contents", "MacOS", "Chromium"],
                ["chrome-win64", "chrome.exe"],
                ["chrome-win", "chrome.exe"],
            ];

            foreach (string browserDir in browserDirs)
            {
                foreach (string[] segments in candidateRelativePaths)
                {
                    string candidate = Path.Combine([browserDir, .. segments]);
                    if (File.Exists(candidate))
                        return candidate;
                }
            }
        }
        catch (Exception)
        {
            // Ignore unreadable cache directories during test discovery.
        }

        return null;
    }

    private static string? FindOnPath(Func<string, string?> getEnv)
    {
        string? pathValue = getEnv("PATH");
        if (string.IsNullOrWhiteSpace(pathValue))
            return null;

        string[] candidateNames = OperatingSystem.IsWindows()
            ? ["chromium.exe", "chrome.exe", "msedge.exe"]
            : ["chromium", "chromium-browser", "google-chrome", "google-chrome-stable"];

        foreach (string rawDir in pathValue.Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries))
        {
            string dir = rawDir.Trim().Trim('"');
            if (string.IsNullOrWhiteSpace(dir))
                continue;

            foreach (string fileName in candidateNames)
            {
                try
                {
                    string candidate = Path.Combine(dir, fileName);
                    if (File.Exists(candidate))
                        return candidate;
                }
                catch (Exception)
                {
                    // Ignore malformed PATH entries during test discovery.
                }
            }
        }

        return null;
    }

    private static bool IsOptInEnabled(string? value) =>
        string.Equals(value?.Trim(), "1", StringComparison.Ordinal);
}
