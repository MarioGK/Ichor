using System.Diagnostics;
using System.Net;
using System.Net.Http.Json;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Time.Testing;
using Noe.Abstractions.Agents;
using Noe.Abstractions.Events;
using Noe.Abstractions.Policy;
using Noe.Abstractions.Queues;
using Noe.Contracts.Agents;
using Noe.Contracts.Events;
using Noe.Contracts.Policy;
using Noe.Data.Configurations;
using Noe.Data.Journals;
using Noe.Data.Writers;
using Noe.Events.Bus;
using Noe.Git.Runner;
using Noe.Git.Worktrees;
using Noe.GitHub.Cleanup;
using Noe.GitHub.Evidence;
using Noe.GitHub.Merge;
using Noe.GitHub.Verification;
using Noe.Ledger;
using Noe.Primitives;
using Noe.Queues.Engine;
using NSubstitute;

namespace Noe.UnitTests.GitHub;

public sealed class GitHubMergeHardeningTests : IDisposable
{
    private static readonly DateTimeOffset Now = DateTimeOffset.UnixEpoch.AddDays(30);
    private static readonly Sha256Digest Tree = Sha256Digest.Compute("hardening-tree");
    private static readonly Sha256Digest Env = Sha256Digest.Compute("hardening-env");
    private static readonly Sha256Digest Artifact = Sha256Digest.Compute("hardening-log");
    private static readonly GitRevision Head = GitRevision.New();
    private static readonly CheckSourceIdentity ExternalSource = new("ci / test", "github-actions");
    private static readonly PolicySnapshot Policy = new(
        ProjectId.New(), GitRevision.New(), Sha256Digest.Compute("hardening-policy"),
        new(true, "squash", true, true, 3, ["build"], [new(ExternalSource.Name, ExternalSource.AppSlug)]),
        [], new Dictionary<HandlerId, IReadOnlyList<Capability>>(), []);

    private readonly DirectoryInfo _root = Directory.CreateTempSubdirectory("noe-gh-hardening-");

    public void Dispose() => _root.Delete(recursive: true);

    [Fact]
    public void AddNoeGitHubMergeRegistersSharedCloneLockRegistrySingleton()
    {
        using var standalone = new ServiceCollection()
            .AddNoeGitHubMerge()
            .BuildServiceProvider();

        var first = standalone.GetService<CloneLockRegistry>();
        var second = standalone.GetService<CloneLockRegistry>();
        Assert.NotNull(first);
        Assert.Same(first, second);

        using var mergeThenEvidence = new ServiceCollection()
            .AddNoeGitHubMerge()
            .AddNoeEvidenceRunner()
            .BuildServiceProvider();
        Assert.Same(
            mergeThenEvidence.GetRequiredService<CloneLockRegistry>(),
            mergeThenEvidence.GetRequiredService<CloneLockRegistry>());
        Assert.Single(mergeThenEvidence.GetServices<CloneLockRegistry>());

        using var evidenceThenMerge = new ServiceCollection()
            .AddNoeEvidenceRunner()
            .AddNoeGitHubMerge()
            .BuildServiceProvider();
        Assert.Same(
            evidenceThenMerge.GetRequiredService<CloneLockRegistry>(),
            evidenceThenMerge.GetRequiredService<CloneLockRegistry>());
        Assert.Single(evidenceThenMerge.GetServices<CloneLockRegistry>());
    }

    [Fact]
    public async Task PostMergeCleanupResolvedFromAddNoeGitHubMergeSharesContainerCloneLockRegistry()
    {
        const string repo = "owner/repo";
        const string baseBranch = "main";
        const string topicBranch = "noe/topic";
        const int prNumber = 42;
        var project = ProjectId.New();
        var mergeCommit = GitRevision.New();
        var term = AuthorityTerm.New();

        var repoDir = Directory.CreateDirectory(Path.Combine(_root.FullName, "repo")).FullName;
        var git = new GitProcessRunner();
        async Task<string> RunGit(params string[] args)
        {
            var result = await git.RunAsync(repoDir, args);
            Assert.True(result.ExitCode == 0, result.Stderr);
            return result.Stdout.Trim();
        }

        await RunGit("init", "-b", baseBranch);
        await RunGit("config", "user.name", "Noe Tests");
        await RunGit("config", "user.email", "noe@example.invalid");
        await RunGit("config", "commit.gpgSign", "false");
        await RunGit("commit", "--allow-empty", "-m", "base");
        var baseSha = GitRevision.Parse(await RunGit("rev-parse", "HEAD"));
        await RunGit("checkout", "-b", topicBranch);
        await File.WriteAllTextAsync(Path.Combine(repoDir, "change.txt"), "landed");
        await RunGit("add", "change.txt");
        await RunGit("commit", "-m", "topic");
        var headSha = GitRevision.Parse(await RunGit("rev-parse", "HEAD"));
        await RunGit("checkout", baseBranch);
        await RunGit("merge", "--squash", headSha.Value);
        await RunGit("commit", "-m", "squash");
        await RunGit("update-ref", $"refs/remotes/origin/{baseBranch}", "HEAD");

        var prState = new GitHubPullRequestState(repo, prNumber, headSha.Value, baseSha.Value, baseBranch,
            "merged", true, true, "clean", mergeCommit.Value);
        var app = Substitute.For<IGitHubAppClient>();
        app.GetPullRequestAsync(repo, prNumber, Arg.Any<CancellationToken>()).Returns(prState);

        var contexts = Substitute.For<IMergeContextProvider>();
        contexts.GetAsync(project, Arg.Any<GitHubPullRequestState>(), repo, topicBranch, Arg.Any<CancellationToken>())
            .Returns(new MergeContext(WorkspaceId.New(), false, true, false, [ThreadId.New()], repoDir));

        var dbPath = Path.Combine(_root.FullName, "merge.db");
        using var forge = new MergedPullHandler(repo, baseBranch, topicBranch, baseSha.Value, headSha.Value, mergeCommit.Value);

        // Intentionally do NOT register CloneLockRegistry manually and do NOT call AddNoeEvidenceRunner().
        await using var services = new ServiceCollection()
            .AddSingleton<ICommitNotifier, CommitNotifier>()
            .AddSingleton<ISqliteWriteExecutor>(sp => new MainSqliteWriterActor(
                dbPath, sp.GetRequiredService<ICommitNotifier>(), new() { MaxBatchDelay = TimeSpan.Zero }))
            .AddSingleton(app)
            .AddSingleton(Substitute.For<IPolicyEngine>())
            .AddSingleton(contexts)
            .AddSingleton(Substitute.For<IFreezeStateProvider>())
            .AddNoeQueueEngine()
            .AddNoeEventBus()
            .AddNoeLedger(() => term)
            .AddNoeJournals(o => o.DataDirectory = _root.FullName)
            .AddNoeGitHubMerge(builder => builder.ConfigurePrimaryHttpMessageHandler(() => forge))
            .BuildServiceProvider();

        await services.GetRequiredService<LedgerSchemaInitializer>().InitializeAsync();
        await using (var model = new MergeIntentSchema())
        {
            var sql = model.Database.GenerateCreateScript();
            await services.GetRequiredService<ISqliteWriteExecutor>().ExecuteAsync(async (unit, ct) =>
            {
                await QueueSchemaInitializer.InitializeAsync(unit.Connection, unit.Transaction, ct);
                using var command = unit.Connection.CreateCommand();
                command.Transaction = unit.Transaction;
                command.CommandText = sql;
                return await command.ExecuteNonQueryAsync(ct);
            });
        }

        var roundKey = RoundKey.Create(project, repo, prNumber, headSha, baseSha, Policy.Digest, 1);
        var effectId = EffectId.New();
        var nowMs = Now.ToUnixTimeMilliseconds();
        await services.GetRequiredService<ISqliteWriteExecutor>().ExecuteAsync((unit, _) =>
        {
            using var insert = unit.Connection.CreateCommand();
            insert.Transaction = unit.Transaction;
            insert.CommandText = """
                INSERT INTO merge_intents (merge_intent_id, request_id, round_key, project_id, repository_id,
                    pr_number, base_branch, expected_head_sha, expected_base_sha, policy_digest, method,
                    is_merge_group, status, update_attempts, effect_id, merge_commit_sha,
                    authority_term, created_at_ms, updated_at_ms)
                VALUES ($round, $request, $round, $project, $repo, $number, $base, $head, $baseSha, $policy,
                    'squash', 0, 'merged', 0, $effect, $commit, $term, $now, $now)
                """;
            void Param(string name, object value)
            {
                var p = insert.CreateParameter();
                p.ParameterName = name;
                p.Value = value;
                insert.Parameters.Add(p);
            }
            Param("$round", roundKey.Value);
            Param("$request", RequestId.New().Value);
            Param("$project", project.Value);
            Param("$repo", repo);
            Param("$number", prNumber);
            Param("$base", baseBranch);
            Param("$head", headSha.Value);
            Param("$baseSha", baseSha.Value);
            Param("$policy", Policy.Digest.Value);
            Param("$effect", effectId.Value);
            Param("$commit", mergeCommit.Value);
            Param("$term", term.Value);
            Param("$now", nowMs);
            return ValueTask.FromResult(insert.ExecuteNonQuery());
        });

        var containerLocks = services.GetRequiredService<CloneLockRegistry>();
        var cleanup = services.GetRequiredService<PostMergeCleanupService>();
        var commonDir = await new GitWorktreeManager(git, containerLocks).GetCommonDirectoryAsync(repoDir);
        var linkedWorktree = Path.Combine(_root.FullName, "linked-wt");

        Task<NoeResult<CleanupOutcome>> cleanupTask;
        await using (await containerLocks.AcquireAsync(commonDir))
        {
            cleanupTask = cleanup.CleanupAfterMergeAsync(project, repo, prNumber, headSha, baseBranch);
            await Task.Delay(120);
            Assert.False(cleanupTask.IsCompleted);

            // Check out the branch while holding the container's CloneLockRegistry lock.
            await RunGit("worktree", "add", "--quiet", "--", linkedWorktree, topicBranch);
            await Task.Delay(50);
            Assert.False(cleanupTask.IsCompleted);
        }

        var outcome = (await cleanupTask.WaitAsync(TimeSpan.FromSeconds(10))).Value;
        Assert.False(outcome.LocalRefDeleted);
        Assert.Equal(headSha.Value, await RunGit("rev-parse", topicBranch));
        Assert.Contains("in use", outcome.SkipReason, StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public async Task ProofOfWorkBuildSucceedsAfterMutatedFailedAttemptIsSupersededByCleanPassingRetry()
    {
        var (coordinator, store, cas) = CreateVerificationHarness();
        var binding = (await coordinator.OpenAsync(Policy, "owner/repo", 11, 1, Head, Tree, false, false)).Round.Binding;

        // Attempt 1 mutates the worktree (TreeShaAfter != TreeShaBefore) and fails the round.
        var mutated = await VerificationRoundReceipts.StageAsync(cas, binding,
            MakeCheck(treeAfter: Sha256Digest.Compute("mutated-tree"), faultKind: FaultKind.Check));
        var failed = await coordinator.RecordCheckAsync(binding, mutated, 1);
        Assert.Equal(VerificationReason.MutatedTree, failed.Reason);
        Assert.Equal(VerificationState.Failed, failed.Snapshot.VerificationState);
        Assert.Single(failed.Round.CheckResults);

        await coordinator.RecordEvidenceAsync(binding, MakeEvidence(binding, EvidenceKind.Qa));
        await coordinator.RecordEvidenceAsync(binding, MakeEvidence(binding, EvidenceKind.Review));
        var stillFailed = await coordinator.RecordExternalCheckAsync(binding, MakeExternal(binding));
        Assert.Equal(VerificationState.Failed, stillFailed.Snapshot.VerificationState);

        // Attempt 2 runs cleanly and transitions the round to Verified while attempt 1 stays in CheckResults.
        var clean = await VerificationRoundReceipts.StageAsync(cas, binding, MakeCheck());
        var verified = await coordinator.RecordCheckAsync(binding, clean, 2);
        Assert.Equal(VerificationState.Verified, verified.Snapshot.VerificationState);
        Assert.Equal(2, verified.Round.CheckResults.Length);

        var loaded = Assert.IsType<VerificationRound>(await store.GetAsync(binding.RoundKey));
        var built = ProofOfWorkPacketBuilder.Build(loaded, PowId.New(), WorkItemId.New(), [], Now);
        Assert.True(built.IsSuccess, built.Error?.Message);

        var packet = built.Value;
        Assert.Equal(VerificationState.Verified, packet.VerificationState);
        Assert.Equal(2, packet.Evidence.Count);
        Assert.True(packet.Evidence[0].TreeMutated);
        Assert.False(packet.Evidence[0].Passed);
        Assert.False(packet.Evidence[1].TreeMutated);
        Assert.True(packet.Evidence[1].Passed);
        Assert.Contains(packet.Facts, f => f.EvidenceId == mutated.EvidenceId && f.Verdict == EvidenceVerdict.Failed);
        Assert.Contains(packet.Facts, f => f.EvidenceId == clean.EvidenceId && f.Verdict == EvidenceVerdict.Passed);
    }

    [Fact]
    public async Task ProofOfWorkBuildStillRejectsMutatedCheckMarkedPassedAndUnsupersededMutatedRound()
    {
        var (coordinator, _, cas) = CreateVerificationHarness();
        var binding = (await coordinator.OpenAsync(Policy, "owner/repo", 12, 1, Head, Tree, false, false)).Round.Binding;

        // (a) A mutated check with no clean passing retry must never build as a Verified packet.
        var mutated = await VerificationRoundReceipts.StageAsync(cas, binding,
            MakeCheck(treeAfter: Sha256Digest.Compute("mutated-only"), faultKind: FaultKind.Check));
        await coordinator.RecordCheckAsync(binding, mutated, 1);
        await coordinator.RecordEvidenceAsync(binding, MakeEvidence(binding, EvidenceKind.Qa));
        await coordinator.RecordEvidenceAsync(binding, MakeEvidence(binding, EvidenceKind.Review));
        var unverified = await coordinator.RecordExternalCheckAsync(binding, MakeExternal(binding));
        Assert.Equal(VerificationState.Failed, unverified.Snapshot.VerificationState);

        var forgedVerifiedRound = unverified.Round with
        {
            Snapshot = unverified.Snapshot with { VerificationState = VerificationState.Verified }
        };
        var rejectedUnverified = ProofOfWorkPacketBuilder.Build(forgedVerifiedRound, PowId.New(), WorkItemId.New(), [], Now);
        Assert.False(rejectedUnverified.IsSuccess);
        Assert.Equal(NoeErrorCode.ValidationFailed, rejectedUnverified.Error?.Code);

        // (b) A mutated check whose immutable evidence record falsely claims Passed must be rejected.
        var forgedEvidence = unverified.Snapshot.Evidence
            .Select(e => e.EvidenceId == mutated.EvidenceId ? e with { Verdict = EvidenceVerdict.Passed } : e)
            .ToArray();
        var forgedPassedRound = unverified.Round with
        {
            Snapshot = unverified.Snapshot with
            {
                Evidence = forgedEvidence,
                VerificationState = VerificationState.Verified
            }
        };
        var rejectedForgedPassed = ProofOfWorkPacketBuilder.Build(forgedPassedRound, PowId.New(), WorkItemId.New(), [], Now);
        Assert.False(rejectedForgedPassed.IsSuccess);
        Assert.Equal(NoeErrorCode.ValidationFailed, rejectedForgedPassed.Error?.Code);

        var reducer = new VerificationRoundReducer(expectedExternalChecks: [ExternalSource], treeDigest: Tree);
        var rejectedViaReducer = reducer.BuildProofOfWork(
            forgedPassedRound.Snapshot, PowId.New(), WorkItemId.New(), Tree, [mutated], [], Now);
        Assert.False(rejectedViaReducer.IsSuccess);
        Assert.Equal(NoeErrorCode.ValidationFailed, rejectedViaReducer.Error?.Code);
    }

    [Fact]
    public void SymlinkDagFanOutIsRejectedQuicklyWithoutExponentialExpansion()
    {
        if (!OperatingSystem.IsLinux() && !OperatingSystem.IsMacOS())
            return;

        var checkout = Directory.CreateDirectory(Path.Combine(_root.FullName, "symlink-dag")).FullName;
        File.CreateSymbolicLink(Path.Combine(checkout, "l19"), ".");
        for (var i = 18; i >= 0; i--)
        {
            var next = $"l{i + 1}";
            File.CreateSymbolicLink(Path.Combine(checkout, $"l{i}"), $"{next}/{next}/{next}/{next}");
        }

        var sw = Stopwatch.StartNew();
        Assert.Throws<UnauthorizedAccessException>(() =>
            EvidenceWorktree.EnsureNoEscapingSymlinksInCheckout(checkout));
        sw.Stop();

        Assert.True(sw.Elapsed < TimeSpan.FromSeconds(1),
            $"Expected symlink DAG rejection in under 1s, took {sw.Elapsed.TotalMilliseconds:F1}ms.");
    }

    [Fact]
    public void ContainedSymlinksAndBoundedDagPassWhileCyclicAndEscapingSymlinksFail()
    {
        if (!OperatingSystem.IsLinux() && !OperatingSystem.IsMacOS())
            return;

        // Valid contained symlinks and a bounded DAG (total expansions = 7 <= 40) must pass.
        var valid = Directory.CreateDirectory(Path.Combine(_root.FullName, "symlink-valid")).FullName;
        var sub = Directory.CreateDirectory(Path.Combine(valid, "sub")).FullName;
        File.WriteAllText(Path.Combine(valid, "tracked.txt"), "ok");
        File.CreateSymbolicLink(Path.Combine(sub, "link"), "../tracked.txt");
        File.CreateSymbolicLink(Path.Combine(valid, "d2"), ".");
        File.CreateSymbolicLink(Path.Combine(valid, "d1"), "d2/d2");
        File.CreateSymbolicLink(Path.Combine(valid, "d0"), "d1/d1");
        File.CreateSymbolicLink(Path.Combine(valid, "shared-a"), "sub/link");
        File.CreateSymbolicLink(Path.Combine(valid, "shared-b"), "sub/link");
        EvidenceWorktree.EnsureNoEscapingSymlinksInCheckout(valid);

        // Cyclic symlinks must still fail.
        var cyclic = Directory.CreateDirectory(Path.Combine(_root.FullName, "symlink-cyclic")).FullName;
        File.CreateSymbolicLink(Path.Combine(cyclic, "a"), "b");
        File.CreateSymbolicLink(Path.Combine(cyclic, "b"), "a");
        Assert.Throws<UnauthorizedAccessException>(() =>
            EvidenceWorktree.EnsureNoEscapingSymlinksInCheckout(cyclic));

        // Escaping symlink (including via a valid cached directory symlink) must still fail.
        var escaping = Directory.CreateDirectory(Path.Combine(_root.FullName, "symlink-escape")).FullName;
        Directory.CreateDirectory(Path.Combine(escaping, "dir"));
        File.CreateSymbolicLink(Path.Combine(escaping, "dir-link"), "dir");
        File.CreateSymbolicLink(Path.Combine(escaping, "escape"), "dir-link/../..");
        Assert.Throws<UnauthorizedAccessException>(() =>
            EvidenceWorktree.EnsureNoEscapingSymlinksInCheckout(escaping));
    }

    private (VerificationRoundCoordinator Coordinator, IVerificationRoundStore Store, AttachmentCasStore Cas)
        CreateVerificationHarness()
    {
        var ledger = Substitute.For<IExecutionLedger>();
        var clock = new FakeTimeProvider(Now);
        var store = new InMemoryVerificationRoundStore(ledger);
        var casDir = Directory.CreateDirectory(Path.Combine(_root.FullName, "cas-" + Guid.NewGuid().ToString("N"))).FullName;
        var cas = new AttachmentCasStore(new() { DataDirectory = casDir });
        var coordinator = new VerificationRoundCoordinator(store, new(), clock, cas);
        return (coordinator, store, cas);
    }

    private static EvidenceCheckResult MakeCheck(
        string name = "build",
        int exitCode = 0,
        Sha256Digest? treeAfter = null,
        FaultKind? faultKind = null) =>
        new(EvidenceId.New(), name, "dotnet " + name, exitCode, TimeSpan.FromSeconds(1), Env,
            Sha256Digest.Compute("def"), Sha256Digest.Compute("deps"), Tree, treeAfter ?? Tree,
            [Artifact], faultKind, Now);

    private static EvidenceRecord MakeEvidence(RoundBinding binding, EvidenceKind kind, int attempt = 1) =>
        new(EvidenceId.New(), binding.RoundKey, kind, kind.ToString(), attempt, binding.HeadSha, Tree,
            binding.PolicyDigest, Env, EvidenceVerdict.Passed, [], null, Now);

    private static ExternalCheckRecord MakeExternal(RoundBinding binding, int attempt = 1) =>
        new(EvidenceId.New(), ExternalSource, attempt, binding.HeadSha, EvidenceVerdict.Passed, null, Now);

    private sealed class MergeIntentSchema : DbContext
    {
        protected override void OnConfiguring(DbContextOptionsBuilder builder) =>
            builder.UseSqlite("Data Source=:memory:");

        protected override void OnModelCreating(ModelBuilder builder) =>
            builder.ApplyConfiguration(new MergeIntentEntityConfiguration());
    }

    private sealed class MergedPullHandler(
        string repository,
        string baseBranch,
        string headBranch,
        string baseSha,
        string headSha,
        string mergeCommitSha) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            if (request.RequestUri?.AbsolutePath == "/graphql")
            {
                return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = JsonContent.Create(new
                    {
                        data = new
                        {
                            repository = new
                            {
                                id = "R_1",
                                deleteBranchOnMerge = true,
                                defaultBranchRef = new { name = baseBranch },
                                pullRequest = new
                                {
                                    id = "PR_1",
                                    headRefName = headBranch,
                                    headRefOid = headSha,
                                    headRepository = new { nameWithOwner = repository },
                                    baseRefName = baseBranch,
                                    baseRefOid = baseSha,
                                    reviewDecision = "APPROVED",
                                    merged = true,
                                    mergeCommit = new { oid = mergeCommitSha },
                                    mergeQueueEntry = (object?)null
                                }
                            }
                        }
                    })
                });
            }

            return Task.FromResult(new HttpResponseMessage(HttpStatusCode.NotFound));
        }
    }
}
