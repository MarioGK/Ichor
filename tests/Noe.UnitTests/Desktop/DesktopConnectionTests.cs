using System.Diagnostics;
using System.Text.Json;

namespace Noe.UnitTests.Desktop;

// Exercise the actual entry point across restarts without adding a GUI dependency to the test host.
public sealed class DesktopCli : IAsyncLifetime
{
    private readonly DirectoryInfo _output = Directory.CreateTempSubdirectory("noe-desktop-build-");
    private readonly string _project = FindProject();

    public async Task InitializeAsync() =>
        await RunAsync(["build", _project, "-nr:false", "--output", _output.FullName], null, 0);

    public Task DisposeAsync()
    {
        _output.Delete(recursive: true);
        return Task.CompletedTask;
    }

    public Task<string> LaunchAsync(Dictionary<string, string> environment, int expectedExit, params string[] args) =>
        RunAsync([Path.Combine(_output.FullName, "noe-desktop.dll"), .. args], environment, expectedExit);

    private async Task<string> RunAsync(string[] args, Dictionary<string, string>? environment, int expectedExit)
    {
        var start = new ProcessStartInfo("dotnet")
        {
            WorkingDirectory = _project,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            UseShellExecute = false,
        };
        foreach (var arg in args)
        {
            start.ArgumentList.Add(arg);
        }

        foreach (var key in new[] { "NOE_HOME", "NOE_URL", "NOE_ALLOW_REMOTE_HTTPS", "NOE_BOOTSTRAP_CODE", "DISPLAY", "WAYLAND_DISPLAY" })
        {
            start.Environment.Remove(key);
        }

        if (environment is not null)
        {
            foreach (var (key, value) in environment)
            {
                start.Environment[key] = value;
            }
        }

        using var process = Process.Start(start)!;
        var stdout = process.StandardOutput.ReadToEndAsync();
        var stderr = process.StandardError.ReadToEndAsync();
        using var timeout = new CancellationTokenSource(TimeSpan.FromMinutes(2));
        try
        {
            await process.WaitForExitAsync(timeout.Token);
        }
        catch (OperationCanceledException)
        {
            process.Kill(entireProcessTree: true);
            throw;
        }

        var output = await stdout + await stderr;
        Assert.True(process.ExitCode == expectedExit, $"Expected exit {expectedExit}, got {process.ExitCode}. {output}");
        return output;
    }

    private static string FindProject()
    {
        for (var dir = new DirectoryInfo(AppContext.BaseDirectory); dir is not null; dir = dir.Parent)
        {
            if (File.Exists(Path.Combine(dir.FullName, "Noe.slnx")))
            {
                return Path.Combine(dir.FullName, "src", "Noe.Desktop");
            }
        }

        throw new DirectoryNotFoundException("Noe.slnx not found.");
    }
}

public sealed class DesktopConnectionTests(DesktopCli cli) : IClassFixture<DesktopCli>, IDisposable
{
    private const string Remote = "https://brain.example/workspace";
    private const string Secret = "sentinel-secret";
    private readonly DirectoryInfo _home = Directory.CreateTempSubdirectory("noe desktop ");
    private readonly Dictionary<string, string> _env = [];
    private string Config => Path.Combine(_home.FullName, "desktop.json");

    public void Dispose() => _home.Delete(recursive: true);

    private Task<string> Run(int exit, params string[] args)
    {
        _env["NOE_HOME"] = _home.FullName;
        return cli.LaunchAsync(_env, exit, args);
    }

    private Task<string> SaveRemote() =>
        Run(0, "--url", Remote, "--allow-remote-https", "--save-url", "--configure-only");

    [Fact]
    public async Task SavesAndReloadsInNewProcessWithoutOpeningWebView()
    {
        await SaveRemote();
        Assert.False(Directory.Exists(Path.Combine(_home.FullName, "desktop-webview")));
        using var json = JsonDocument.Parse(File.ReadAllText(Config));
        Assert.Equal(2, json.RootElement.GetPropertyCount());
        Assert.Equal(Remote, json.RootElement.GetProperty("url").GetString());
        Assert.True(json.RootElement.GetProperty("allowRemoteHttps").GetBoolean());
        if (!OperatingSystem.IsWindows())
        {
            Assert.Equal(UnixFileMode.UserRead | UnixFileMode.UserWrite, File.GetUnixFileMode(Config));
        }

        var output = await Run(0, "--self-check");
        Assert.Contains($"Target: {Remote} (source: saved-config)", output);
        Assert.Contains(Path.Combine(_home.FullName, "desktop-webview"), output);
        if (OperatingSystem.IsLinux())
        {
            Assert.Contains("GTK 4:", output);
            Assert.Contains("WebKitGTK 6.0:", output);
        }
    }

    [Fact]
    public async Task ResetIgnoresEnvironmentForThisLaunchAndCanRecoverMalformedConfig()
    {
        await SaveRemote();
        _env["NOE_URL"] = "http://remote.invalid";
        Assert.Contains("http://127.0.0.1:18400/ (source: default)", await Run(0, "--reset-url", "--self-check"));
        Assert.False(File.Exists(Config));
        _env.Clear();
        File.WriteAllText(Config, "{");
        await Run(2, "--self-check");
        await Run(0, "--reset-url", "--configure-only");
        Assert.False(File.Exists(Config));
        Assert.Contains("http://127.0.0.1:18400/ (source: default)", await Run(0, "--self-check"));
    }

    [Fact]
    public async Task ResetOnFreshDataDirectoryIsANoOp()
    {
        var directory = Path.Combine(_home.FullName, "unused");
        await Run(0, "--data-dir", directory, "--reset-url", "--configure-only");
        Assert.False(Directory.Exists(directory));
    }

    [Fact]
    public async Task LoopbackSaveUsesExplicitDataDirectoryAndNeverEmbedsBootstrapInput()
    {
        var directory = Path.Combine(_home.FullName, "other");
        _env["NOE_BOOTSTRAP_CODE"] = Secret;
        await Run(0, "--data-dir", directory, "--url", "http://localhost:18420/", "--save-url", "--configure-only");
        Assert.False(File.Exists(Config));
        var saved = File.ReadAllText(Path.Combine(directory, "desktop.json"));
        Assert.DoesNotContain(Secret, saved);
        using var json = JsonDocument.Parse(saved);
        Assert.False(json.RootElement.GetProperty("allowRemoteHttps").GetBoolean());
        _env.Clear();
        Assert.Contains("http://localhost:18420/ (source: saved-config)", await Run(0, "--data-dir", directory, "--self-check"));
    }

    [Fact]
    public async Task AmbiguousConfigurationCommandsLeaveExistingSettingsIntact()
    {
        await SaveRemote();
        var original = File.ReadAllText(Config);
        await Run(2, "--configure-only");
        await Run(2, "--save-url", "--configure-only");
        await Run(2, "--port", "18400", "--save-url", "--configure-only");
        await Run(2, "--reset-url", "--url", "http://localhost", "--configure-only");
        await Run(2, "--url", Remote, "--save-url", "--configure-only");
        Assert.Equal(original, File.ReadAllText(Config));
    }

    [Fact]
    public async Task OnlySelectedSourceCanAuthorizeRemoteHttps()
    {
        await SaveRemote();
        _env["NOE_URL"] = "https://env.example";
        await Run(2, "--self-check", "--allow-remote-https");
        _env["NOE_ALLOW_REMOTE_HTTPS"] = "true";
        await Run(2, "--self-check");
        _env["NOE_ALLOW_REMOTE_HTTPS"] = "1";
        Assert.Contains("https://env.example/ (source: env)", await Run(0, "--self-check"));
        await Run(2, "--url", Remote, "--self-check");
        _env["NOE_URL"] = "http://remote.invalid";
        await Run(2, "--self-check");
        Assert.Contains("http://127.0.0.1:19876/ (source: CLI)", await Run(0, "--port", "19876", "--self-check"));
        Assert.Contains("http://localhost/ (source: CLI)", await Run(0, "--url=http://localhost", "--self-check"));
        _env.Clear();
        Assert.Contains(Remote, await Run(0, "--self-check"));
    }

    [Theory]
    [InlineData("http://remote.example/")]
    [InlineData("https://user:sentinel-secret@remote.example/")]
    [InlineData("http://localhost/auth/bootstrap#c=sentinel-secret")]
    [InlineData("https://remote.example/?token=sentinel-secret")]
    public async Task RefusesUnsafeSaveWithoutOverwritingAndRejectsTamperedFile(string url)
    {
        await SaveRemote();
        var original = File.ReadAllText(Config);
        var error = await Run(2, "--url", url, "--allow-remote-https", "--save-url", "--configure-only");
        Assert.DoesNotContain(Secret, error);
        Assert.Equal(original, File.ReadAllText(Config));
        File.WriteAllText(Config, JsonSerializer.Serialize(new { url, allowRemoteHttps = true }));
        Assert.DoesNotContain(Secret, await Run(2, "--self-check"));
        Assert.Contains("source: CLI", await Run(0, "--port=18400", "--self-check"));
    }

    [Theory]
    [InlineData("""{"url":"https://remote.example","allowRemoteHttps":false}""")]
    [InlineData("""{"url":null,"allowRemoteHttps":true}""")]
    [InlineData("""{"url":"http://localhost","allowRemoteHttps":false,"code":"sentinel-secret"}""")]
    [InlineData("""{"url":"https://remote.example","allowRemoteHttps":false,"allowRemoteHttps":true}""")]
    public async Task InvalidConfigCannotBorrowOptInOrFallBackToLoopback(string json)
    {
        File.WriteAllText(Config, json);
        _env["NOE_ALLOW_REMOTE_HTTPS"] = "1";
        Assert.DoesNotContain(Secret, await Run(2, "--allow-remote-https", "--self-check"));
    }

    [Fact]
    public async Task RejectsRemoteBootstrapBeforeSavingOrConsumingFile()
    {
        _env["NOE_BOOTSTRAP_CODE"] = Secret;
        var error = await Run(2, "--url", Remote, "--allow-remote-https", "--save-url", "--configure-only");
        Assert.Contains("loopback", error);
        Assert.DoesNotContain(Secret, error);
        Assert.False(File.Exists(Config));
        _env.Clear();
        await SaveRemote();
        var file = Path.Combine(_home.FullName, "code");
        File.WriteAllText(file, Secret);
        Assert.Contains("loopback", await Run(2, "--bootstrap-code-file", file));
        Assert.Equal(Secret, File.ReadAllText(file));
        _env["NOE_URL"] = Remote;
        _env["NOE_ALLOW_REMOTE_HTTPS"] = "1";
        _env["NOE_BOOTSTRAP_CODE"] = Secret;
        Assert.Contains("loopback", await Run(2, "--self-check"));
    }

    [Fact]
    public async Task SelfCheckRedactsTransientQueryAndFragment()
    {
        var output = await Run(0, "--url", $"http://localhost/?token={Secret}#c={Secret}", "--self-check");
        Assert.Contains("http://localhost/?<redacted>#<redacted>", output);
        Assert.DoesNotContain(Secret, output);
        Assert.False(File.Exists(Config));
    }
}
