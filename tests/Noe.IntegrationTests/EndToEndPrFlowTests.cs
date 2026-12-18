using System.Text.Json.Nodes;
using Noe.Contracts.Agents;
using Noe.Contracts.Events;
using Noe.Contracts.Mesh;
using Noe.Contracts.Policy;
using Noe.GitHub.Evidence;
using Noe.GitHub.Merge;
using Noe.GitHub.Verification;
using Noe.Ledger;
using Noe.Policy.Engine;
using Noe.Primitives;
using ContractRole = Noe.Contracts.Agents.SpecialistRole;

using static Noe.IntegrationTests.PrFlowFixtures;

namespace Noe.IntegrationTests;

/// <summary>Shared inputs for the T10/T22 PR-flow tests.</summary>
internal static class PrFlowFixtures
{
    public static readonly TimeSpan Deadline = TimeSpan.FromSeconds(30);

    public static readonly Dictionary<string, string?> Feature = new()
    {
        ["src/greeting.txt"] = "hello from noe\n",
        ["tests/greeting.test.txt"] = "expect: hello from noe\n",
    };
}

/// <summary>
/// T10 + T22 (plan §25.7): the default PR flow end to end over real SQLite, Git, Jint, V01/V03, G01–G02d and Mode A,
/// with only GitHub (HTTP) and the LLM faked. Each test owns a temp directory; nothing reaches the network. The
/// scenarios are split over several classes so xUnit runs them in parallel.
/// </summary>
public sealed class EndToEndPrFlowTests
{
    [Fact]
    public async Task HappyPath_SignedWebhookToMergedPr_VerifiesOnceMergesOnceCleansUp_AndSuppressesSelfFeedback()
    {
        await using var h = await PrFlowHarness.CreateAsync();
        var head = await h.CodeAndOpenPullRequestAsync(Feature, "Add greeting");

        // A03 before the PR: PM → Coding → QA + Review, all through the fake LLM.
        Assert.Equal(1, h.Llm.Count(ContractRole.Pm));
        Assert.Equal(1, h.Llm.Count(ContractRole.Coding));
        Assert.Equal(1, h.Llm.Count(ContractRole.Qa));
        Assert.Equal(1, h.Llm.Count(ContractRole.Review));

        // G01: 202 only after the receipt and the inbox item are durable; replay is a 200 duplicate; a changed body
        // under the same delivery ID is a 409.
        var body = h.PullRequestOpenedPayload();
        var accepted = await h.PostWebhookAsync("d-open-1", "pull_request", body);
        Assert.Equal(202, accepted.StatusCode);
        Assert.Equal(1L, await h.CountAsync("SELECT count(*) FROM inbox_receipts"));
        Assert.Equal(1L, await h.CountAsync("SELECT count(*) FROM queue_items WHERE queue_name = 'inbox'"));
        var replay = await h.PostWebhookAsync("d-open-1", "pull_request", body);
        Assert.Equal(200, replay.StatusCode);
        Assert.True(JsonNode.Parse(replay.Body)!["duplicate"]!.GetValue<bool>());
        var tampered = await h.PostWebhookAsync("d-open-1", "pull_request", h.PullRequestOpenedPayload("Add greeting (edited)"));
        Assert.Equal(409, tampered.StatusCode);
        Assert.Equal(1L, await h.CountAsync("SELECT count(*) FROM inbox_receipts"));
        Assert.Equal(1L, await h.CountAsync("SELECT count(*) FROM queue_items WHERE queue_name = 'inbox'"));

        await h.PumpAsync();

        // DefaultPrFlow dispatched gates, QA and Review once each; G02a produced a verified, immutable CAS receipt.
        Assert.Single(h.Bridge.Step("gates"));
        Assert.Single(h.Bridge.Step("qa"));
        Assert.Single(h.Bridge.Step("review"));
        Assert.Equal(2, h.Llm.Count(ContractRole.Qa));
        Assert.Equal(2, h.Llm.Count(ContractRole.Review));
        var round = (await h.LatestRoundAsync())!;
        Assert.Equal(VerificationState.Verified, round.Snapshot.VerificationState);
        Assert.False(round.Snapshot.ProtectedPathTriggered);
        Assert.Equal(head, round.Snapshot.HeadSha);
        Assert.Equal(h.InitialBase, round.Snapshot.BaseSha);
        var check = Assert.Single(h.CheckRuns);
        Assert.True(check.Passed);
        Assert.Equal(round.TreeDigest, check.TreeShaBefore);
        Assert.Equal(round.TreeDigest, check.TreeShaAfter);
        Assert.NotNull(await EvidenceReceipt.ReadVerifiedAsync(h.Stack.Cas, round.Binding, check));
        Assert.All(check.ArtifactDigests, digest => Assert.True(File.Exists(h.Stack.Cas.GetObjectPath(digest))));

        // G02b: exactly one proof_of_work.verified effect, published once.
        Assert.Equal(1L, await h.CountAsync("SELECT count(*) FROM effects WHERE effect_kind = 'proof_of_work.verified'"));
        Assert.Equal("confirmed", await h.ScalarAsync("SELECT effect_state FROM effects WHERE intent_key = $k", ("$k", $"pow-verified:{round.Binding.RoundKey}")));
        Assert.Single(h.DeliveredEvents, e => e.EventType == "proof_of_work.verified");

        // merge.request never reached a GitHub-calling bridge: it only enqueued onto the serialized merge queue.
        Assert.DoesNotContain(h.Bridge.Calls, call => call.Operation == "merge.request");
        Assert.Equal(1L, await h.CountAsync("SELECT count(*) FROM queue_items WHERE queue_name = 'merge' AND ordering_key = $k",
            ("$k", $"repo:{PrFlowHarness.Project}:main")));

        // G02c: strict up-to-date protection, App not a bypass actor, head/base/round pinned → a real squash commit.
        var report = await h.Stack.App.InspectBranchProtectionAsync(PrFlowHarness.Repository, PrFlowHarness.BaseBranch);
        Assert.True(report.Protection.Protected);
        Assert.True(report.Protection.StrictUpToDate);
        Assert.NotEmpty(report.Protection.RequiredStatusChecks);
        Assert.False(report.AppCanBypass);
        Assert.False(report.BypassUnknown);
        var outcome = Assert.Single(h.MergeOutcomes);
        Assert.Equal(MergeStatus.Merged, outcome.Status);
        Assert.Equal(round.Binding.RoundKey, outcome.RoundKey);
        var put = Assert.Single(h.GitHub.MergePuts);
        Assert.Equal(head.Value, put.Sha);
        Assert.Equal("squash", put.Method);
        Assert.Equal(put.MergeCommitSha, outcome.MergeCommitSha?.Value);
        Assert.Equal(put.MergeCommitSha, await h.Git.GitAsync("rev-parse", "refs/heads/main"));
        Assert.Equal(put.MergeCommitSha, await h.Git.GitAsync("rev-parse", "refs/remotes/origin/main"));
        Assert.Equal("hello from noe\n", await h.Git.GitAsync("show", "main:src/greeting.txt") + "\n");
        var mergeEffectId = (string)(await h.ScalarAsync("SELECT effect_id FROM effects WHERE intent_key = $k",
            ("$k", $"merge:{PrFlowHarness.Repository}:{PrFlowHarness.PrNumber}:{round.Binding.RoundKey}")))!;
        Assert.Equal("confirmed", await h.ScalarAsync("SELECT effect_state FROM effects WHERE effect_id = $id", ("$id", mergeEffectId)));
        Assert.Contains($"Noe-Effect: {mergeEffectId}", put.CommitMessage, StringComparison.Ordinal);

        // G02d: the verified tip was deleted remotely (compare-and-delete) and locally (landed in origin/main).
        Assert.Equal([head.Value], h.GitHub.RefDeletes);
        Assert.Null(h.GitHub.RemoteTip);
        Assert.Null(await h.Git.TryRevParseAsync($"refs/heads/{PrFlowHarness.TopicBranch}"));
        Assert.Single(await h.Git.WorktreesAsync());

        // pr.merged (terminal, caused by the merge effect) ran the handler: release candidate + one summary comment.
        var merged = Assert.Single(h.DeliveredEvents, e => e.EventType == "pr.merged");
        Assert.True(merged.IsTerminal);
        Assert.Equal(mergeEffectId, merged.OriginEffectId?.Value);
        Assert.Contains(put.MergeCommitSha, merged.PayloadJson, StringComparison.Ordinal);
        Assert.Single(h.DeliveredEvents, e => e.EventType == "custom.release.candidate");
        var comment = Assert.Single(h.GitHub.Comments);
        Assert.Contains($"Auto-merged PR #{PrFlowHarness.PrNumber} (`{put.MergeCommitSha[..7]}`).", comment, StringComparison.Ordinal);
        var summaryEffect = Assert.Single(h.OriginatedComments);
        Assert.Contains($"<!-- noe:effect:{summaryEffect} -->", comment, StringComparison.Ordinal);
        Assert.Equal(0L, await h.CountAsync("SELECT count(*) FROM queue_items WHERE status IN ('ready', 'leased')"));

        // Self-feedback: GitHub echoes the bot's own comment back; the trusted marker suppresses it, nothing loops.
        var runs = h.ScheduledRuns.Count;
        var echo = await h.PostWebhookAsync("d-echo-1", "issue_comment",
            PrFlowHarness.IssueCommentPayload(PrFlowHarness.BotLogin, "Bot", comment));
        Assert.Equal(202, echo.StatusCode);
        await h.PumpAsync();
        var routed = h.Routings[new EventId("github:d-echo-1")];
        Assert.True(routed.LoopSuppressed);
        Assert.Empty(routed.MatchedHandlers);
        Assert.Equal(runs, h.ScheduledRuns.Count);
        Assert.Single(h.GitHub.Comments);
        Assert.Single(h.GitHub.MergePuts);
        Assert.Empty(h.GitHub.Unexpected);
    }
}

/// <summary>Scenario 2: protected paths, missing grants, unapproved handlers and bad signatures never reach a merge.</summary>
public sealed class PrFlowPolicyBlockTests
{
    [Fact]
    public async Task ProtectedPathChange_IsNeverAutoMerged_EvenWhenGatesQaAndReviewPass()
    {
        await using var h = await PrFlowHarness.CreateAsync();
        await h.CodeAndOpenPullRequestAsync(new Dictionary<string, string?>
        {
            [".github/workflows/ci.yml"] = "name: ci\non: [push]\njobs: {}\n",
            [".noe/policy.toml"] = "schema = 2\n[merge]\nauto_merge = true\nrequired_checks = []\n",
        }, "Loosen CI and policy");

        Assert.Equal(202, (await h.PostWebhookAsync("d-protected-1", "pull_request", h.PullRequestOpenedPayload())).StatusCode);
        await h.PumpAsync();

        var round = (await h.LatestRoundAsync())!;
        Assert.True(round.Snapshot.ProtectedPathTriggered);
        Assert.False(round.Snapshot.ProtectedPathApproved);
        Assert.NotEqual(VerificationState.Verified, round.Snapshot.VerificationState);
        Assert.True(Assert.Single(h.CheckRuns).Passed);
        Assert.Contains(round.Snapshot.Evidence, e => e.Kind == EvidenceKind.Qa && e.Verdict == EvidenceVerdict.Passed);
        Assert.Contains(round.Snapshot.Evidence, e => e.Kind == EvidenceKind.Review && e.Verdict == EvidenceVerdict.Passed);
        Assert.Equal(0L, await h.CountAsync("SELECT count(*) FROM effects WHERE effect_kind = 'proof_of_work.verified'"));
        Assert.Equal(0L, await h.CountAsync("SELECT count(*) FROM queue_items WHERE queue_name = 'merge'"));

        // Even the trusted merge service refuses this exact round without owner approval.
        var refused = await h.Stack.Merge.ExecuteMergeAsync(h.MergeRequestFor(round));
        Assert.Equal(MergeStatus.BlockedByProtectedPath, refused.Value.Status);
        Assert.Empty(h.GitHub.MergePuts);
        Assert.False(h.GitHub.Merged);
    }

    [Fact]
    public async Task HandlerWithoutMergeRequestGrant_IsDeniedBeforeAnythingReachesTheMergeQueue()
    {
        await using var h = await PrFlowHarness.CreateAsync(new PrFlowOptions
        {
            Grants = [.. PrFlowHarness.DefaultGrants.Where(g => g.Name != "merge.request")],
        });
        await h.CodeAndOpenPullRequestAsync(Feature, "Add greeting");
        Assert.Equal(202, (await h.PostWebhookAsync("d-nogrant-1", "pull_request", h.PullRequestOpenedPayload())).StatusCode);
        await h.PumpAsync();

        Assert.Equal(VerificationState.Verified, (await h.LatestRoundAsync())!.Snapshot.VerificationState);
        var pow = Assert.Single(h.ScheduledRuns, r => r.EventId.Value.StartsWith("pow:", StringComparison.Ordinal));
        var failed = (await h.Stack.Executor.GetRunAsync(pow.RunId))!;
        Assert.Equal(EventHandlerRunStatus.Failed, failed.Status);
        Assert.Equal("CapabilityDenied", failed.ErrorCode);
        Assert.Contains("merge.request", failed.ErrorMessage, StringComparison.Ordinal);
        Assert.Equal(0L, await h.CountAsync("SELECT count(*) FROM queue_items WHERE queue_name = 'merge'"));
        Assert.Empty(h.MergeOutcomes);
        Assert.Empty(h.GitHub.MergePuts);
    }

    [Fact]
    public async Task UnapprovedHandler_InactiveUntilApproved_CannotRequestAMerge()
    {
        await using var h = await PrFlowHarness.CreateAsync(new PrFlowOptions { Activation = HandlerActivationStatus.InactiveUntilApproved });
        var payload = new JsonObject
        {
            ["prNumber"] = PrFlowHarness.PrNumber,
            ["headSha"] = new string('a', 40),
            ["roundKey"] = new string('b', 64),
            ["baseRef"] = "main",
        };
        await h.PublishTrustedAsync(new NoeEventEnvelope(new EventId("pow:unapproved"), "proof_of_work.verified", PrFlowHarness.Project,
            PrFlowHarness.Workspace, "noe.verification", h.Clock.GetUtcNow(), null, null, payload.ToJsonString(), EventRouting.React));
        await h.PumpAsync();

        var run = Assert.Single(h.ScheduledRuns);
        var failed = (await h.Stack.Executor.GetRunAsync(run.RunId))!;
        Assert.Equal(EventHandlerRunStatus.Failed, failed.Status);
        Assert.Equal("InactiveUntilApproved", failed.ErrorCode);
        Assert.Empty(h.Bridge.Calls);
        Assert.Equal(0L, await h.CountAsync("SELECT count(*) FROM queue_items WHERE queue_name = 'merge'"));
        Assert.Empty(h.GitHub.MergePuts);
    }

    [Fact]
    public async Task InvalidOrMissingSignature_On_PostHooksGithub_Is401_AndWritesNothing()
    {
        await using var h = await PrFlowHarness.CreateAsync();
        await h.CodeAndOpenPullRequestAsync(Feature, "Add greeting");
        var body = h.PullRequestOpenedPayload();

        Assert.Equal(401, (await h.PostWebhookAsync("d-forged-1", "pull_request", body, "not-the-secret")).StatusCode);
        Assert.Equal(401, (await h.PostWebhookAsync("d-unsigned-1", "pull_request", body, signingSecret: null)).StatusCode);
        await h.PumpAsync();

        Assert.Equal(0L, await h.CountAsync("SELECT count(*) FROM inbox_receipts"));
        Assert.Equal(0L, await h.CountAsync("SELECT count(*) FROM github_inbox_deliveries"));
        Assert.Equal(0L, await h.CountAsync("SELECT count(*) FROM queue_items"));
        Assert.Null(await h.LatestRoundAsync());
        Assert.Empty(h.Bridge.Calls);
    }
}

/// <summary>Scenario 3: the base moves between verification and merge.</summary>
public sealed class PrFlowBaseAdvanceTests
{
    [Fact]
    public async Task BaseAdvancesBeforeMerge_UpdatesBranchWithExpectedHead_BoundedAtThree_NeverMergesAStaleRound()
    {
        await using var h = await PrFlowHarness.CreateAsync();
        var head = await h.CodeAndOpenPullRequestAsync(Feature, "Add greeting");
        h.PauseMergeWorker = true;
        Assert.Equal(202, (await h.PostWebhookAsync("d-race-1", "pull_request", h.PullRequestOpenedPayload())).StatusCode);
        await h.PumpAsync();
        var first = (await h.LatestRoundAsync())!;
        Assert.Equal(VerificationState.Verified, first.Snapshot.VerificationState);
        Assert.Equal(1L, await h.CountAsync("SELECT count(*) FROM queue_items WHERE queue_name = 'merge' AND status = 'ready'"));

        // Another PR lands on main after verification, before the merge worker dispatches.
        await h.GitHub.AdvanceBaseAsync("docs/landed-1.md", "landed elsewhere\n");
        h.PauseMergeWorker = false;
        await h.PumpAsync();

        var moved = Assert.Single(h.MergeOutcomes);
        Assert.Equal(MergeStatus.BaseMoved, moved.Status);
        Assert.Equal(1, moved.UpdateAttempts);
        Assert.Equal([head.Value], h.GitHub.UpdateBranchCalls);
        Assert.Empty(h.GitHub.MergePuts);
        Assert.NotEqual(head.Value, h.GitHub.HeadSha);

        // The verified-but-stale round is refused from now on.
        var stale = await h.Stack.Merge.ExecuteMergeAsync(h.MergeRequestFor(first));
        Assert.Equal(MergeStatus.Conflict, stale.Value.Status);

        // Each fresh round loses the race again; the PR's update budget stops at three.
        for (var attempt = 2; attempt <= 4; attempt++)
        {
            var round = await h.VerifyCurrentHeadAsync();
            Assert.Equal(VerificationState.Verified, round.Snapshot.VerificationState);
            Assert.Equal(h.GitHub.HeadSha, round.Snapshot.HeadSha.Value);
            await h.GitHub.AdvanceBaseAsync($"docs/landed-{attempt}.md", "landed elsewhere\n");
            var outcome = (await h.Stack.Merge.ExecuteMergeAsync(h.MergeRequestFor(round))).Value;
            if (attempt <= 3)
            {
                Assert.Equal(MergeStatus.BaseMoved, outcome.Status);
                Assert.Equal(attempt, outcome.UpdateAttempts);
                Assert.Equal(round.Snapshot.HeadSha.Value, h.GitHub.UpdateBranchCalls[^1]);
            }
            else
            {
                Assert.Equal(MergeStatus.NeedsYou, outcome.Status);
                Assert.Contains("3 update-branch attempts", outcome.Reason, StringComparison.Ordinal);
            }
        }

        Assert.Equal(3, h.GitHub.UpdateBranchCalls.Count);
        Assert.Empty(h.GitHub.MergePuts);
        Assert.False(h.GitHub.Merged);
        Assert.Empty(h.GitHub.Unexpected);
    }
}

/// <summary>Scenario 4 (T22), boundaries A and B: crashes around dispatch, over a reopened file-backed noe.db.</summary>
public sealed class PrFlowCrashAroundDispatchTests
{
    [Fact]
    public async Task BoundaryA_CrashBeforeDispatch_ReviewPlanned_RestartWithSameTermDispatchesOnce()
    {
        await using var h = await PrFlowHarness.CreateAsync();
        await h.CodeAndOpenPullRequestAsync(Feature, "Add greeting");
        var reviewsBefore = h.Llm.Count(ContractRole.Review);
        var term = h.Stack.CurrentTerm();
        Assert.Equal(202, (await h.PostWebhookAsync("d-crash-a", "pull_request", h.PullRequestOpenedPayload())).StatusCode);

        // gates, qa and review are begun in the ledger, none has reached the outside world.
        var arrived = 0;
        var allPlanned = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var killed = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        h.Bridge.BeforeEffect = _ =>
        {
            if (Interlocked.Increment(ref arrived) == 3)
                allPlanned.TrySetResult();
            return killed.Task;
        };
        var pumping = h.PumpAsync();
        await allPlanned.Task.WaitAsync(Deadline);
        Assert.Equal(3L, await h.CountAsync("SELECT count(*) FROM handler_calls WHERE completed = 0"));
        Assert.Equal(reviewsBefore, h.Llm.Count(ContractRole.Review));
        Assert.Empty(h.CheckRuns);

        await h.CrashAsync();
        h.Bridge.BeforeEffect = null;
        killed.SetException(new SimulatedCrashException("process killed before dispatch"));
        Assert.NotNull(await Record.ExceptionAsync(() => pumping));

        await h.ReopenAsync();
        Assert.Equal(term, h.Stack.CurrentTerm());
        await h.PumpAsync();

        Assert.Equal(reviewsBefore + 1, h.Llm.Count(ContractRole.Review));
        Assert.Equal([false, true], h.Bridge.Step("review").Select(c => c.Reattach));
        Assert.Single(h.CheckRuns);
        Assert.Equal(1L, await h.CountAsync("SELECT count(*) FROM effects WHERE effect_kind = 'proof_of_work.verified'"));
        Assert.Equal(MergeStatus.Merged, Assert.Single(h.MergeOutcomes).Status);
        Assert.Single(h.GitHub.MergePuts);
        Assert.Single(h.GitHub.Comments);
    }

    [Fact]
    public async Task BoundaryB_CrashAfterRemoteMergeBeforeRecording_ReconcilesRemotely_NeverRedispatches()
    {
        await using var h = await PrFlowHarness.CreateAsync();
        await h.CodeAndOpenPullRequestAsync(Feature, "Add greeting");
        Assert.Equal(202, (await h.PostWebhookAsync("d-crash-b", "pull_request", h.PullRequestOpenedPayload())).StatusCode);

        var accepted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var killed = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        h.GitHub.AfterMergeAccepted = _ =>
        {
            accepted.TrySetResult();
            return killed.Task;
        };
        var pumping = h.PumpAsync();
        await accepted.Task.WaitAsync(Deadline);
        var round = (await h.LatestRoundAsync())!;
        var intent = $"merge:{PrFlowHarness.Repository}:{PrFlowHarness.PrNumber}:{round.Binding.RoundKey}";
        Assert.Equal("dispatched", await h.ScalarAsync("SELECT effect_state FROM effects WHERE intent_key = $k", ("$k", intent)));

        await h.CrashAsync();
        h.GitHub.AfterMergeAccepted = null;
        killed.SetException(new HttpRequestException("connection reset: process killed"));
        Assert.NotNull(await Record.ExceptionAsync(() => pumping));
        Assert.True(h.GitHub.Merged);
        var put = Assert.Single(h.GitHub.MergePuts);

        // Restart: the dispatched merge is moved to outcome_unknown and resolved by a remote lookup.
        var reconciled = Assert.Single(await h.ReopenAsync());
        Assert.Equal(ReconcileOutcome.Confirmed, reconciled.Outcome);
        Assert.Equal("confirmed", await h.ScalarAsync("SELECT effect_state FROM effects WHERE intent_key = $k", ("$k", intent)));
        Assert.Equal(1L, await h.CountAsync("SELECT attempts FROM effects WHERE intent_key = $k", ("$k", intent)));

        // The redelivered merge item settles from the recorded submission and finishes cleanup exactly once.
        await h.PumpAsync();
        var outcome = Assert.Single(h.MergeOutcomes);
        Assert.Equal(MergeStatus.Merged, outcome.Status);
        Assert.Equal(put.MergeCommitSha, outcome.MergeCommitSha?.Value);
        Assert.Single(h.GitHub.MergePuts);
        Assert.Single(h.DeliveredEvents, e => e.EventType == "pr.merged");
        Assert.Single(h.GitHub.Comments);
        Assert.Null(h.GitHub.RemoteTip);
        Assert.Null(await h.Git.TryRevParseAsync($"refs/heads/{PrFlowHarness.TopicBranch}"));
    }
}

/// <summary>Scenario 4 (T22), boundaries C and D: a crash inside Promise.all and a Mode A term change.</summary>
public sealed class PrFlowCrashInFlightAndTermChangeTests
{
    [Fact]
    public async Task BoundaryC_CrashDuringPromiseAll_GatesAndQaComeFromTheLedger_OnlyReviewResumes()
    {
        await using var h = await PrFlowHarness.CreateAsync();
        await h.CodeAndOpenPullRequestAsync(Feature, "Add greeting");
        var qaBefore = h.Llm.Count(ContractRole.Qa);
        var reviewsBefore = h.Llm.Count(ContractRole.Review);
        Assert.Equal(202, (await h.PostWebhookAsync("d-crash-c", "pull_request", h.PullRequestOpenedPayload())).StatusCode);

        var stack = h.Stack;
        var armed = 1;
        var reviewing = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var killed = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        // Review starts only after gates and qa are settled in the ledger, then dies while the model is running.
        h.Bridge.BeforeEffect = call => call.StepKey == "review" && !call.Reattach
            ? stack.CallLedger.WhenCompletedCallsAsync(2)
            : Task.CompletedTask;
        h.Llm.WhileRunning = role =>
        {
            if (role != ContractRole.Review || Interlocked.Exchange(ref armed, 0) == 0)
                return Task.CompletedTask;
            reviewing.TrySetResult();
            return killed.Task;
        };
        var pumping = h.PumpAsync();
        await reviewing.Task.WaitAsync(Deadline);
        Assert.Equal(2L, await h.CountAsync("SELECT count(*) FROM handler_calls WHERE completed = 1"));
        Assert.Equal(1L, await h.CountAsync("SELECT count(*) FROM handler_calls WHERE completed = 0 AND resumable = 1"));

        await h.CrashAsync();
        h.Bridge.BeforeEffect = null;
        h.Llm.WhileRunning = null;
        killed.SetException(new SimulatedCrashException("process killed during review"));
        Assert.NotNull(await Record.ExceptionAsync(() => pumping));

        await h.ReopenAsync();
        await h.PumpAsync();

        Assert.Single(h.Bridge.Step("gates"));
        Assert.Single(h.Bridge.Step("qa"));
        Assert.Equal([false, true], h.Bridge.Step("review").Select(c => c.Reattach));
        Assert.Equal(qaBefore + 1, h.Llm.Count(ContractRole.Qa));
        Assert.Equal(reviewsBefore + 2, h.Llm.Count(ContractRole.Review));
        Assert.Single(h.CheckRuns);
        Assert.Equal(MergeStatus.Merged, Assert.Single(h.MergeOutcomes).Status);
        Assert.Single(h.GitHub.MergePuts);
        Assert.Single(h.GitHub.Comments);
        Assert.Equal(1L, await h.CountAsync("SELECT count(*) FROM effects WHERE effect_kind = 'github.comment'"));
    }

    [Fact]
    public async Task BoundaryD_ModeARecoveryToNextTerm_FencesStaleDispatch_QuarantinesInFlightMerge_NoDoubleMerge()
    {
        await using var h = await PrFlowHarness.CreateAsync();
        await h.CodeAndOpenPullRequestAsync(Feature, "Add greeting");
        var term = h.Stack.CurrentTerm();
        Assert.Equal(202, (await h.PostWebhookAsync("d-crash-d", "pull_request", h.PullRequestOpenedPayload())).StatusCode);

        var accepted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var killed = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        h.GitHub.AfterMergeAccepted = _ =>
        {
            accepted.TrySetResult();
            return killed.Task;
        };
        var pumping = h.PumpAsync();
        await accepted.Task.WaitAsync(Deadline);
        var round = (await h.LatestRoundAsync())!;
        var intent = $"merge:{PrFlowHarness.Repository}:{PrFlowHarness.PrNumber}:{round.Binding.RoundKey}";
        await h.CrashAsync();
        h.GitHub.AfterMergeAccepted = null;
        killed.SetException(new HttpRequestException("connection reset: anchor lost"));
        Assert.NotNull(await Record.ExceptionAsync(() => pumping));

        // The node restarts into restore quarantine; the owner force-recovers authority to T+1.
        await h.OpenAsync();
        Assert.Equal("dispatched", await h.ScalarAsync("SELECT effect_state FROM effects WHERE intent_key = $k", ("$k", intent)));
        await h.Stack.Authority.QuarantineAsync("restored after an unclean shutdown");
        Assert.False(h.Stack.Authority.IsAuthority);
        Assert.Throws<InvalidOperationException>(() => h.Stack.CurrentTerm());
        var recovered = await h.Stack.Authority.ForceRecoverAsync(
            new AuthorityRecoverRequest(term, PrFlowHarness.Anchor, PrFlowHarness.Anchor, UserId.New(), RequestId.New(), true),
            stepUpVerified: true);
        Assert.True(recovered.IsSuccess, recovered.Error?.Message);
        Assert.Equal(term.Next(), recovered.Value.Term);
        Assert.Equal(term.Next(), h.Stack.CurrentTerm());

        // The T-term merge still in flight was quarantined in the same write unit as the term change.
        Assert.Equal("outcome_unknown", await h.ScalarAsync("SELECT effect_state FROM effects WHERE intent_key = $k", ("$k", intent)));
        Assert.Equal(term.Value, await h.CountAsync("SELECT dispatched_term FROM effects WHERE intent_key = $k", ("$k", intent)));

        // Ledger fencing: nothing may be dispatched under the stale term.
        var probe = await h.Stack.Ledger.PlanAsync(new EffectIntent(new IntentKey("t22:fence-probe"), "github.comment",
            PrFlowHarness.Project, "{}", "t22"));
        Assert.Equal(term.Next(), probe.PlannedTerm);
        await Assert.ThrowsAsync<StaleAuthorityTermException>(() => h.Stack.Ledger.MarkDispatchedAsync(probe.EffectId, term).AsTask());
        await h.Stack.Ledger.FailAsync(probe.EffectId, new EffectFailure("fence probe"));

        // The redelivered T-term merge request is refused by G02c: still one PUT.
        h.Clock.Advance(TimeSpan.FromMinutes(12));
        Assert.Single(await h.Stack.Queue.RecoverExpiredLeasesAsync());
        await h.PumpAsync();
        var blocked = Assert.Single(h.MergeOutcomes);
        Assert.Equal(MergeStatus.BlockedByPolicy, blocked.Status);
        Assert.Single(h.GitHub.MergePuts);

        // Observation, not re-dispatch, settles the quarantined effect; the T+1 re-issue completes from the record.
        var reconciled = Assert.Single(await h.ReconcileInFlightEffectsAsync());
        Assert.Equal(ReconcileOutcome.Confirmed, reconciled.Outcome);
        var settled = (await h.Stack.Merge.ExecuteMergeAsync(h.MergeRequestFor(round))).Value;
        Assert.Equal(MergeStatus.Merged, settled.Status);
        Assert.Equal(Assert.Single(h.GitHub.MergePuts).MergeCommitSha, settled.MergeCommitSha?.Value);
        await h.PumpAsync();
        Assert.Single(h.GitHub.MergePuts);
        Assert.Single(h.DeliveredEvents, e => e.EventType == "pr.merged");
        Assert.Single(h.GitHub.Comments);
        Assert.Equal(term.Next().Value, await h.CountAsync(
            "SELECT dispatched_term FROM effects WHERE effect_kind = 'github.comment' AND effect_state = 'confirmed'"));
    }
}

/// <summary>Scenario 5: duplicate proof_of_work and concurrent evidence for one round.</summary>
public sealed class PrFlowVerificationIdempotencyTests
{
    [Fact]
    public async Task RedeliveredVerification_IsIdempotent_NoSecondVerifiedEffectOrMerge()
    {
        await using var h = await PrFlowHarness.CreateAsync();
        await h.CodeAndOpenPullRequestAsync(Feature, "Add greeting");
        Assert.Equal(202, (await h.PostWebhookAsync("d-dup-1", "pull_request", h.PullRequestOpenedPayload())).StatusCode);
        await h.PumpAsync();
        var round = (await h.LatestRoundAsync())!;
        var check = Assert.Single(h.CheckRuns);
        var qa = round.Snapshot.Evidence.Single(e => e.Kind == EvidenceKind.Qa);
        var review = round.Snapshot.Evidence.Single(e => e.Kind == EvidenceKind.Review);
        var put = Assert.Single(h.GitHub.MergePuts);

        // Identical check results and specialist evidence, redelivered sequentially and concurrently.
        var redelivered = await Task.WhenAll(Enumerable.Range(0, 9).Select(i => (i % 3) switch
        {
            0 => h.Stack.Rounds.RecordCheckAsync(round.Binding, check, 1).AsTask(),
            1 => h.Stack.Rounds.RecordEvidenceAsync(round.Binding, qa).AsTask(),
            _ => h.Stack.Rounds.RecordEvidenceAsync(round.Binding, review).AsTask(),
        }));
        Assert.All(redelivered, d => Assert.Equal(VerificationReason.DuplicateEvidence, d.Reason));
        Assert.Equal(1L, await h.CountAsync("SELECT count(*) FROM effects WHERE effect_kind = 'proof_of_work.verified'"));
        Assert.Equal(0, await h.DispatchVerifiedOutboxAsync());

        // The same proof_of_work.verified delivered again (same event ID) is deduplicated by the bus...
        var original = h.DeliveredEvents.First(e => e.EventType == "proof_of_work.verified");
        var duplicate = await h.PublishTrustedAsync(original);
        Assert.Equal("deduplicated", duplicate.SuppressionReason);

        // ...and a redelivery under a fresh event ID reaches the handler again, but G02c observes the landed merge.
        await h.PublishTrustedAsync(original with { EventId = new EventId($"pow:redelivered:{round.Binding.RoundKey}") });
        await h.PumpAsync();
        Assert.Equal(2, h.MergeOutcomes.Count);
        Assert.All(h.MergeOutcomes, o => Assert.Equal(MergeStatus.Merged, o.Status));
        Assert.All(h.MergeOutcomes, o => Assert.Equal(put.MergeCommitSha, o.MergeCommitSha?.Value));
        Assert.Single(h.GitHub.MergePuts);
        Assert.Equal(2, await h.Git.CommitCountAsync("main"));
        Assert.Single(h.DeliveredEvents, e => e.EventType == "pr.merged");
        Assert.Single(h.GitHub.Comments);
    }

    [Fact]
    public async Task ConcurrentEvidenceForOneRound_PlansExactlyOneVerifiedEffect()
    {
        await using var h = await PrFlowHarness.CreateAsync();
        var head = await h.CodeAndOpenPullRequestAsync(Feature, "Add greeting");
        var round = await h.OpenRoundAsync(PrFlowHarness.PrNumber, head, h.InitialBase);
        await h.RunGatesAsync(round.Binding);

        var binding = round.Binding;
        EvidenceRecord Evidence(EvidenceKind kind) => new(EvidenceId.New(), binding.RoundKey, kind, kind.ToString(), 1, binding.HeadSha,
            round.TreeDigest, binding.PolicyDigest, Sha256Digest.Compute("fake-llm-env"), EvidenceVerdict.Passed, [], null, h.Clock.GetUtcNow());
        var qa = Evidence(EvidenceKind.Qa);
        var review = Evidence(EvidenceKind.Review);
        var decisions = await Task.WhenAll(Enumerable.Range(0, 8).Select(i =>
            h.Stack.Rounds.RecordEvidenceAsync(binding, i % 2 == 0 ? qa : review).AsTask()));

        // First QA and first Review apply (one still awaiting the other, one verifying); the rest are duplicates.
        Assert.Equal(6, decisions.Count(d => d.Reason == VerificationReason.DuplicateEvidence));
        Assert.Equal([VerificationReason.None, VerificationReason.AwaitingChecks],
            decisions.Where(d => d.Reason != VerificationReason.DuplicateEvidence).Select(d => d.Reason).Order());
        Assert.Single(decisions, d => d.Reason == VerificationReason.None && d.Snapshot.VerificationState == VerificationState.Verified);
        Assert.Equal(VerificationState.Verified, (await h.LatestRoundAsync())!.Snapshot.VerificationState);
        Assert.Equal(1L, await h.CountAsync("SELECT count(*) FROM effects WHERE effect_kind = 'proof_of_work.verified'"));
        Assert.Equal(1, await h.DispatchVerifiedOutboxAsync());
        Assert.Equal(0, await h.DispatchVerifiedOutboxAsync());
    }
}

public sealed class SimulatedCrashException(string message) : Exception(message);
