namespace Noe.Desktop;

/// <summary>
/// Validated command-line configuration for the thin <c>Noe.Desktop</c> WebView shell.
/// </summary>
public sealed record DesktopShellOptions
{
    public const int DefaultLoopbackPort = 18400;
    public const string BootstrapPath = "/auth/bootstrap";
    public const string BootstrapCodeEnvironmentVariable = "NOE_BOOTSTRAP_CODE";
    public const string HomeEnvironmentVariable = "NOE_HOME";
    public const string DefaultHomeDirectoryName = ".noe";
    public const string UserDataDirectoryName = "desktop-webview";

    public const string WindowTitle = "Noe";
    public const int DefaultWindowWidth = 1440;
    public const int DefaultWindowHeight = 900;
    public const int MinimumWindowWidth = 420;
    public const int MinimumWindowHeight = 600;
    public const string OledBackgroundHex = "#000000";

    public string? RawUrl { get; init; }
    public int? Port { get; init; }
    public string? BootstrapCodeFile { get; init; }
    public string? DataDirectory { get; init; }
    public bool AllowRemoteHttps { get; init; }
    public bool SaveUrl { get; init; }
    public bool ResetUrl { get; init; }
    public bool ConfigureOnly { get; init; }
    public bool DevTools { get; init; }
    public bool SelfCheck { get; init; }
    public bool ShowHelp { get; init; }

    /// <summary>Effective port when targeting default loopback (<see cref="DefaultLoopbackPort"/> if unset).</summary>
    public int EffectivePort => Port ?? DefaultLoopbackPort;

    /// <summary>
    /// Resolves the Noe home directory from <see cref="DataDirectory"/>, <c>NOE_HOME</c>, or <c>~/.noe</c>.
    /// </summary>
    public string ResolveHomeDirectory(Func<string, string?>? environment = null, string? userHome = null)
    {
        if (!string.IsNullOrWhiteSpace(DataDirectory))
        {
            userHome ??= Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
            return Path.GetFullPath(ExpandHome(DataDirectory.Trim(), userHome));
        }

        environment ??= Environment.GetEnvironmentVariable;
        userHome ??= Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        var fromEnv = environment(HomeEnvironmentVariable);
        if (!string.IsNullOrWhiteSpace(fromEnv))
        {
            return Path.GetFullPath(ExpandHome(fromEnv.Trim(), userHome));
        }

        return Path.GetFullPath(Path.Combine(userHome, DefaultHomeDirectoryName));
    }

    /// <summary>
    /// Resolves the persistent WebView profile root (<c>&lt;NOE_HOME&gt;/desktop-webview</c>)
    /// required so WebKitGTK 6.0 persists <c>HttpOnly; SameSite=Strict</c> cookies in <c>data/cookies.sqlite</c>.
    /// </summary>
    public string ResolveUserDataRoot(Func<string, string?>? environment = null, string? userHome = null) =>
        Path.Combine(ResolveHomeDirectory(environment, userHome), UserDataDirectoryName);

    /// <summary>
    /// Parses CLI arguments without touching the filesystem, environment, or secret contents.
    /// </summary>
    public static bool TryParse(
        IReadOnlyList<string> args,
        out DesktopShellOptions? options,
        out string? error)
    {
        ArgumentNullException.ThrowIfNull(args);

        string? rawUrl = null;
        int? port = null;
        string? bootstrapCodeFile = null;
        string? dataDirectory = null;
        var allowRemoteHttps = false;
        var saveUrl = false;
        var resetUrl = false;
        var configureOnly = false;
        var devTools = false;
        var selfCheck = false;
        var showHelp = false;

        for (var i = 0; i < args.Count; i++)
        {
            var arg = args[i];
            switch (arg)
            {
                case "-h":
                case "--help":
                    showHelp = true;
                    break;

                case "--self-check":
                    selfCheck = true;
                    break;

                case "--allow-remote-https":
                    allowRemoteHttps = true;
                    break;

                case "--save-url":
                    saveUrl = true;
                    break;

                case "--reset-url":
                    resetUrl = true;
                    break;

                case "--configure-only":
                    configureOnly = true;
                    break;

                case "--dev-tools":
                    devTools = true;
                    break;

                case "--url":
                    if (!TryReadValue(args, ref i, "--url", out rawUrl, out error))
                    {
                        options = null;
                        return false;
                    }

                    break;

                case "--port":
                    if (!TryReadValue(args, ref i, "--port", out var rawPort, out error))
                    {
                        options = null;
                        return false;
                    }

                    if (!int.TryParse(rawPort, System.Globalization.NumberStyles.None, System.Globalization.CultureInfo.InvariantCulture, out var parsedPort)
                        || parsedPort is < 1 or > 65535)
                    {
                        options = null;
                        error = $"Invalid --port value '{rawPort}'; expected an integer between 1 and 65535.";
                        return false;
                    }

                    port = parsedPort;
                    break;

                case "--bootstrap-code-file":
                    if (!TryReadValue(args, ref i, "--bootstrap-code-file", out bootstrapCodeFile, out error))
                    {
                        options = null;
                        return false;
                    }

                    break;

                case "--data-dir":
                    if (!TryReadValue(args, ref i, "--data-dir", out dataDirectory, out error))
                    {
                        options = null;
                        return false;
                    }

                    break;

                default:
                    if (arg.StartsWith("--url=", StringComparison.Ordinal))
                    {
                        rawUrl = arg["--url=".Length..];
                        if (string.IsNullOrWhiteSpace(rawUrl))
                        {
                            options = null;
                            error = "Option '--url=' requires a non-empty URI value.";
                            return false;
                        }
                    }
                    else if (arg.StartsWith("--port=", StringComparison.Ordinal))
                    {
                        var inlinePort = arg["--port=".Length..];
                        if (!int.TryParse(inlinePort, System.Globalization.NumberStyles.None, System.Globalization.CultureInfo.InvariantCulture, out var parsedInlinePort)
                            || parsedInlinePort is < 1 or > 65535)
                        {
                            options = null;
                            error = $"Invalid --port value '{inlinePort}'; expected an integer between 1 and 65535.";
                            return false;
                        }

                        port = parsedInlinePort;
                    }
                    else if (arg.StartsWith("--bootstrap-code-file=", StringComparison.Ordinal))
                    {
                        bootstrapCodeFile = arg["--bootstrap-code-file=".Length..];
                        if (string.IsNullOrWhiteSpace(bootstrapCodeFile))
                        {
                            options = null;
                            error = "Option '--bootstrap-code-file=' requires a non-empty path.";
                            return false;
                        }
                    }
                    else if (arg.StartsWith("--data-dir=", StringComparison.Ordinal))
                    {
                        dataDirectory = arg["--data-dir=".Length..];
                        if (string.IsNullOrWhiteSpace(dataDirectory))
                        {
                            options = null;
                            error = "Option '--data-dir=' requires a non-empty path.";
                            return false;
                        }
                    }
                    else
                    {
                        options = null;
                        error = $"Unknown option '{arg}'. Use --help for usage.";
                        return false;
                    }

                    break;
            }
        }

        if (rawUrl is not null && port is not null)
        {
            options = null;
            error = "Specify either --url or --port, not both.";
            return false;
        }

        if (resetUrl && (saveUrl || rawUrl is not null || port is not null))
        {
            options = null;
            error = "--reset-url cannot be combined with --save-url, --url or --port.";
            return false;
        }

        if (saveUrl && rawUrl is null)
        {
            options = null;
            error = "--save-url requires an explicit --url.";
            return false;
        }

        if (configureOnly && (!saveUrl && !resetUrl || selfCheck))
        {
            options = null;
            error = "--configure-only requires --save-url or --reset-url and cannot be combined with --self-check.";
            return false;
        }

        options = new DesktopShellOptions
        {
            RawUrl = rawUrl,
            Port = port,
            BootstrapCodeFile = bootstrapCodeFile,
            DataDirectory = dataDirectory,
            AllowRemoteHttps = allowRemoteHttps,
            SaveUrl = saveUrl,
            ResetUrl = resetUrl,
            ConfigureOnly = configureOnly,
            DevTools = devTools,
            SelfCheck = selfCheck,
            ShowHelp = showHelp,
        };
        error = null;
        return true;
    }

    public static string UsageText =>
        """
        noe-desktop — thin pure-C# NeoAstra WebView shell for Noe

        Usage:
          noe-desktop [options]

        Options:
          --port <1-65535>              Loopback Kestrel port (default: 18400).
          --url <uri>                   Explicit target URL (loopback only unless --allow-remote-https is set).
          --allow-remote-https          Allow a non-loopback https:// anchor URL (plain http:// is always rejected).
          --save-url                    Remember --url without credentials, query or fragment.
          --reset-url                   Forget the saved URL and use default loopback this launch.
          --configure-only              Exit after --save-url or --reset-url without opening a window.
          --bootstrap-code-file <path>  Read one-use bootstrap credential from file, zero it, and delete it.
          --data-dir <path>             Override NOE_HOME (default: $NOE_HOME or ~/.noe).
          --dev-tools                   Enable browser DevTools in the WebView.
          --self-check                  Run offline option, URL-guard, redaction, and runtime diagnostics.
          -h, --help                    Show this help message.

        Environment:
          NOE_URL                       Target when neither --url nor --port is set, before desktop.json.
          NOE_ALLOW_REMOTE_HTTPS        Set to 1 to allow a remote HTTPS NOE_URL.
          NOE_HOME                      Noe data directory (WebView profile stored in <NOE_HOME>/desktop-webview).
          NOE_BOOTSTRAP_CODE            One-use bootstrap credential (read once and immediately unset).
        """;

    /// <summary>
    /// Redacted summary safe for logs and diagnostics (strips URL fragments and query strings).
    /// </summary>
    public override string ToString()
    {
        var redactedUrl = RawUrl is null ? "<default>" : BootstrapTarget.RedactUriTextForLog(RawUrl);
        return $"DesktopShellOptions {{ Target = {redactedUrl}, Port = {EffectivePort}, HasBootstrapCodeFile = {BootstrapCodeFile is not null}, AllowRemoteHttps = {AllowRemoteHttps}, DevTools = {DevTools}, SelfCheck = {SelfCheck} }}";
    }

    private static bool TryReadValue(
        IReadOnlyList<string> args,
        ref int index,
        string optionName,
        out string? value,
        out string? error)
    {
        if (index + 1 >= args.Count || string.IsNullOrWhiteSpace(args[index + 1]))
        {
            value = null;
            error = $"Option '{optionName}' requires a non-empty value.";
            return false;
        }

        index++;
        value = args[index];
        error = null;
        return true;
    }

    private static string ExpandHome(string path, string userHome)
    {
        if (path == "~")
        {
            return userHome;
        }

        if (path.StartsWith("~/", StringComparison.Ordinal) || path.StartsWith("~\\", StringComparison.Ordinal))
        {
            return Path.Combine(userHome, path[2..]);
        }

        return path;
    }
}
