using System.Diagnostics;

namespace Noe.IntegrationTests;

/// <summary>
/// Fact attribute for live tests using real Claude Code CLI (<c>haiku</c>) and Codex CLI (<c>gpt-6-luna</c>).
/// Runs automatically when both CLIs and signed-in credentials exist on the host machine.
/// Skips honestly when local credentials or CLIs are absent (such as on GitHub Actions runners),
/// unless <c>NOE_REQUIRE_LIVE_JOURNEY=1</c> is set (in which case missing prerequisites fail the test).
/// </summary>
[AttributeUsage(AttributeTargets.Method, AllowMultiple = false)]
public sealed class LiveDualModelFactAttribute : FactAttribute
{
    public const string RequireEnvVar = "NOE_REQUIRE_LIVE_JOURNEY";
    public const string SkipEnvVar = "NOE_SKIP_LIVE_JOURNEY";
    public const string ClaudeModel = "haiku";
    public const string CodexModel = "gpt-6-luna";

    public LiveDualModelFactAttribute()
    {
        if (string.Equals(Environment.GetEnvironmentVariable(SkipEnvVar)?.Trim(), "1", StringComparison.Ordinal))
        {
            Skip = $"Live journey skipped because {SkipEnvVar}=1.";
            return;
        }

        string? missing = EvaluateMissingPrerequisites();
        if (missing is not null &&
            !string.Equals(Environment.GetEnvironmentVariable(RequireEnvVar)?.Trim(), "1", StringComparison.Ordinal))
        {
            Skip = $"Skipped live haiku + gpt-6-luna test: {missing}. Set {RequireEnvVar}=1 to require live execution.";
        }
    }

    public static string? EvaluateMissingPrerequisites()
    {
        var missing = new List<string>();
        if (FindExecutable("claude") is null)
            missing.Add("claude CLI not found on PATH");
        if (FindExecutable("codex") is null)
            missing.Add("codex CLI not found on PATH");

        string home = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        string claudeCreds = Path.Combine(home, ".claude", ".credentials.json");
        string codexAuth = Path.Combine(home, ".codex", "auth.json");
        if (!File.Exists(claudeCreds) || new FileInfo(claudeCreds).Length == 0)
            missing.Add($"missing Claude credentials at {claudeCreds}");
        if (!File.Exists(codexAuth) || new FileInfo(codexAuth).Length == 0)
            missing.Add($"missing Codex credentials at {codexAuth}");

        return missing.Count == 0 ? null : string.Join("; ", missing);
    }

    public static string ValidateApprovedModel(string repoRoot, string provider, string model)
    {
        string script = Path.Combine(repoRoot, "scripts", "live-test-model.sh");
        if (!File.Exists(script))
            throw new FileNotFoundException("Model guard script not found.", script);

        var start = new ProcessStartInfo("bash")
        {
            WorkingDirectory = repoRoot,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            UseShellExecute = false,
        };
        start.ArgumentList.Add(script);
        start.ArgumentList.Add(provider);
        start.ArgumentList.Add(model);

        using var process = Process.Start(start) ?? throw new InvalidOperationException("Could not start live-test-model.sh.");
        string stdout = process.StandardOutput.ReadToEnd().Trim();
        string stderr = process.StandardError.ReadToEnd().Trim();
        process.WaitForExit();
        if (process.ExitCode != 0)
            throw new InvalidOperationException($"live-test-model.sh rejected {provider}:{model}: {stderr}");
        return stdout;
    }

    public static string? FindExecutable(string name)
    {
        string? pathValue = Environment.GetEnvironmentVariable("PATH");
        if (string.IsNullOrWhiteSpace(pathValue))
            return null;

        foreach (string rawDir in pathValue.Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries))
        {
            string dir = rawDir.Trim().Trim('"');
            if (string.IsNullOrWhiteSpace(dir))
                continue;

            string candidate = Path.Combine(dir, name);
            if (File.Exists(candidate))
                return candidate;
        }

        return null;
    }
}
