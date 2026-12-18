using System.Runtime.InteropServices;
using System.Text.Json;
using Noe.Policy.Parsing;
using Noe.Primitives;

namespace Noe.GitHub.Evidence;

public sealed class EvidenceRunnerOptions
{
    public TimeSpan DefaultTimeout { get; set; } = TimeSpan.FromMinutes(20);
    public int MaxBytesPerStream { get; set; } = 10 * 1024 * 1024;
    public string RunnerKind { get; set; } = "process";
    public Sha256Digest? ImageDigest { get; set; }
    public IDictionary<string, string> ToolchainVersions { get; } = new Dictionary<string, string>(StringComparer.Ordinal);

    // P01 has no environment section. The trusted host can scope public settings to a project and check.
    public Func<ProjectId, CheckDefinition, IReadOnlyDictionary<string, string>>? CheckEnvironment { get; set; }
}

public sealed class EnvironmentDigestBuilder(EvidenceRunnerOptions options)
{
    // No environment values, machine-specific home paths or temporary directory names enter evidence.
    public Sha256Digest Compute(IEnumerable<string> environmentKeys) =>
        Sha256Digest.Compute(JsonSerializer.SerializeToUtf8Bytes(new
        {
            RuntimeInformation.OSDescription,
            RuntimeInformation.OSArchitecture,
            RuntimeInformation.ProcessArchitecture,
            RuntimeInformation.FrameworkDescription,
            options.RunnerKind,
            options.ImageDigest,
            Tools = options.ToolchainVersions.OrderBy(pair => pair.Key, StringComparer.Ordinal),
            Keys = environmentKeys.Distinct(StringComparer.Ordinal).Order(StringComparer.Ordinal)
        }));

    internal Dictionary<string, string> CreateEnvironment(ProjectId project, CheckDefinition check, string home)
    {
        var variables = new Dictionary<string, string>(StringComparer.Ordinal)
        {
            ["HOME"] = home,
            ["TMPDIR"] = home,
            ["PATH"] = string.Join(Path.PathSeparator, (Environment.GetEnvironmentVariable("PATH") ?? "")
                .Split(Path.PathSeparator).Where(Path.IsPathFullyQualified))
        };
        if (OperatingSystem.IsWindows())
        {
            variables["SystemRoot"] = Environment.GetFolderPath(Environment.SpecialFolder.Windows);
            variables["USERPROFILE"] = variables["TEMP"] = variables["TMP"] = home;
        }

        if (options.CheckEnvironment?.Invoke(project, check) is { } scoped)
        {
            foreach (var (key, value) in scoped)
            {
                if (key is not ("CI" or "LANG" or "LC_ALL" or "TZ" or "NO_COLOR" or "TERM" or
                    "DOTNET_CLI_TELEMETRY_OPTOUT" or "DOTNET_NOLOGO" or "NODE_ENV") || value.Contains('\0'))
                    throw new ArgumentException("Invalid check environment setting.");
                variables.Add(key, value);
            }
        }
        return variables;
    }
}
