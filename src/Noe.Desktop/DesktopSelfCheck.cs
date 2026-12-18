using NeoAstra;

namespace Noe.Desktop;

/// <summary>
/// Headless verification suite invoked by <c>--self-check</c>.
/// Verifies option parsing, bootstrap URL building, secret redaction, credential hygiene,
/// loopback validation, navigation/new-window policies, and runtime diagnostics without opening a GUI window.
/// </summary>
public static class DesktopSelfCheck
{
    private const string SentinelSecret = "noe-sentinel-secret-DO-NOT-LEAK-9f8e7d6c";

    public static int Run(DesktopShellOptions currentOptions)
    {
        var passed = 0;
        var failed = 0;

        void Check(string name, Action assertion)
        {
            try
            {
                assertion();
                passed++;
                Console.WriteLine($"[PASS] {name}");
            }
            catch (Exception ex)
            {
                failed++;
                Console.Error.WriteLine($"[FAIL] {name}: {ex.Message}");
            }
        }

        Check("Default options use loopback port 18400", () =>
        {
            AssertTrue(DesktopShellOptions.TryParse([], out var opts, out var err) && opts is not null, err ?? "parse failed");
            AssertEqual(18400, opts!.EffectivePort, "default port");
            AssertTrue(BootstrapTarget.TryResolve(opts, null, out var target, out err) && target is not null, err ?? "resolve failed");
            AssertEqual("http://127.0.0.1:18400", target!.Origin.GetLeftPart(UriPartial.Authority), "origin");
            AssertTrue(target.IsLoopback, "IsLoopback");
            AssertTrue(!target.HasBootstrapCredential, "HasBootstrapCredential should be false");
        });

        Check("Custom --port and --data-dir / NOE_HOME resolution", () =>
        {
            AssertTrue(DesktopShellOptions.TryParse(["--port", "19420", "--data-dir", "/tmp/noe-test-home"], out var opts, out var err), err ?? "parse failed");
            AssertEqual(19420, opts!.EffectivePort, "custom port");
            AssertEqual(Path.GetFullPath("/tmp/noe-test-home/desktop-webview"), opts.ResolveUserDataRoot(), "explicit data-dir");

            AssertTrue(DesktopShellOptions.TryParse([], out var envOpts, out err), err ?? "parse failed");
            var resolved = envOpts!.ResolveUserDataRoot(
                key => key == DesktopShellOptions.HomeEnvironmentVariable ? "/tmp/noe-env-home" : null,
                "/home/test");
            AssertEqual(Path.GetFullPath("/tmp/noe-env-home/desktop-webview"), resolved, "NOE_HOME env");
        });

        Check("Conflicting --url and --port rejected", () =>
        {
            AssertTrue(!DesktopShellOptions.TryParse(["--url", "http://127.0.0.1:18400", "--port", "18401"], out _, out _), "expected conflict error");
            AssertTrue(!DesktopShellOptions.TryParse(["--port", "0"], out _, out _), "port 0 rejected");
            AssertTrue(!DesktopShellOptions.TryParse(["--port", "70000"], out _, out _), "port 70000 rejected");
        });

        Check("Bootstrap URL builder preserves #c= fragment and redacts secrets", () =>
        {
            AssertTrue(DesktopShellOptions.TryParse(["--port", "18400"], out var opts, out var err), err ?? "parse failed");
            AssertTrue(BootstrapTarget.TryResolve(opts!, SentinelSecret, out var target, out err) && target is not null, err ?? "resolve failed");
            AssertTrue(target!.HasBootstrapCredential, "HasBootstrapCredential");
            AssertEqual($"http://127.0.0.1:18400/auth/bootstrap#c={SentinelSecret}", target.NavigationUri.AbsoluteUri, "bootstrap URI");
            AssertTrue(!target.ToString().Contains(SentinelSecret, StringComparison.Ordinal), "target.ToString() leaked secret");
            AssertTrue(!target.RedactedNavigationUri.Contains(SentinelSecret, StringComparison.Ordinal), "RedactedNavigationUri leaked secret");
            AssertTrue(target.RedactedNavigationUri.EndsWith("#<redacted>", StringComparison.Ordinal), "expected redacted fragment marker");
        });

        Check("Options.ToString() and URI redactor strip fragments and query strings", () =>
        {
            var raw = $"http://127.0.0.1:18400/auth/bootstrap?token={SentinelSecret}#c={SentinelSecret}";
            AssertTrue(DesktopShellOptions.TryParse(["--url", raw], out var opts, out var err) && opts is not null, err ?? "parse failed");
            AssertTrue(!opts!.ToString().Contains(SentinelSecret, StringComparison.Ordinal), "options.ToString() leaked secret");
            AssertTrue(!BootstrapTarget.RedactUriTextForLog(raw).Contains(SentinelSecret, StringComparison.Ordinal), "RedactUriTextForLog leaked secret");
            AssertEqual("http://127.0.0.1:18400/auth/bootstrap?<redacted>#<redacted>", BootstrapTarget.RedactUriTextForLog(raw), "redacted format");
        });

        Check("Loopback guard accepts 127.0.0.1, [::1], localhost; rejects unsafe schemes and remote HTTP", () =>
        {
            AssertTrue(BootstrapTarget.TryValidateTargetUri("http://127.0.0.1:18400/", false, out _, out _), "127.0.0.1 http");
            AssertTrue(BootstrapTarget.TryValidateTargetUri("http://[::1]:18400/", false, out _, out _), "[::1] http");
            AssertTrue(BootstrapTarget.TryValidateTargetUri("http://localhost:18400/", false, out _, out _), "localhost http");
            AssertTrue(BootstrapTarget.TryValidateTargetUri("https://127.0.0.1:18443/", false, out _, out _), "127.0.0.1 https");

            AssertTrue(!BootstrapTarget.TryValidateTargetUri("http://example.com/", false, out _, out _), "remote http without flag");
            AssertTrue(!BootstrapTarget.TryValidateTargetUri("http://example.com/", true, out _, out _), "remote http even with flag");
            AssertTrue(!BootstrapTarget.TryValidateTargetUri("https://anchor.example.dev/", false, out _, out _), "remote https without flag");
            AssertTrue(BootstrapTarget.TryValidateTargetUri("https://anchor.example.dev/", true, out _, out _), "remote https with flag");

            AssertTrue(!BootstrapTarget.TryValidateTargetUri("file:///etc/passwd", true, out _, out _), "file:// rejected");
            AssertTrue(!BootstrapTarget.TryValidateTargetUri("javascript:alert(1)", true, out _, out _), "javascript: rejected");
            AssertTrue(!BootstrapTarget.TryValidateTargetUri("data:text/html,hi", true, out _, out _), "data: rejected");
            AssertTrue(!BootstrapTarget.TryValidateTargetUri("app://neoastra/", true, out _, out _), "app:// rejected");
            AssertTrue(!BootstrapTarget.TryValidateTargetUri("http://user:pass@127.0.0.1:18400/", true, out _, out _), "userinfo rejected");
        });

        Check("Bootstrap credential rejected for remote HTTPS targets", () =>
        {
            AssertTrue(DesktopShellOptions.TryParse(["--url", "https://anchor.example.dev/", "--allow-remote-https"], out var opts, out var err), err ?? "parse failed");
            AssertTrue(!BootstrapTarget.TryResolve(opts!, SentinelSecret, out _, out _), "bootstrap code on remote target must fail");
        });

        Check("Bootstrap code env ingestion immediately unsets NOE_BOOTSTRAP_CODE", () =>
        {
            string? stored = SentinelSecret;
            AssertTrue(
                BootstrapTarget.TryReadBootstrapCodeFromEnvironment(
                    out var code,
                    out var err,
                    _ => stored,
                    (_, value) => stored = value),
                err ?? "env read failed");
            AssertEqual(SentinelSecret, code, "env code");
            AssertTrue(stored is null, "env variable was not unset");
        });

        Check("Bootstrap code file ingestion reads, zeroes, and deletes temp file", () =>
        {
            var tempFile = Path.Combine(Path.GetTempPath(), $"noe-desktop-selfcheck-{Guid.NewGuid():N}.tmp");
            File.WriteAllText(tempFile, SentinelSecret + Environment.NewLine);
            AssertTrue(BootstrapTarget.TryReadBootstrapCodeFromFile(tempFile, out var code, out var err), err ?? "file read failed");
            AssertEqual(SentinelSecret, code, "file code");
            AssertTrue(!File.Exists(tempFile), "temp bootstrap file was not deleted");
        });

        Check("Navigation & new-window policies enforce origin pinning and external URL safety", () =>
        {
            var origin = new Uri("http://127.0.0.1:18400");

            AssertEqual(DesktopNavigationAction.Allow,
                DesktopNavigationPolicy.EvaluateNavigation(origin, new Uri("http://127.0.0.1:18400/threads/123"), false),
                "same-origin navigation");
            AssertEqual(DesktopNavigationAction.OpenExternal,
                DesktopNavigationPolicy.EvaluateNavigation(origin, new Uri("https://github.com/MarioGK/Noe"), true),
                "user-initiated external https");
            AssertEqual(DesktopNavigationAction.Cancel,
                DesktopNavigationPolicy.EvaluateNavigation(origin, new Uri("https://github.com/MarioGK/Noe"), false),
                "non-user-initiated external https");
            AssertEqual(DesktopNavigationAction.Cancel,
                DesktopNavigationPolicy.EvaluateNavigation(origin, new Uri("file:///etc/passwd"), true),
                "file:// navigation");
            AssertEqual(DesktopNavigationAction.Cancel,
                DesktopNavigationPolicy.EvaluateNavigation(origin, new Uri("javascript:alert(1)"), true),
                "javascript: navigation");
            AssertEqual(DesktopNavigationAction.Cancel,
                DesktopNavigationPolicy.EvaluateNavigation(origin, new Uri("app://neoastra/"), true),
                "app:// navigation");
            AssertEqual(DesktopNavigationAction.Cancel,
                DesktopNavigationPolicy.EvaluateNavigation(origin, new Uri("https://user:pass@github.com/"), true),
                "userinfo external navigation");

            AssertEqual(DesktopNavigationAction.NavigateCurrent,
                DesktopNavigationPolicy.EvaluateNewWindow(origin, new Uri("http://127.0.0.1:18400/settings"), true),
                "same-origin user-initiated new window");
            AssertEqual(DesktopNavigationAction.OpenExternal,
                DesktopNavigationPolicy.EvaluateNewWindow(origin, new Uri("https://github.com/MarioGK/Noe/pull/1"), true),
                "external user-initiated new window");
            AssertEqual(DesktopNavigationAction.Cancel,
                DesktopNavigationPolicy.EvaluateNewWindow(origin, new Uri("https://github.com/MarioGK/Noe/pull/1"), false),
                "external non-user-initiated new window");
            AssertEqual(DesktopNavigationAction.Cancel,
                DesktopNavigationPolicy.EvaluateNewWindow(origin, null, true),
                "null targetUri new window");
            AssertEqual(DesktopNavigationAction.Cancel,
                DesktopNavigationPolicy.EvaluateNewWindow(origin, new Uri("mailto:test@example.com"), true),
                "mailto: new window");

            AssertEqual(NeoDecisionAction.Allow,
                DesktopNavigationPolicy.ToNeoNavigationDecision(DesktopNavigationAction.Allow).Action,
                "NeoNavigationDecision.Allow");
            AssertEqual(NeoDecisionAction.OpenExternal,
                DesktopNavigationPolicy.ToNeoNewWindowDecision(DesktopNavigationAction.OpenExternal).Action,
                "NeoNewWindowDecision.OpenExternal");
            AssertEqual(NeoDecisionAction.Cancel,
                DesktopNavigationPolicy.ToNeoNavigationDecision(DesktopNavigationAction.Cancel).Action,
                "NeoNavigationDecision.Cancel");
        });

        Console.WriteLine();
        Console.WriteLine("Environment diagnostics:");
        foreach (var line in DesktopRuntimeDiagnostics.DescribeEnvironment(currentOptions.ResolveUserDataRoot()))
        {
            Console.WriteLine($"  {line}");
        }

        Console.WriteLine();
        Console.WriteLine($"Self-check summary: {passed} passed, {failed} failed.");
        return failed == 0 ? 0 : 1;
    }

    private static void AssertTrue(bool condition, string message)
    {
        if (!condition)
        {
            throw new InvalidOperationException(message);
        }
    }

    private static void AssertEqual<T>(T expected, T actual, string label)
    {
        if (!EqualityComparer<T>.Default.Equals(expected, actual))
        {
            throw new InvalidOperationException($"{label}: expected '{expected}', got '{actual}'.");
        }
    }
}
