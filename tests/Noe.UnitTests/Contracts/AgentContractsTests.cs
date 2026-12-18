using System.Text.Json;
using Noe.Abstractions.Agents;
using Noe.Contracts.Agents;
using Noe.Primitives;
using Noe.Primitives.Serialization;

namespace Noe.UnitTests.Contracts;

public sealed class AgentContractsTests
{
    private static readonly DateTimeOffset Now = new(2026, 12, 18, 12, 0, 0, TimeSpan.Zero);
    private static readonly JsonSerializerOptions JsonOptions = NoeJsonConventions.Options;

    [Fact]
    public void ProjectBotAndDriveContractsRoundTripWithNoeJsonConventions()
    {
        var projectId = ProjectId.New();
        var workspaceId = WorkspaceId.New();
        var owner = UserId.New();
        var bot = ProjectBotDescriptor.ForProject(
            projectId,
            workspaceId,
            "owner/repo",
            "accent-cyan",
            "main",
            Now);

        string botJson = JsonSerializer.Serialize(bot, JsonOptions);
        Assert.Equal(bot, JsonSerializer.Deserialize<ProjectBotDescriptor>(botJson, JsonOptions));

        var content = "# Bot\nKeep answers concise.";
        var digest = Sha256Digest.Compute(content);
        var doc = new DriveDocument(
            projectId,
            "BOT.md",
            DriveDocumentKind.BotMd,
            version: 3,
            digest,
            content,
            isPrivate: false,
            ownerUserId: null,
            updatedByUserId: owner,
            updatedAtUtc: Now);

        string docJson = JsonSerializer.Serialize(doc, JsonOptions);
        Assert.Contains("\"kind\":\"botMd\"", docJson, StringComparison.Ordinal);
        Assert.Equal(doc, JsonSerializer.Deserialize<DriveDocument>(docJson, JsonOptions));

        var writeRequest = new DriveWriteRequest(
            projectId,
            "NOTES.md",
            DriveDocumentKind.NotesMd,
            expectedVersion: 2,
            "private note",
            isPrivate: true,
            ownerUserId: owner,
            actorUserId: owner,
            requestId: RequestId.New());

        string reqJson = JsonSerializer.Serialize(writeRequest, JsonOptions);
        Assert.Equal(writeRequest, JsonSerializer.Deserialize<DriveWriteRequest>(reqJson, JsonOptions));

        var proposal = new DriveLearningProposal(
            RequestId.New(),
            projectId,
            "TEAM.md",
            DriveDocumentKind.TeamMd,
            BaseVersion: 4,
            digest,
            "# Team\nNew convention",
            "Observed repeated review feedback",
            owner,
            bot.BotId,
            NeedsYouKind.LearningProposal,
            NeedsYouState.Open,
            Now);

        string proposalJson = JsonSerializer.Serialize(proposal, JsonOptions);
        Assert.Contains("\"kind\":\"learningProposal\"", proposalJson, StringComparison.Ordinal);
        Assert.Contains("\"state\":\"open\"", proposalJson, StringComparison.Ordinal);
        Assert.Equal(proposal, JsonSerializer.Deserialize<DriveLearningProposal>(proposalJson, JsonOptions));

        Assert.Throws<JsonException>(() => JsonSerializer.Deserialize<DriveDocumentKind>("0", JsonOptions));
    }

    [Fact]
    public void ProjectBotDescriptorEnforcesDeterministicBotId()
    {
        var projectId = ProjectId.New();
        var workspaceId = WorkspaceId.New();
        var deterministic = ThreadId.ForProjectBot(projectId);

        var first = ProjectBotDescriptor.ForProject(projectId, workspaceId, "org/repo", "accent-lime", "main", Now);
        var second = ProjectBotDescriptor.ForProject(projectId, workspaceId, "org/repo", "accent-lime", "main", Now);
        Assert.Equal(deterministic, first.BotId);
        Assert.Equal(first.BotId, second.BotId);

        Assert.Throws<ArgumentException>(() => new ProjectBotDescriptor(
            projectId,
            ThreadId.New(),
            workspaceId,
            "org/repo",
            "accent-lime",
            "main",
            Now));
    }

    [Fact]
    public void DriveWriteOutcomeEnforcesCasVersionAndConflictCopyInvariants()
    {
        var projectId = ProjectId.New();
        var user = UserId.New();
        var appliedDigest = Sha256Digest.Compute("v2");
        var appliedDoc = new DriveDocument(
            projectId, "TEAM.md", DriveDocumentKind.TeamMd, 2, appliedDigest, "v2",
            isPrivate: false, ownerUserId: null, updatedByUserId: user, updatedAtUtc: Now);

        var applied = DriveWriteOutcome.Applied(appliedDoc);
        Assert.Equal(DriveWriteStatus.Applied, applied.Status);
        Assert.Equal(2, applied.CurrentVersion);
        Assert.Equal(appliedDigest, applied.CurrentDigest);
        Assert.Null(applied.ConflictCopyPath);
        Assert.Equal(applied, JsonSerializer.Deserialize<DriveWriteOutcome>(
            JsonSerializer.Serialize(applied, JsonOptions), JsonOptions));

        Assert.Throws<ArgumentException>(() => new DriveWriteOutcome(
            DriveWriteStatus.Applied, appliedDoc, currentVersion: 3, appliedDigest));
        Assert.Throws<ArgumentException>(() => new DriveWriteOutcome(
            DriveWriteStatus.Applied, appliedDoc, currentVersion: 2, Sha256Digest.Compute("other")));
        Assert.Throws<ArgumentException>(() => new DriveWriteOutcome(
            DriveWriteStatus.Applied, appliedDoc, currentVersion: 2, appliedDigest, conflictCopyPath: "TEAM.conflict.md"));

        var conflictDigest = Sha256Digest.Compute("mine");
        var serverDigest = Sha256Digest.Compute("theirs");
        var conflictDoc = new DriveDocument(
            projectId, "TEAM.conflict-1.md", DriveDocumentKind.TeamMd, 1, conflictDigest, "mine",
            isPrivate: false, ownerUserId: null, updatedByUserId: user, updatedAtUtc: Now,
            conflictOfPath: "TEAM.md", baseVersion: 1);

        var conflict = DriveWriteOutcome.ConflictCopy(conflictDoc, currentVersion: 5, serverDigest);
        Assert.Equal(DriveWriteStatus.ConflictCopyCreated, conflict.Status);
        Assert.Equal("TEAM.conflict-1.md", conflict.ConflictCopyPath);
        Assert.Equal(5, conflict.CurrentVersion);
        Assert.Equal(serverDigest, conflict.CurrentDigest);
        Assert.Equal(conflict, JsonSerializer.Deserialize<DriveWriteOutcome>(
            JsonSerializer.Serialize(conflict, JsonOptions), JsonOptions));

        Assert.Throws<ArgumentException>(() => new DriveWriteOutcome(
            DriveWriteStatus.ConflictCopyCreated, conflictDoc, currentVersion: 5, serverDigest, conflictCopyPath: null));
        Assert.Throws<ArgumentException>(() => new DriveWriteOutcome(
            DriveWriteStatus.ConflictCopyCreated, conflictDoc, currentVersion: 5, serverDigest, conflictCopyPath: "WRONG.md"));
    }

    [Fact]
    public void SpecialistWorkItemFanOutAndLeaseContractsRoundTrip()
    {
        var specialist = new SpecialistContract(
            "coding",
            SpecialistRole.Coding,
            "flash-code",
            "frontier-code",
            ["read_file", "edit_file", "run_command"],
            ["src/**"],
            requiresWorktreeLease: true,
            ["pr_ready", "rework_done", "blocked"],
            maxReturns: 2,
            maxCausationDepth: 8,
            maxDepth: 3,
            maxBudgetUsd: 1.50m,
            maxTokens: 200_000);

        string specJson = JsonSerializer.Serialize(specialist, JsonOptions);
        var specRoundTrip = JsonSerializer.Deserialize<SpecialistContract>(specJson, JsonOptions)!;
        Assert.Equal(specialist.SpecialistKey, specRoundTrip.SpecialistKey);
        Assert.Equal(specialist.Role, specRoundTrip.Role);
        Assert.Equal(specialist.AllowedTools, specRoundTrip.AllowedTools);
        Assert.Equal(specialist.MaxBudgetUsd, specRoundTrip.MaxBudgetUsd);

        var projectId = ProjectId.New();
        var workspaceId = WorkspaceId.New();
        var workItemId = WorkItemId.New();
        var workItem = new WorkItemDescriptor(
            workItemId, workspaceId, projectId, [], ThreadId.ForProjectBot(projectId),
            "Implement C05", "Contracts", WorkItemState.InProgress, SpecialistRole.Coding,
            42, GitRevision.New(), GitRevision.New(), OwnerEpoch.New(), Now, Now);

        string wiJson = JsonSerializer.Serialize(workItem, JsonOptions);
        var wiRoundTrip = JsonSerializer.Deserialize<WorkItemDescriptor>(wiJson, JsonOptions)!;
        Assert.Equal(workItem.WorkItemId, wiRoundTrip.WorkItemId);
        Assert.Equal(workItem.AdditionalProjectIds, wiRoundTrip.AdditionalProjectIds);
        Assert.Equal(workItem.State, wiRoundTrip.State);

        var branch = new FanOutBranchSpec(
            "b1", SpecialistRole.Coding, "flash-code", "Write contracts",
            FanOutIsolation.Fresh, null, ["src/Noe.Primitives"], ["src/Noe.Contracts/Agents"], true, 2);
        var fanOut = new FanOutRequest(
            RequestId.New(), workItemId, projectId, ThreadId.New(), OwnerEpoch.New(),
            FanOutBranchMode.Parallel, FanOutCompletionMode.Quorum, quorumCount: 1,
            maxDepth: 3, causationDepth: 2, [branch], Now);

        string fanOutJson = JsonSerializer.Serialize(fanOut, JsonOptions);
        var fanOutRoundTrip = JsonSerializer.Deserialize<FanOutRequest>(fanOutJson, JsonOptions)!;
        Assert.Equal(fanOut.RequestId, fanOutRoundTrip.RequestId);
        Assert.Equal(fanOut.CompletionMode, fanOutRoundTrip.CompletionMode);
        Assert.Equal(branch.BranchKey, fanOutRoundTrip.Branches[0].BranchKey);

        Assert.Throws<ArgumentOutOfRangeException>(() => new FanOutRequest(
            RequestId.New(), workItemId, projectId, ThreadId.New(), OwnerEpoch.New(),
            FanOutBranchMode.Parallel, FanOutCompletionMode.Quorum, quorumCount: 2,
            maxDepth: 3, causationDepth: 2, [branch], Now));
        Assert.Throws<ArgumentOutOfRangeException>(() => new FanOutRequest(
            RequestId.New(), workItemId, projectId, ThreadId.New(), OwnerEpoch.New(),
            FanOutBranchMode.Parallel, FanOutCompletionMode.All, quorumCount: null,
            maxDepth: 4, causationDepth: 2, [branch], Now));

        var lease = new MutationLease(
            LeaseId.New(), "wt-1", "coding-1", fenceToken: 7, Now, Now.AddMinutes(10),
            isTakeover: true, humanUserId: UserId.New(), threadId: ThreadId.New(), authorityTerm: AuthorityTerm.New());
        Assert.Equal(lease, JsonSerializer.Deserialize<MutationLease>(
            JsonSerializer.Serialize(lease, JsonOptions), JsonOptions));
        Assert.Throws<ArgumentOutOfRangeException>(() => new MutationLease(
            LeaseId.New(), "wt-1", "coding-1", fenceToken: 0, Now, Now.AddMinutes(10)));

        var batch = new FanOutBatchStatus(
            fanOut.RequestId, workItemId, FanOutCompletionMode.Quorum, 1, 1, 0, true, true,
            [new FanOutBranchOutcome("b1", ThreadId.New(), RunId.New(), FanOutBranchStatus.Completed, "pr_ready", GitRevision.New(), null, "ok")],
            Now);
        string batchJson = JsonSerializer.Serialize(batch, JsonOptions);
        var batchRoundTrip = JsonSerializer.Deserialize<FanOutBatchStatus>(batchJson, JsonOptions)!;
        Assert.Equal(batch.RequestId, batchRoundTrip.RequestId);
        Assert.Single(batchRoundTrip.Branches);
    }

    [Fact]
    public void StackTaskFolderAndCheckpointContractsRoundTrip()
    {
        var workItemId = WorkItemId.New();
        var projectId = ProjectId.New();
        var head = GitRevision.New();
        var baseSha = GitRevision.New();
        var policy = Sha256Digest.Compute("policy");
        var roundKey = RoundKey.Create(projectId, "owner/repo", 10, head, baseSha, policy, 1);

        var stack = new PrStackDescriptor(
            workItemId, projectId, "owner/repo", "main", StackMergePolicy.AllOrNone,
            [new PrStackNode(1, 10, "noe/w/1", "main", head, baseSha, roundKey, VerificationState.Verified, false)],
            Now);
        var stackRt = JsonSerializer.Deserialize<PrStackDescriptor>(JsonSerializer.Serialize(stack, JsonOptions), JsonOptions)!;
        Assert.Equal(stack.MergePolicy, stackRt.MergePolicy);
        Assert.Equal(stack.Nodes, stackRt.Nodes);

        var folder = new TaskFolderDescriptor(
            workItemId, WorkspaceId.New(), SandboxId.New(), "/home/node/tasks/t1",
            StackMergePolicy.Independent, LeaseId.New(),
            [new TaskFolderRepoEntry(projectId, "owner/repo", "repo", "wt-1", LeaseId.New(), 10, head, baseSha, roundKey, VerificationState.Pending, 1, false)],
            Now, Now);
        var folderRt = JsonSerializer.Deserialize<TaskFolderDescriptor>(JsonSerializer.Serialize(folder, JsonOptions), JsonOptions)!;
        Assert.Equal(folder.FolderPath, folderRt.FolderPath);
        Assert.Equal(folder.Repositories, folderRt.Repositories);

        var gap = new CheckpointGap("large.bin", CheckpointGapKind.OversizedFile, 60_000_000, "exceeds 50 MB");
        var ckpt = new CheckpointRecord(
            ThreadId.New(), 3, "refs/noe/checkpoints/t/3", head, Sha256Digest.Compute("tree"),
            OwnerEpoch.New(), IsPreRollback: false, [gap], Now);
        var ckptRt = JsonSerializer.Deserialize<CheckpointRecord>(JsonSerializer.Serialize(ckpt, JsonOptions), JsonOptions)!;
        Assert.Equal(ckpt.RefName, ckptRt.RefName);
        Assert.Equal(ckpt.Gaps, ckptRt.Gaps);

        var rollbackReq = new RollbackRequest(
            RequestId.New(), ckpt.ThreadId, "wt-1", 2, fenceTokenOrZero(4), OwnerEpoch.New(), UserId.New(), true);
        var rollbackReqRt = JsonSerializer.Deserialize<RollbackRequest>(JsonSerializer.Serialize(rollbackReq, JsonOptions), JsonOptions)!;
        Assert.Equal(rollbackReq, rollbackReqRt);

        var rollbackOutcome = new RollbackOutcome(
            RollbackStatus.RolledBack, ckpt.ThreadId, 2, ckpt, [gap], $"rollback:{ckpt.ThreadId}:2");
        var rollbackOutcomeRt = JsonSerializer.Deserialize<RollbackOutcome>(JsonSerializer.Serialize(rollbackOutcome, JsonOptions), JsonOptions)!;
        Assert.Equal(rollbackOutcome.Status, rollbackOutcomeRt.Status);
        Assert.Equal(rollbackOutcome.EffectKey, rollbackOutcomeRt.EffectKey);
        Assert.Equal(rollbackOutcome.NonRestorableGaps, rollbackOutcomeRt.NonRestorableGaps);

        static long fenceTokenOrZero(long v) => v;
    }

    [Fact]
    public void ProofOfWorkPacketStrictlySeparatesFactsFromClaims()
    {
        var projectId = ProjectId.New();
        var workItemId = WorkItemId.New();
        var head = GitRevision.New();
        var baseSha = GitRevision.New();
        var policy = Sha256Digest.Compute("policy-v1");
        var tree = Sha256Digest.Compute("tree-v1");
        var env = Sha256Digest.Compute("env-v1");
        var roundKey = RoundKey.Create(projectId, "owner/repo", 12, head, baseSha, policy, 0);
        var evidenceId = EvidenceId.New();
        var artifact = Sha256Digest.Compute("log-bytes");

        var check = new EvidenceCheckResult(
            evidenceId,
            "dotnet-test",
            "dotnet test",
            exitCode: 0,
            duration: TimeSpan.FromSeconds(12.5),
            envDigest: env,
            checkDefinitionDigest: Sha256Digest.Compute("def"),
            dependencyInputsDigest: Sha256Digest.Compute("lock"),
            treeShaBefore: tree,
            treeShaAfter: tree,
            artifactDigests: [artifact],
            faultKind: null,
            executedAtUtc: Now);

        Assert.False(check.TreeMutated);
        Assert.True(check.Passed);

        var mutatedCheck = check with { TreeShaAfter = Sha256Digest.Compute("mutated-tree"), FaultKind = FaultKind.Check };
        Assert.True(mutatedCheck.TreeMutated);
        Assert.False(mutatedCheck.Passed);

        var facts = new List<ProofOfWorkFact>
        {
            new(evidenceId, EvidenceKind.Check, "dotnet-test", "exit=0", EvidenceVerdict.Passed, artifact)
        };
        var claims = new List<ProofOfWorkClaim>
        {
            new("summary", "coding", "All tests pass and contracts are clean.", Now)
        };
        var findings = new List<ReviewFinding>
        {
            new(FindingId.New(), "src/Noe.Contracts/Agents/Foo.cs", 10, FindingSeverity.Low, FindingTriage.Resolved, "style", "ok", null)
        };

        var packet = new ProofOfWorkPacket(
            PowId.New(), roundKey, projectId, workItemId, 12, head, baseSha, tree, policy,
            VerificationState.Verified, facts, claims, [check], findings, Now);

        // Mutating caller lists must not mutate the packet.
        facts.Clear();
        claims.Clear();
        findings.Clear();
        Assert.Single(packet.Facts);
        Assert.Single(packet.Claims);
        Assert.Single(packet.Findings);
        Assert.NotEqual(typeof(ProofOfWorkFact), typeof(ProofOfWorkClaim));

        string json = JsonSerializer.Serialize(packet, JsonOptions);
        using var doc = JsonDocument.Parse(json);
        Assert.True(doc.RootElement.TryGetProperty("facts", out var factsEl));
        Assert.True(doc.RootElement.TryGetProperty("claims", out var claimsEl));
        Assert.Equal(1, factsEl.GetArrayLength());
        Assert.Equal(1, claimsEl.GetArrayLength());
        Assert.True(factsEl[0].TryGetProperty("evidenceId", out _));
        Assert.False(claimsEl[0].TryGetProperty("evidenceId", out _));

        var roundTrip = JsonSerializer.Deserialize<ProofOfWorkPacket>(json, JsonOptions)!;
        Assert.Equal(packet.PowId, roundTrip.PowId);
        Assert.Equal(packet.Facts, roundTrip.Facts);
        Assert.Equal(packet.Claims, roundTrip.Claims);
        Assert.Equal(packet.Findings, roundTrip.Findings);
        Assert.Equal(packet.Evidence[0].EvidenceId, roundTrip.Evidence[0].EvidenceId);
    }

    [Fact]
    public void VerificationRoundSnapshotEnforcesKeyAndStateInvariants()
    {
        var projectId = ProjectId.New();
        var head = GitRevision.New();
        var baseSha = GitRevision.New();
        var policy = Sha256Digest.Compute("policy");
        var env = Sha256Digest.Compute("env");
        var tree = Sha256Digest.Compute("tree");

        var pending = VerificationRoundSnapshot.CreatePending(
            projectId, "owner/repo", 99, 1, head, baseSha, policy,
            isMergeGroup: true, ["build", "test"], Now);

        Assert.True(pending.IsMergeGroup);
        Assert.Equal(VerificationState.Pending, pending.VerificationState);
        Assert.True(pending.HasConsistentEvidence);
        Assert.True(pending.ProtectedPathSatisfied);
        Assert.Equal(0, pending.OpenBlockingFindingsCount);

        var mismatchedKey = RoundKey.Create(projectId, "owner/repo", 99, head, baseSha, policy, 2);
        Assert.Throws<ArgumentException>(() => new VerificationRoundSnapshot(
            mismatchedKey, projectId, "owner/repo", 99, 1, head, baseSha, policy,
            isMergeGroup: false, VerificationState.Pending, ["build"], [], [], [], 0, false, false, Now));

        var matchingEvidence = new EvidenceRecord(
            EvidenceId.New(), pending.RoundKey, EvidenceKind.Check, "build", 1, head, tree, policy, env,
            EvidenceVerdict.Passed, [], null, Now);
        var validCheck = new ExternalCheckRecord(
            EvidenceId.New(), new CheckSourceIdentity("ci/build", "github-actions"), 1, head,
            EvidenceVerdict.Passed, "https://example.test/run/1", Now);
        var findings = new[]
        {
            new ReviewFinding(FindingId.New(), "a.cs", 1, FindingSeverity.High, FindingTriage.Open, "bug", "null deref"),
            new ReviewFinding(FindingId.New(), "b.cs", 2, FindingSeverity.Critical, FindingTriage.Resolved, "sec", "fixed"),
            new ReviewFinding(FindingId.New(), "c.cs", 3, FindingSeverity.Medium, FindingTriage.Open, "perf", "minor")
        };

        var populated = pending with
        {
            Evidence = [matchingEvidence],
            ExternalChecks = [validCheck],
            Findings = findings,
            ProtectedPathTriggered = true,
            ProtectedPathApproved = false
        };

        Assert.True(populated.HasConsistentEvidence);
        Assert.False(populated.ProtectedPathSatisfied);
        Assert.Equal(1, populated.OpenBlockingFindingsCount);

        var selfCheck = validCheck with { Source = new CheckSourceIdentity("noe/proof-of-work", "noe") };
        Assert.False((populated with { ExternalChecks = [selfCheck] }).HasConsistentEvidence);

        var staleHeadEvidence = matchingEvidence with { HeadSha = GitRevision.New() };
        Assert.False((populated with { Evidence = [staleHeadEvidence] }).HasConsistentEvidence);

        string json = JsonSerializer.Serialize(populated, JsonOptions);
        var rt = JsonSerializer.Deserialize<VerificationRoundSnapshot>(json, JsonOptions)!;
        Assert.Equal(populated.RoundKey, rt.RoundKey);
        Assert.Equal(populated.OpenBlockingFindingsCount, rt.OpenBlockingFindingsCount);
        Assert.Equal(populated.ProtectedPathSatisfied, rt.ProtectedPathSatisfied);
        Assert.Equal(populated.Evidence.Count, rt.Evidence.Count);
        Assert.Equal(populated.ExternalChecks.Count, rt.ExternalChecks.Count);
        Assert.Equal(populated.Findings.Count, rt.Findings.Count);
    }

    [Fact]
    public void CheckSourceIdentityUsesNameAndAppSlugEquality()
    {
        var a1 = new CheckSourceIdentity("build", "github-actions");
        var a2 = new CheckSourceIdentity("build", "github-actions");
        var differentApp = new CheckSourceIdentity("build", "circleci");
        var differentName = new CheckSourceIdentity("lint", "github-actions");
        var selfCheck = new CheckSourceIdentity(CheckSourceIdentity.NoeProofOfWorkCheckName, "noe");
        var runnerSelfCheck = new CheckSourceIdentity("build", CheckSourceIdentity.NoeEvidenceRunnerAppSlug);
        var runnerSelfCheckMixedCase = new CheckSourceIdentity("build", "Noe-Evidence-Runner");

        Assert.Equal(a1, a2);
        Assert.Equal(a1.GetHashCode(), a2.GetHashCode());
        Assert.NotEqual(a1, differentApp);
        Assert.NotEqual(a1, differentName);
        Assert.False(a1.IsNoeSelfCheck);
        Assert.True(selfCheck.IsNoeSelfCheck);
        Assert.True(runnerSelfCheck.IsNoeSelfCheck);
        Assert.True(runnerSelfCheckMixedCase.IsNoeSelfCheck);

        Assert.Equal(a1, JsonSerializer.Deserialize<CheckSourceIdentity>(
            JsonSerializer.Serialize(a1, JsonOptions), JsonOptions));
    }

    [Fact]
    public void MergeAndCleanupContractsRoundTripAndAllInterfacesExist()
    {
        var projectId = ProjectId.New();
        var head = GitRevision.New();
        var baseSha = GitRevision.New();
        var policy = Sha256Digest.Compute("policy");
        var roundKey = RoundKey.Create(projectId, "owner/repo", 7, head, baseSha, policy, 0);

        var mergeReq = new MergeRequest(
            RequestId.New(), projectId, "owner/repo", 7, "main", roundKey,
            head, baseSha, policy, AuthorityTerm.New(), IsMergeGroup: false, UserId.New(), Now);
        Assert.Equal(mergeReq, JsonSerializer.Deserialize<MergeRequest>(
            JsonSerializer.Serialize(mergeReq, JsonOptions), JsonOptions));

        var mergeOutcome = new MergeOutcome(
            MergeStatus.EnqueuedInMergeQueue, roundKey, 7, head, null, 1, null, "queued", Now);
        string outcomeJson = JsonSerializer.Serialize(mergeOutcome, JsonOptions);
        Assert.Contains("\"status\":\"enqueuedInMergeQueue\"", outcomeJson, StringComparison.Ordinal);
        Assert.Equal(mergeOutcome, JsonSerializer.Deserialize<MergeOutcome>(outcomeJson, JsonOptions));

        var cleanup = new CleanupOutcome(
            projectId, "owner/repo", 7, head, head, true, true, true, [ThreadId.New()], null, Now);
        var cleanupRt = JsonSerializer.Deserialize<CleanupOutcome>(
            JsonSerializer.Serialize(cleanup, JsonOptions), JsonOptions)!;
        Assert.Equal(cleanup.VerifiedTipSha, cleanupRt.VerifiedTipSha);
        Assert.Equal(cleanup.SettledThreadIds, cleanupRt.SettledThreadIds);

        Type[] expectedInterfaces =
        [
            typeof(IProjectBotService),
            typeof(IDriveStore),
            typeof(ISpecialistRegistry),
            typeof(IFanOutDispatcher),
            typeof(IStackedPrService),
            typeof(ITaskFolderService),
            typeof(ICheckpointService),
            typeof(IWorktreeMutationLeaseService),
            typeof(IEvidenceRunner),
            typeof(IVerificationRoundReducer),
            typeof(IMergeExecutor)
        ];
        Assert.All(expectedInterfaces, t => Assert.True(t.IsInterface));
    }
}
