using System.Reflection;
using System.Runtime.InteropServices;
using NeoAstra;

namespace Noe.Desktop;

/// <summary>
/// Runtime environment inspection and user-friendly diagnostics for missing WebView2 / WebKitGTK runtimes.
/// </summary>
public static class DesktopRuntimeDiagnostics
{
    public const string WebView2DownloadUrl = "https://developer.microsoft.com/en-us/microsoft-edge/webview2/";

    /// <summary>
    /// Returns true when the current Linux environment appears to lack both X11 and Wayland displays.
    /// Always returns false on Windows and macOS.
    /// </summary>
    public static bool IsHeadlessLinux(Func<string, string?>? environment = null)
    {
        if (!OperatingSystem.IsLinux())
        {
            return false;
        }

        environment ??= Environment.GetEnvironmentVariable;
        return string.IsNullOrWhiteSpace(environment("DISPLAY"))
            && string.IsNullOrWhiteSpace(environment("WAYLAND_DISPLAY"));
    }

    /// <summary>Builds a concise user-facing error message for <see cref="NeoErrorCode.RuntimeUnavailable"/>.</summary>
    public static string FormatRuntimeUnavailableMessage(NeoAstraException ex)
    {
        ArgumentNullException.ThrowIfNull(ex);

        if (OperatingSystem.IsWindows())
        {
            return $"""
                Noe Desktop requires the Microsoft Edge WebView2 Evergreen Runtime, which is not installed or unavailable.
                Install WebView2 from: {WebView2DownloadUrl}
                Alternatively, open your Noe host URL directly in a browser.
                Details: {ex.Domain}/{ex.Code} (native {ex.NativeCode}) — {ex.Message}
                """;
        }

        if (OperatingSystem.IsMacOS())
        {
            return $"""
                Noe Desktop could not initialize WKWebView on this macOS system.
                Note: NeoAstra 1.15.1 osx-arm64 requires macOS 26 (Tahoe) or newer; osx-x64 requires macOS 15+.
                On older macOS releases, use the browser/PWA surface instead.
                Details: {ex.Domain}/{ex.Code} (native {ex.NativeCode}) — {ex.Message}
                """;
        }

        return $"""
            Noe Desktop could not initialize GTK 4 / WebKitGTK 6.0.
            Install the runtime packages (Debian/Ubuntu 24.04+: libgtk-4-1 libwebkitgtk-6.0-4; Fedora: gtk4 webkitgtk6.0; Arch: gtk4 webkitgtk-6.0).
            On NixOS, run through a wrapper providing webkitgtk_6_0, gtk4, libsoup_3, vulkan-loader, and glib-networking (GIO_EXTRA_MODULES).
            Ensure DISPLAY or WAYLAND_DISPLAY is set. See docs/desktop-shell.md for details.
            Details: {ex.Domain}/{ex.Code} (native {ex.NativeCode}) — {ex.Message}
            """;
    }

    /// <summary>Builds a concise user-facing error message for <see cref="NeoAstraNativeLibraryException"/>.</summary>
    public static string FormatNativeLibraryLoadFailure(NeoAstraNativeLibraryException ex)
    {
        ArgumentNullException.ThrowIfNull(ex);

        var guidance = ex.Guidance.Count == 0
            ? "See docs/desktop-shell.md for native runtime requirements."
            : string.Join(Environment.NewLine + "  ", ex.Guidance);
        return $"""
            Noe Desktop could not load the native NeoAstra library for {ex.RuntimeIdentifier} ({ex.ProcessArchitecture}).
            OS: {ex.OperatingSystemDescription}
            Reason: {ex.Message}
            Guidance: {guidance}
            """;
    }

    /// <summary>Returns single-line diagnostic summary lines safe to print in <c>--self-check</c>.</summary>
    public static IReadOnlyList<string> DescribeEnvironment(string userDataRoot)
    {
        var coreAssembly = typeof(NeoApplication).Assembly;
        var neoAstraVersion = coreAssembly.GetCustomAttribute<AssemblyInformationalVersionAttribute>()?.InformationalVersion
            ?? coreAssembly.GetName().Version?.ToString()
            ?? "unknown";
        var lines = new List<string>(6)
        {
            $"OS: {RuntimeInformation.OSDescription}",
            $"RID: {RuntimeInformation.RuntimeIdentifier} ({RuntimeInformation.ProcessArchitecture})",
            $"Framework: {RuntimeInformation.FrameworkDescription}",
            $"NeoAstra.Core: {neoAstraVersion}",
            $"UserDataRoot: {userDataRoot}",
        };

        if (OperatingSystem.IsLinux())
        {
            lines.Add($"GTK 4: {ProbeLibrary("libgtk-4.so.1")}, WebKitGTK 6.0: {ProbeLibrary("libwebkitgtk-6.0.so.4")}");
            var display = Environment.GetEnvironmentVariable("DISPLAY");
            var wayland = Environment.GetEnvironmentVariable("WAYLAND_DISPLAY");
            var headless = IsHeadlessLinux();
            lines.Add($"Linux display: DISPLAY={(string.IsNullOrWhiteSpace(display) ? "<unset>" : display)}, WAYLAND_DISPLAY={(string.IsNullOrWhiteSpace(wayland) ? "<unset>" : wayland)}, headless={headless}");
        }

        return lines;
    }

    private static string ProbeLibrary(string name)
    {
        if (!NativeLibrary.TryLoad(name, out var handle))
        {
            return "unavailable";
        }

        NativeLibrary.Free(handle);
        return "available";
    }
}
