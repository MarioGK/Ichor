using System.Runtime.InteropServices;
using NeoAstra;

namespace Noe.Desktop;

/// <summary>
/// Explicit main-thread <c>NeoAstra 1.15.1</c> WebView runner.
/// Does NOT use <c>NeoAstra.Hosting</c> (which is Windows-only for UI thread ownership).
/// </summary>
public static class DesktopShellRunner
{
    public static int Run(DesktopShellOptions options, BootstrapTarget target)
    {
        ArgumentNullException.ThrowIfNull(options);
        ArgumentNullException.ThrowIfNull(target);

        var userDataRoot = options.ResolveUserDataRoot();

        if (DesktopRuntimeDiagnostics.IsHeadlessLinux())
        {
            Console.Error.WriteLine(
                "Noe Desktop requires a graphical display (DISPLAY or WAYLAND_DISPLAY is unset). " +
                "Run with --self-check in headless environments, or see docs/desktop-shell.md.");
            return 2;
        }

        EnsureUserDataDirectory(userDataRoot);

        // Ignore SIGHUP on Unix so terminal hangup does not terminate the desktop shell.
        using var sighupRegistration = OperatingSystem.IsWindows()
            ? null
            : PosixSignalRegistration.Create(PosixSignal.SIGHUP, ctx => ctx.Cancel = true);

        try
        {
            return NeoApplication.Run(
                new NeoApplicationOptions
                {
                    ApplicationName = DesktopShellOptions.WindowTitle,
                    ShutdownMode = NeoApplicationShutdownMode.OnMainWindowClosed,
                },
                app => StartAsync(app, options, target, userDataRoot));
        }
        catch (NeoAstraNativeLibraryException ex)
        {
            Console.Error.WriteLine(DesktopRuntimeDiagnostics.FormatNativeLibraryLoadFailure(ex));
            return 3;
        }
        catch (NeoAstraException ex) when (ex.Code == NeoErrorCode.RuntimeUnavailable)
        {
            Console.Error.WriteLine(DesktopRuntimeDiagnostics.FormatRuntimeUnavailableMessage(ex));
            return 4;
        }
        catch (NeoAstraException ex)
        {
            Console.Error.WriteLine($"Noe Desktop failed ({ex.Domain}/{ex.Code}, native {ex.NativeCode}): {ex.Message}");
            return 1;
        }
    }

    private static async ValueTask StartAsync(
        NeoApplication app,
        DesktopShellOptions options,
        BootstrapTarget target,
        string userDataRoot)
    {
        var window = app.CreateWindow(new NeoWindowOptions
        {
            Label = "main",
            Title = DesktopShellOptions.WindowTitle,
            Width = DesktopShellOptions.DefaultWindowWidth,
            Height = DesktopShellOptions.DefaultWindowHeight,
            MinimumClientSize = new NeoSize(DesktopShellOptions.MinimumWindowWidth, DesktopShellOptions.MinimumWindowHeight),
            BackgroundColor = new NeoColor(0, 0, 0, 255), // D22 OLED true black before first paint
            IsVisible = false,
            StartupLocation = NeoWindowStartupLocation.Center,
        });

        await ApplyDarkTitleBarBestEffortAsync(window).ConfigureAwait(true);

        // Explicit empty CustomSchemes: no app:// scheme, direct loopback HTTP or explicit remote HTTPS only.
        var environmentOptions = new NeoEnvironmentOptions
        {
            UserDataRoot = userDataRoot,
            IsPrivate = false, // Reuse the profile and its persistent cookies across launches.
            CustomSchemes = [],
        };

        NeoEnvironment environment;
        try
        {
            environment = await app.CreateEnvironmentAsync(environmentOptions).ConfigureAwait(true);
        }
        catch (NeoAstraException ex) when (ex.Code == NeoErrorCode.RuntimeUnavailable)
        {
            Console.Error.WriteLine(DesktopRuntimeDiagnostics.FormatRuntimeUnavailableMessage(ex));
            app.Shutdown(4);
            return;
        }

        var features = NeoBrowserFeatures.ApplicationShell();
        features.DevTools = options.DevTools;
        features.ContextMenus = true;
        features.HistoryNavigation = true; // SSR + history.pushState navigation

        var view = await environment.CreateWebViewAsync(
            NeoAstraHost.FillWindow(window),
            new NeoAstraOptions
            {
                ViewLabel = "main",
                BridgePolicy = NeoBridgePolicy.Disabled, // Zero JS bridge exposure
                BrowserFeatures = features,
            }).ConfigureAwait(true);

        view.NavigationRequested = req =>
        {
            var action = DesktopNavigationPolicy.EvaluateNavigation(target.Origin, req.Uri, req.IsUserInitiated);
            return ValueTask.FromResult(DesktopNavigationPolicy.ToNeoNavigationDecision(action));
        };

        view.NewWindowRequested = req =>
        {
            var action = DesktopNavigationPolicy.EvaluateNewWindow(target.Origin, req.TargetUri, req.IsUserInitiated);
            return ValueTask.FromResult(DesktopNavigationPolicy.ToNeoNewWindowDecision(action));
        };

        view.ExternalOpenCompleted += (_, args) =>
        {
            if (args.Status != NeoExternalOpenStatus.Opened)
            {
                Console.Error.WriteLine(
                    $"External link open {args.Status} (native {args.NativeCode}): {BootstrapTarget.RedactUriForLog(args.Uri)}");
            }
        };

        view.ProcessFailed += (_, args) =>
        {
            Console.Error.WriteLine(
                $"WebView process failure: kind={args.Kind}, crash={args.IsCrash}, recovery={args.RecoveryAction}, native={args.NativeCode}");
        };

        var firstLoad = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        view.NavigationCompleted += (_, _) => firstLoad.TrySetResult();

        // Astra M21: never log NavigationUri (it may contain #c=<one-use-credential>).
        await view.NavigateAsync(target.NavigationUri).ConfigureAwait(true);
        await Task.WhenAny(firstLoad.Task, Task.Delay(TimeSpan.FromSeconds(2))).ConfigureAwait(true);

        window.Show();
        app.NotifyReady();
    }

    private static async ValueTask ApplyDarkTitleBarBestEffortAsync(NeoWindow window)
    {
        try
        {
            await using var polish = new NeoAstra.Desktop.WindowState.NeoWindowPolishService();
            await polish.SetTitleBarThemeAsync(window, NeoAstra.Desktop.WindowState.NeoWindowTitleBarTheme.Dark)
                .ConfigureAwait(true);
        }
        catch (NeoAstraException)
        {
            // Dark title-bar theming is unavailable on GTK4/Wayland; BackgroundColor still prevents white flash.
        }
    }

    private static void EnsureUserDataDirectory(string userDataRoot)
    {
        if (OperatingSystem.IsWindows())
        {
            Directory.CreateDirectory(userDataRoot);
        }
        else
        {
            const UnixFileMode ownerOnly = UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute;
            Directory.CreateDirectory(userDataRoot, ownerOnly);

            try
            {
                var info = new DirectoryInfo(userDataRoot);
                var attributes = info.Attributes;
                if (info.LinkTarget is null
                    && (attributes == (FileAttributes)(-1) || (attributes & FileAttributes.ReparsePoint) == 0)
                    && File.GetUnixFileMode(userDataRoot) != ownerOnly)
                {
                    File.SetUnixFileMode(userDataRoot, ownerOnly);
                }
            }
            catch (Exception ex) when (ex is UnauthorizedAccessException or IOException)
            {
                // Directory may not be owned/writable by this user; leave existing mode untouched.
            }
        }
    }
}
