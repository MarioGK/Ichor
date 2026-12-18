using Noe.Git.Guards;
using Noe.Git.Runner;
using Noe.Policy.Parsing;
using Noe.Primitives;

namespace Noe.Policy.Service;

/// <summary>
/// Reads <c>.noe/policy.toml</c> strictly from a trusted base commit object using
/// <c>git show --no-textconv &lt;trustedBase&gt;:.noe/policy.toml</c>, without checking out PR code.
/// </summary>
public sealed class GitTrustedPolicySource : ITrustedPolicySource
{
    private readonly IProjectRepositoryLocator _repoLocator;
    private readonly GitProcessRunner _gitRunner;
    private readonly PolicyEngineOptions _options;

    public GitTrustedPolicySource(
        IProjectRepositoryLocator repoLocator,
        GitProcessRunner? gitRunner = null,
        PolicyEngineOptions? options = null)
    {
        ArgumentNullException.ThrowIfNull(repoLocator);
        _repoLocator = repoLocator;
        _options = options ?? new PolicyEngineOptions();
        _gitRunner = gitRunner ?? new GitProcessRunner(_options.MaxPolicyOutputBytes);
    }

    public async ValueTask<string?> ReadPolicyTomlAsync(ProjectId project, GitRevision trustedBase, CancellationToken ct)
    {
        var rev = trustedBase.Value;
        GitArgGuard.RejectLeadingDash(rev, nameof(trustedBase));

        if (rev.Length is not (40 or 64) || !rev.All(char.IsAsciiHexDigit) || rev.All(c => c == '0'))
        {
            throw new ArgumentException("Trusted base revision must be a valid non-zero Git object ID.", nameof(trustedBase));
        }

        var repoPath = _repoLocator.GetRepositoryPath(project);
        if (string.IsNullOrWhiteSpace(repoPath))
        {
            // No repository registered for this project — fail closed to default policy.
            return null;
        }

        var objectSpec = $"{rev}:{PolicyTomlParser.PolicyFilePath}";
        var result = await _gitRunner.RunAsync(
            repoPath,
            ["--no-pager", "show", "--no-textconv", objectSpec],
            timeout: _options.PolicyGitTimeout,
            cancellationToken: ct).ConfigureAwait(false);

        if (result.ExitCode == 0)
        {
            if (result.StdoutTruncated)
            {
                throw new InvalidDataException(
                    $"Policy file '{PolicyTomlParser.PolicyFilePath}' at revision '{rev}' exceeded capture limit.");
            }

            return result.Stdout;
        }

        if (IsMissingPolicyFile(result.ExitCode, result.Stderr))
        {
            return null;
        }

        throw new InvalidOperationException(
            $"Failed to read '{PolicyTomlParser.PolicyFilePath}' at trusted base '{rev}' (exit {result.ExitCode}): {result.Stderr}");
    }

    private static bool IsMissingPolicyFile(int exitCode, string stderr)
    {
        if (exitCode != 128)
        {
            return false;
        }

        return stderr.Contains("does not exist in", StringComparison.OrdinalIgnoreCase)
            || stderr.Contains("exists on disk, but not in", StringComparison.OrdinalIgnoreCase)
            || stderr.Contains("path '.noe/policy.toml' does not exist", StringComparison.OrdinalIgnoreCase);
    }
}
