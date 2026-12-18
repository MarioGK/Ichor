using System.Diagnostics;
using System.Text.Json;
using Microsoft.Extensions.DependencyInjection;
using Noe.Abstractions.Agents;
using Noe.Abstractions.Policy;
using Noe.Contracts.Agents;
using Noe.Contracts.Policy;
using Noe.Data.Journals;
using Noe.Git.Runner;
using Noe.Git.Worktrees;
using Noe.GitHub.Evidence;
using Noe.GitHub.Verification;
using Noe.Policy.Service;
using Noe.Primitives;
using Noe.Secrets.Masking;
using Noe.Secrets.Service;
using NSubstitute;

namespace Noe.UnitTests.GitHub;

[CollectionDefinition("Evidence runner process environment", DisableParallelization = true)]
public sealed class EvidenceEnvironmentCollection;

[Collection("Evidence runner process environment")]
public sealed class EvidenceRunnerTests : IDisposable
{
    // Resolve version-manager shims outside the isolated HOME used for each check.
    private static readonly Lazy<string> Python = new(() =>
    {
        using var process = Process.Start(new ProcessStartInfo("python3")
        {
            ArgumentList = { "-I", "-c", "import sys; print(sys.executable)" },
            UseShellExecute = false,
            RedirectStandardOutput = true
        })!;
        var executable = process.StandardOutput.ReadToEnd().Trim();
        process.WaitForExit();
        Assert.Equal(0, process.ExitCode);
        Assert.True(Path.IsPathFullyQualified(executable));
        return executable;
    });

    private readonly DirectoryInfo _root = Directory.CreateTempSubdirectory("noe evidence tests ");
    private readonly ProjectId _project = ProjectId.New();
    private readonly GitProcessRunner _git = new();
    private ServiceProvider _services = null!;
    private RoundBinding _binding;
    private string _command = "";
    private string Repo => Path.Combine(_root.FullName, "repo");
    private AttachmentCasStore Cas => _services.GetRequiredService<AttachmentCasStore>();
    private IEvidenceRunner Runner => _services.GetRequiredService<IEvidenceRunner>();

    private async Task<string> GitAsync(params string[] arguments)
    {
        var result = await _git.RunAsync(Repo, arguments);
        Assert.True(result.ExitCode == 0, result.Stderr);
        return result.Stdout.TrimEnd('\r', '\n');
    }

    private async Task OpenAsync(string[] argv, Action<EvidenceRunnerOptions>? configure = null,
        string? secret = null, IEvidenceProcessExecutor? executor = null)
    {
        Directory.CreateDirectory(Path.Combine(Repo, ".noe"));
        await GitAsync("init", "-b", "main");
        await GitAsync("config", "user.name", "Noe Tests");
        await GitAsync("config", "user.email", "noe@example.invalid");
        await GitAsync("config", "commit.gpgSign", "false");
        if (argv[0] == "python3") argv[0] = Python.Value;
        _command = JsonSerializer.Serialize(argv);
        var policyFile = Path.Combine(Repo, ".noe", "policy.toml");
        File.WriteAllText(policyFile, $$"""
            schema = 2
            [merge]
            required_checks = ["build", "test"]
            [checks.test]
            command = ["git", "rev-parse", "HEAD"]
            timeout_minutes = 1
            [checks.build]
            command = {{_command}}
            """);
        File.WriteAllText(Path.Combine(Repo, "tracked"), "base");
        await GitAsync("add", ".");
        await GitAsync("commit", "-m", "trusted policy");
        var trustedBase = new GitRevision(await GitAsync("rev-parse", "HEAD"));

        // A proposed change to policy must never supply the check, even in a clean head checkout.
        File.WriteAllText(policyFile, "schema = 2\n[checks.build]\ncommand = [\"not-the-trusted-command\"]");
        File.WriteAllText(Path.Combine(Repo, "tracked"), "head");
        File.WriteAllText(Path.Combine(Repo, "packages.lock.json"), "{}");
        await GitAsync("add", ".");
        await GitAsync("commit", "-m", "pull request");
        var head = new GitRevision(await GitAsync("rev-parse", "HEAD"));
        var tree = EvidenceWorktree.TreeDigest(await GitAsync("rev-parse", "HEAD^{tree}"));
        await GitAsync("switch", "--detach", trustedBase.Value);
        File.WriteAllText(Path.Combine(Repo, "tracked"), "agent dirty");
        File.WriteAllText(Path.Combine(Repo, "agent-only"), "untracked");

        var repos = new InMemoryProjectRepositoryLocator();
        repos.Register(_project, Repo);
        var services = new ServiceCollection()
            .AddSingleton<IProjectRepositoryLocator>(repos)
            .AddSingleton(Substitute.For<IExecutionLedger>())
            .AddNoePolicy()
            .AddNoeVerificationReducer()
            .AddNoeJournals(o => o.DataDirectory = _root.FullName)
            .AddNoeEvidenceRunner(configure);
        if (secret != null) services.AddTransient(_ => new StreamingSecretMasker([secret]));
        if (executor != null) services.AddSingleton(executor);
        _services = services.BuildServiceProvider();
        var policy = await _services.GetRequiredService<IPolicyEngine>()
            .GetEffectiveAsync(_project, trustedBase, CancellationToken.None);
        var coordinator = _services.GetRequiredService<VerificationRoundCoordinator>();
        _binding = (await coordinator.OpenAsync(policy, "owner/repo", 12, 1, head, tree, false, false)).Round.Binding;
    }

    private async Task<EvidenceCheckResult> RunAsync(string? command = null, CancellationToken ct = default)
    {
        var result = await Runner.RunCheckAsync(_project, _binding.RoundKey, _binding.HeadSha, "build",
            command ?? _command, ct);
        Assert.True(result.IsSuccess, result.Error?.Message);
        await AssertCleanedUpAsync();
        return result.Value;
    }

    private async Task AssertCleanedUpAsync()
    {
        var only = Assert.Single(await new GitWorktreeManager(_git).ListAsync(Repo));
        Assert.True(only.IsMain);
        Assert.Equal(_binding.BaseSha.Value, only.HeadSha);
        Assert.Equal("agent dirty", File.ReadAllText(Path.Combine(Repo, "tracked")));
        Assert.True(File.Exists(Path.Combine(Repo, "agent-only")));
    }

    private async Task<string> LogAsync(EvidenceCheckResult result) =>
        await File.ReadAllTextAsync(Cas.GetObjectPath(result.ArtifactDigests[0]));

    [Fact]
    public async Task CleanDetachedHeadUsesTrustedBaseAndBindsVerifiedArtifactsToRound()
    {
        await OpenAsync(["python3", "-c", """
            import os, subprocess, sys
            assert os.path.isfile('.git') and not os.path.exists('agent-only')
            assert open('tracked').read() == 'head'
            assert subprocess.run(['git','symbolic-ref','-q','HEAD']).returncode == 1
            print(subprocess.check_output(['git','rev-parse','HEAD']).decode().strip())
            print(os.getcwd())
            print(sys.argv[1])
            """, "literal ; && $(echo hello)"]);
        var check = await RunAsync();
        var log = await LogAsync(check);
        Assert.True(check.Passed, log);
        Assert.Null(check.FaultKind);
        Assert.Contains(_binding.HeadSha.Value, log);
        Assert.Contains("literal ; && $(echo hello)", log);
        var path = log.Split('\n').Single(line => line.Contains("noe-evidence-", StringComparison.Ordinal)).Trim();
        Assert.False(Directory.Exists(Path.GetDirectoryName(path)));
        Assert.NotEqual(Sha256Digest.Compute(""), check.DependencyInputsDigest);
        Assert.Equal(2, check.ArtifactDigests.Count);
        foreach (var artifact in check.ArtifactDigests)
            Assert.True((await Cas.VerifyIntegrityAsync(artifact)).IsValid);

        var receipt = await EvidenceReceipt.ReadVerifiedAsync(Cas, _binding, check);
        Assert.NotNull(receipt);
        Assert.Equal(_binding, receipt.Binding);
        Assert.Equal(new CheckSourceIdentity("build", "noe-evidence-runner"), receipt.SourceIdentity);
        Assert.True(receipt.IsNoeSelfCheck);
        Assert.Equal(receipt.IsNoeSelfCheck, receipt.SourceIdentity.IsNoeSelfCheck);
        Assert.False(receipt.WorktreeMutated);
        Assert.Equal(EvidenceVerdict.Passed, receipt.Verdict);
        Assert.Null(await EvidenceReceipt.ReadVerifiedAsync(Cas, _binding with { BaseSha = GitRevision.New() }, check));
        Assert.Null(await EvidenceReceipt.ReadVerifiedAsync(Cas, _binding, check with { EnvDigest = Sha256Digest.New() }));
        var again = await RunAsync();
        Assert.Equal(check.EnvDigest, again.EnvDigest);
        Assert.Equal(check.CheckDefinitionDigest, again.CheckDefinitionDigest);
        Assert.Equal(check.TreeShaBefore, again.TreeShaBefore);
        Assert.NotEqual(check.EvidenceId, again.EvidenceId);
        var decision = await _services.GetRequiredService<VerificationRoundCoordinator>()
            .RecordCheckAsync(receipt.Binding, check, 1);
        Assert.Equal([EvidenceVerdict.Pending, EvidenceVerdict.Passed],
            decision.Snapshot.Evidence.Select(e => e.Verdict));
    }

    [Theory]
    [InlineData("raise SystemExit(1)", 1, FaultKind.Work)]
    [InlineData("raise SystemExit(137)", 137, FaultKind.Environment)]
    [InlineData("import sys; sys.exit('No space left on device')", 1, FaultKind.Environment)]
    public async Task CleanNonzeroExitIsClassified(string script, int code, FaultKind kind)
    {
        await OpenAsync(["python3", "-c", script]);
        var result = await RunAsync();
        Assert.False(result.Passed);
        Assert.False(result.TreeMutated);
        Assert.Equal(code, result.ExitCode);
        Assert.Equal(kind, result.FaultKind);
    }

    [Theory]
    [InlineData("open('tracked','w').write('mutated')")]
    [InlineData("open('untracked','w').write('created')")]
    [InlineData("import subprocess; subprocess.check_call(['git','commit','--allow-empty','-m','same tree'])")]
    public async Task SuccessfulCommandCannotPassAfterTreeOrHeadMutation(string script)
    {
        await OpenAsync(["python3", "-c", script]);
        var check = await RunAsync();
        Assert.Equal(0, check.ExitCode);
        Assert.True(check.TreeMutated);
        Assert.False(check.Passed);
        Assert.Equal(FaultKind.Check, check.FaultKind);
        var receipt = await EvidenceReceipt.ReadVerifiedAsync(Cas, _binding, check);
        Assert.NotNull(receipt);
        Assert.True(receipt.WorktreeMutated);
        Assert.Equal(EvidenceVerdict.Failed, receipt.Verdict);
    }

    [Fact]
    public async Task ConcurrentChecksDoNotPruneEachOthersWorktrees()
    {
        await OpenAsync(["git", "rev-parse", "HEAD"]);
        var results = await Task.WhenAll(Enumerable.Range(0, 3).Select(_ =>
            Runner.RunCheckAsync(_project, _binding.RoundKey, _binding.HeadSha, "build", _command, CancellationToken.None)));
        Assert.All(results, r => Assert.True(r.Value.Passed));
        Assert.Single(results.Select(r => r.Value.ArtifactDigests[0]).Distinct());
        Assert.Equal(3, results.Select(r => r.Value.ArtifactDigests[1]).Distinct().Count());
        await AssertCleanedUpAsync();
    }

    [Fact]
    public async Task MissingGitMetadataCannotPassOrLeaveAWorktreeRegistration()
    {
        await OpenAsync(["python3", "-c", "import os; os.remove('.git')"]);
        var result = await RunAsync();
        Assert.False(result.Passed);
        Assert.True(result.TreeMutated);
        Assert.Equal(FaultKind.Check, result.FaultKind);
    }

    [Fact]
    public async Task CorruptDeduplicatedLogInvalidatesReceiptAndCannotBeReused()
    {
        await OpenAsync(["git", "rev-parse", "HEAD"]);
        var original = await RunAsync();
        Assert.True(original.Passed);
        await File.WriteAllTextAsync(Cas.GetObjectPath(original.ArtifactDigests[0]), "corrupt");
        Assert.Null(await EvidenceReceipt.ReadVerifiedAsync(Cas, _binding, original));
        var retry = await RunAsync();
        Assert.False(retry.Passed);
        Assert.Equal(FaultKind.Check, retry.FaultKind);
        Assert.Empty(retry.ArtifactDigests);
    }

    [Fact]
    public async Task TimeoutKillsDescendantsAndStillAuditsAndCleansUp()
    {
        var marker = Path.Combine(_root.FullName, "survived");
        await OpenAsync(["python3", "-c", """
            import subprocess, sys, time
            child = "import sys,time; print('spawned',flush=True); time.sleep(2); open(sys.argv[1],'w').close()"
            subprocess.Popen([sys.executable, '-c', child, sys.argv[1]])
            time.sleep(30)
            """, marker], o => o.DefaultTimeout = TimeSpan.FromSeconds(1));
        var check = await RunAsync().WaitAsync(TimeSpan.FromSeconds(15));
        Assert.False(check.Passed);
        Assert.Equal(FaultKind.Environment, check.FaultKind);
        Assert.False(check.TreeMutated);
        var log = await LogAsync(check);
        Assert.Contains("timeout=True", log);
        Assert.Contains("spawned", log);
        await Task.Delay(TimeSpan.FromSeconds(2.1));
        Assert.False(File.Exists(marker));
    }

    [Fact]
    public async Task MissingExecutableIsAnEnvironmentFault()
    {
        await OpenAsync(["noe-nonexistent-executable-87295"]);
        var result = await RunAsync();
        Assert.False(result.Passed);
        Assert.Equal(FaultKind.Environment, result.FaultKind);
    }

    [Fact]
    public async Task DrainsBothPipesAndMasksBeforeTheByteLimitAndBeforePersistence()
    {
        const string secret = "registered-secret-123";
        await OpenAsync(["python3", "-c", """
            import sys
            for stream in (sys.stdout,sys.stderr):
                stream.write('x'*4094 + sys.argv[1] + 'y'*500000)
                stream.flush()
            """, secret], o => o.MaxBytesPerStream = 4098, secret);
        var check = await RunAsync();
        Assert.True(check.Passed);
        Assert.DoesNotContain(secret, check.Command);
        var log = await LogAsync(check);
        Assert.Equal(2, log.Split("***y\n[truncated]").Length - 1);
        Assert.InRange(log.Length, 8196, 8400);
        foreach (var digest in check.ArtifactDigests)
            Assert.DoesNotContain("registered", await File.ReadAllTextAsync(Cas.GetObjectPath(digest)));
    }

    [Fact]
    public async Task OnlyScopedNonAdminEnvironmentReachesChildAndAmbientChangesDoNotChangeDigest()
    {
        const string key = "AGENT37_API_KEY";
        var original = Environment.GetEnvironmentVariable(key);
        try
        {
            Environment.SetEnvironmentVariable(key, "must-never-be-inherited");
            await OpenAsync(["python3", "-c", "import os; print(os.getenv('AGENT37_API_KEY','absent'),os.getenv('CI'))"],
                o => o.CheckEnvironment = (_, _) => new Dictionary<string, string> { ["CI"] = "true" });
            var result = await RunAsync();
            Assert.True(result.Passed);
            Assert.Contains("absent true", await LogAsync(result));
            Environment.SetEnvironmentVariable(key, "another-credential");
            Assert.Equal(result.EnvDigest, (await RunAsync()).EnvDigest);
        }
        finally
        {
            Environment.SetEnvironmentVariable(key, original);
        }
    }

    [Fact]
    public void EnvironmentMarkersUseOrdinalOrderingAndToolVersions()
    {
        var options = new EvidenceRunnerOptions { ToolchainVersions = { ["b"] = "2", ["a"] = "1" } };
        var first = new EnvironmentDigestBuilder(options).Compute(["TZ", "CI"]);
        var sorted = new EvidenceRunnerOptions { ToolchainVersions = { ["a"] = "1", ["b"] = "2" } };
        var builder = new EnvironmentDigestBuilder(sorted);
        Assert.Equal(first, builder.Compute(["CI", "TZ"]));
        sorted.ToolchainVersions["b"] = "3";
        Assert.NotEqual(first, builder.Compute(["CI", "TZ"]));
    }

    [Fact]
    public async Task CallerCannotReplacePolicyCommandHeadOrProject()
    {
        await OpenAsync(["git", "status"]);
        Assert.Equal(FaultKind.Check, (await RunAsync("other-command")).FaultKind);
        Assert.False((await Runner.RunCheckAsync(_project, _binding.RoundKey, GitRevision.New(), "build", _command,
            CancellationToken.None)).IsSuccess);
        Assert.False((await Runner.RunCheckAsync(ProjectId.New(), _binding.RoundKey, _binding.HeadSha, "build",
            _command, CancellationToken.None)).IsSuccess);
        await AssertCleanedUpAsync();
    }

    [Fact]
    public async Task BatchUsesSeparateTreesAndPerCheckTimeoutAndContainsRunnerFailure()
    {
        var seen = new List<EvidenceProcessRequest>();
        var executor = Substitute.For<IEvidenceProcessExecutor>();
        executor.ExecuteAsync(Arg.Any<EvidenceProcessRequest>(), Arg.Any<CancellationToken>()).Returns(call =>
        {
            var request = call.Arg<EvidenceProcessRequest>();
            seen.Add(request);
            if (seen.Count == 1) throw new InvalidOperationException("executor crashed");
            return Task.FromResult(new EvidenceProcessResult(0));
        });
        await OpenAsync(["git", "status"], executor: executor);
        var result = await Runner.RunRequiredChecksAsync(_project, _binding.RoundKey, _binding.HeadSha,
            ["build", "test"], CancellationToken.None);
        Assert.True(result.IsSuccess);
        Assert.Equal(FaultKind.Check, result.Value[0].FaultKind);
        Assert.True(result.Value[1].Passed);
        Assert.Equal(TimeSpan.FromMinutes(20), seen[0].Timeout);
        Assert.Equal(TimeSpan.FromMinutes(1), seen[1].Timeout);
        Assert.NotEqual(seen[0].WorkingDirectory, seen[1].WorkingDirectory);
        Assert.All(seen, request => Assert.False(Directory.Exists(request.WorkingDirectory)));
        await AssertCleanedUpAsync();
    }

    [Fact]
    public async Task CancellationStillProducesAnEnvironmentFailureAndRemovesWorktree()
    {
        using var stop = new CancellationTokenSource();
        var executor = Substitute.For<IEvidenceProcessExecutor>();
        executor.ExecuteAsync(Arg.Any<EvidenceProcessRequest>(), Arg.Any<CancellationToken>()).Returns(call =>
        {
            stop.Cancel();
            return Task.FromCanceled<EvidenceProcessResult>(call.Arg<CancellationToken>());
        });
        await OpenAsync(["git", "status"], executor: executor);
        var check = await RunAsync(ct: stop.Token);
        Assert.False(check.Passed);
        Assert.False(check.TreeMutated);
        Assert.Equal(FaultKind.Environment, check.FaultKind);
        Assert.NotNull(await EvidenceReceipt.ReadVerifiedAsync(Cas, _binding, check));
    }

    [Fact]
    public async Task PolicyCannotInvokeAShell()
    {
        await OpenAsync(["sh", "-c", "exit 0"]);
        Assert.Equal(FaultKind.Check, (await RunAsync()).FaultKind);
    }

    [Fact]
    public async Task AdminEnvironmentIsRejectedEvenWhenExplicitlyRequested()
    {
        await OpenAsync(["git", "status"], options => options.CheckEnvironment =
            (_, _) => new Dictionary<string, string> { ["GITHUB_TOKEN"] = "invalid" });
        Assert.Equal(FaultKind.Check, (await RunAsync()).FaultKind);
    }

    [Fact]
    public async Task RerunOnVerifiedRoundRegistersPendingAttemptBeforeExecutionAndMutatedReceiptFailsRound()
    {
        var mutate = false;
        VerificationState? stateDuringExecution = null;
        var executor = Substitute.For<IEvidenceProcessExecutor>();
        executor.ExecuteAsync(Arg.Any<EvidenceProcessRequest>(), Arg.Any<CancellationToken>()).Returns(async call =>
        {
            var req = call.Arg<EvidenceProcessRequest>();
            var store = _services.GetRequiredService<IVerificationRoundStore>();
            stateDuringExecution = (await store.GetAsync(_binding.RoundKey))!.Snapshot.VerificationState;
            if (mutate)
                await File.WriteAllTextAsync(Path.Combine(req.WorkingDirectory, "tracked"), "mutated");
            return new EvidenceProcessResult(0);
        });

        await OpenAsync(["git", "status"], executor: executor);
        var coordinator = _services.GetRequiredService<VerificationRoundCoordinator>();
        var build1 = await RunAsync();
        Assert.True(build1.Passed);
        var test1 = (await Runner.RunCheckAsync(_project, _binding.RoundKey, _binding.HeadSha, "test",
            "git rev-parse HEAD", CancellationToken.None)).Value;
        Assert.True(test1.Passed);

        await coordinator.RecordCheckAsync(_binding, build1, 1);
        await coordinator.RecordCheckAsync(_binding, test1, 1);
        var round = (await _services.GetRequiredService<IVerificationRoundStore>().GetAsync(_binding.RoundKey))!;
        await coordinator.RecordEvidenceAsync(_binding, new(EvidenceId.New(), _binding.RoundKey, EvidenceKind.Qa,
            "Qa", 1, _binding.HeadSha, round.TreeDigest, _binding.PolicyDigest, build1.EnvDigest, EvidenceVerdict.Passed,
            [], null, DateTimeOffset.UtcNow));
        var verified = await coordinator.RecordEvidenceAsync(_binding, new(EvidenceId.New(), _binding.RoundKey,
            EvidenceKind.Review, "Review", 1, _binding.HeadSha, round.TreeDigest, _binding.PolicyDigest, build1.EnvDigest,
            EvidenceVerdict.Passed, [], null, DateTimeOffset.UtcNow));
        Assert.Equal(VerificationState.Verified, verified.Snapshot.VerificationState);

        // Rerun "build" on the verified round and mutate the tree.
        mutate = true;
        var rerun = await RunAsync();
        Assert.Equal(VerificationState.Pending, stateDuringExecution);
        Assert.True(rerun.TreeMutated);
        Assert.False(rerun.Passed);
        Assert.Equal(VerificationState.Pending,
            (await _services.GetRequiredService<IVerificationRoundStore>().GetAsync(_binding.RoundKey))!.Snapshot.VerificationState);

        var decision = await coordinator.RecordCheckAsync(_binding, rerun, 2);
        Assert.Equal(VerificationReason.MutatedTree, decision.Reason);
        Assert.Equal(VerificationState.Failed, decision.Snapshot.VerificationState);
        Assert.Equal(VerificationState.Failed,
            (await _services.GetRequiredService<IVerificationRoundStore>().GetAsync(_binding.RoundKey))!.Snapshot.VerificationState);
    }

    [Theory]
    [InlineData("abs-file", "/etc/passwd")]
    [InlineData("rel-file", "../../outside-secret.txt")]
    [InlineData("rel-dir", "../..")]
    public async Task TrackedEscapingSymlinkIsRejectedBeforeCheckExecution(string linkName, string target)
    {
        var executed = false;
        var executor = Substitute.For<IEvidenceProcessExecutor>();
        executor.ExecuteAsync(Arg.Any<EvidenceProcessRequest>(), Arg.Any<CancellationToken>()).Returns(_ =>
        {
            executed = true;
            return Task.FromResult(new EvidenceProcessResult(0));
        });

        await OpenAsync(["git", "rev-parse", "HEAD"], executor: executor);
        // Create a new head commit containing the escaping symlink and open a round for it.
        var outside = Path.Combine(_root.FullName, "outside-secret.txt");
        await File.WriteAllTextAsync(outside, "top-secret");
        await GitAsync("checkout", "--force", _binding.HeadSha.Value);
        File.CreateSymbolicLink(Path.Combine(Repo, linkName), target);
        await GitAsync("add", linkName);
        await GitAsync("commit", "-m", "add escaping symlink");
        var head = new GitRevision(await GitAsync("rev-parse", "HEAD"));
        var tree = EvidenceWorktree.TreeDigest(await GitAsync("rev-parse", "HEAD^{tree}"));
        await GitAsync("switch", "--detach", _binding.BaseSha.Value);
        File.WriteAllText(Path.Combine(Repo, "tracked"), "agent dirty");
        File.WriteAllText(Path.Combine(Repo, "agent-only"), "untracked");

        var policy = await _services.GetRequiredService<IPolicyEngine>()
            .GetEffectiveAsync(_project, _binding.BaseSha, CancellationToken.None);
        var coordinator = _services.GetRequiredService<VerificationRoundCoordinator>();
        _binding = (await coordinator.OpenAsync(policy, "owner/repo", 12, 2, head, tree, false, false)).Round.Binding;

        var result = await RunAsync();
        Assert.False(executed);
        Assert.False(result.Passed);
        Assert.Equal(FaultKind.Check, result.FaultKind);
    }

    [Fact]
    public async Task IgnoredEscapingSymlinkCreatedDuringCheckIsRejectedInFinalAudit()
    {
        await OpenAsync(["python3", "-c", "import os; os.symlink('../../outside', 'ignored-link')"]);
        // Add .gitignore for ignored-link so git add --all ignores it, proving the filesystem audit catches it.
        await GitAsync("checkout", "--force", _binding.HeadSha.Value);
        await File.WriteAllTextAsync(Path.Combine(Repo, ".gitignore"), "ignored-link\n");
        await GitAsync("add", ".gitignore");
        await GitAsync("commit", "-m", "ignore link");
        var head = new GitRevision(await GitAsync("rev-parse", "HEAD"));
        var tree = EvidenceWorktree.TreeDigest(await GitAsync("rev-parse", "HEAD^{tree}"));
        await GitAsync("switch", "--detach", _binding.BaseSha.Value);
        File.WriteAllText(Path.Combine(Repo, "tracked"), "agent dirty");
        File.WriteAllText(Path.Combine(Repo, "agent-only"), "untracked");

        var policy = await _services.GetRequiredService<IPolicyEngine>()
            .GetEffectiveAsync(_project, _binding.BaseSha, CancellationToken.None);
        var coordinator = _services.GetRequiredService<VerificationRoundCoordinator>();
        _binding = (await coordinator.OpenAsync(policy, "owner/repo", 12, 2, head, tree, false, false)).Round.Binding;

        var result = await RunAsync();
        Assert.False(result.Passed);
        Assert.True(result.TreeMutated);
        Assert.Equal(FaultKind.Check, result.FaultKind);
    }

    [Fact]
    public async Task ContainedRelativeSymlinkInsideCheckoutIsAllowed()
    {
        await OpenAsync(["python3", "-c", "assert open('sub/link').read() == 'head'"]);
        await GitAsync("checkout", "--force", _binding.HeadSha.Value);
        Directory.CreateDirectory(Path.Combine(Repo, "sub"));
        File.CreateSymbolicLink(Path.Combine(Repo, "sub", "link"), "../tracked");
        await GitAsync("add", "sub/link");
        await GitAsync("commit", "-m", "add contained symlink");
        var head = new GitRevision(await GitAsync("rev-parse", "HEAD"));
        var tree = EvidenceWorktree.TreeDigest(await GitAsync("rev-parse", "HEAD^{tree}"));
        await GitAsync("switch", "--detach", _binding.BaseSha.Value);
        File.WriteAllText(Path.Combine(Repo, "tracked"), "agent dirty");
        File.WriteAllText(Path.Combine(Repo, "agent-only"), "untracked");

        var policy = await _services.GetRequiredService<IPolicyEngine>()
            .GetEffectiveAsync(_project, _binding.BaseSha, CancellationToken.None);
        var coordinator = _services.GetRequiredService<VerificationRoundCoordinator>();
        _binding = (await coordinator.OpenAsync(policy, "owner/repo", 12, 2, head, tree, false, false)).Round.Binding;

        var result = await RunAsync();
        Assert.True(result.Passed, await LogAsync(result));
        Assert.Null(result.FaultKind);
    }

    public void Dispose()
    {
        _services?.Dispose();
        _root.Delete(recursive: true);
    }
}

public sealed class EvidenceMaskerRegistrationTests
{
    private static string Mask(StreamingSecretMasker masker, string text) => masker.ProcessChunk(text) + masker.Flush();

    [Fact]
    public void WithoutAnyVaultTheEvidenceMaskerHasNothingToMask()
    {
        using var services = new ServiceCollection().AddNoeEvidenceRunner().BuildServiceProvider();
        Assert.Equal("plain output", Mask(services.GetRequiredService<Func<StreamingSecretMasker>>()(), "plain output"));
    }

    [Fact]
    public async Task EvidenceMaskerMasksVaultValuesAndTheirEncodedForms()
    {
        const string secret = "sk_evidence_secret_42";
        var policy = Substitute.For<IPolicyEngine>();
        policy.AuthorizeAsync(Arg.Any<Principal>(), Arg.Any<Capability>(), Arg.Any<ResourceRef>(), Arg.Any<CancellationToken>())
            .Returns(ValueTask.FromResult(new Decision(true)));
        using var services = new ServiceCollection()
            .AddSingleton(policy)
            .AddNoeVaultService()
            .AddNoeEvidenceRunner()
            .BuildServiceProvider();
        var vault = services.GetRequiredService<Noe.Secrets.Service.VaultService>();
        Assert.True((await vault.WriteAsync(new Principal(PrincipalKind.System), SecretScope.Global, null, "ci_token",
            System.Text.Encoding.UTF8.GetBytes(secret), CancellationToken.None)).IsSuccess);

        var base64 = Convert.ToBase64String(System.Text.Encoding.UTF8.GetBytes(secret));
        var masker = services.GetRequiredService<Func<StreamingSecretMasker>>()();
        Assert.Equal("raw=*** b64=*** url=***", Mask(masker, $"raw={secret} b64={base64} url={Uri.EscapeDataString(secret)}"));
    }

    [Fact]
    public void AVaultThatCannotSupplyAMaskerFailsClosed()
    {
        using var services = new ServiceCollection()
            .AddSingleton(Substitute.For<IVaultService>())
            .AddNoeEvidenceRunner()
            .BuildServiceProvider();
        var factory = services.GetRequiredService<Func<StreamingSecretMasker>>();
        Assert.Throws<InvalidOperationException>(() => factory());
    }
}
