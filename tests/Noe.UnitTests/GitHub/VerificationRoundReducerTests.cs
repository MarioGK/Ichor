using System.Text.Json;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Time.Testing;
using Noe.Abstractions.Agents;
using Noe.Abstractions.Policy;
using Noe.Abstractions.Queues;
using Noe.Contracts.Agents;
using Noe.Contracts.Policy;
using Noe.Data;
using Noe.Data.Journals;
using Noe.Data.Writers;
using Noe.GitHub.Verification;
using Noe.Ledger;
using Noe.Primitives;
using NSubstitute;

namespace Noe.UnitTests.GitHub;

public sealed class VerificationRoundReducerTests : IDisposable
{
    private static readonly DateTimeOffset Now = DateTimeOffset.UnixEpoch.AddDays(10);
    private static readonly Sha256Digest Tree = Sha256Digest.Compute("tree");
    private static readonly Sha256Digest Env = Sha256Digest.Compute("environment");
    private static readonly Sha256Digest Artifact = Sha256Digest.Compute("log");
    private static readonly GitRevision Head = GitRevision.New();
    private static readonly CheckSourceIdentity Source = new("ci / test", "github-actions");
    private static readonly PolicySnapshot Policy = new(
        ProjectId.New(), GitRevision.New(), Sha256Digest.Compute("policy"),
        new(true, "squash", true, true, 3, ["build"], [new(Source.Name, Source.AppSlug)]),
        [], new Dictionary<HandlerId, IReadOnlyList<Capability>>(), []);
    private readonly IExecutionLedger _ledger = Substitute.For<IExecutionLedger>();
    private readonly FakeTimeProvider _clock = new(Now);
    private readonly IVerificationRoundStore _store;
    private readonly VerificationRoundCoordinator _rounds;
    private readonly DirectoryInfo _directory = Directory.CreateTempSubdirectory("noe-receipts-");
    private readonly AttachmentCasStore _cas;

    public VerificationRoundReducerTests()
    {
        _store = new InMemoryVerificationRoundStore(_ledger);
        _cas = new(new() { DataDirectory = _directory.FullName });
        _rounds = new(_store, new(), _clock, _cas);
    }

    public void Dispose() => _directory.Delete(recursive: true);

    private async Task<VerificationDecision> RecordCheckAsync(RoundBinding binding, EvidenceCheckResult check, int attempt) =>
        await _rounds.RecordCheckAsync(binding, await VerificationRoundReceipts.StageAsync(_cas, binding, check), attempt);

    private EffectIntent[] Planned => _ledger.ReceivedCalls().SelectMany(c => c.GetArguments()).OfType<EffectIntent>().ToArray();

    private async Task<RoundBinding> OpenAsync(
        int number = 1, GitRevision? head = null, PolicySnapshot? policy = null, bool protect = false, bool group = false) =>
        (await _rounds.OpenAsync(policy ?? Policy, "owner/repo", 7, number, head ?? Head, Tree, group, protect)).Round.Binding;

    private static EvidenceCheckResult Check(string name = "build", int exit = 0) =>
        new(EvidenceId.New(), name, "dotnet " + name, exit, TimeSpan.FromSeconds(5), Env, Sha256Digest.Compute("def"),
            Sha256Digest.Compute("deps"), Tree, Tree, [Artifact], null, Now);

    private static EvidenceRecord Evidence(RoundBinding binding, EvidenceKind kind, int attempt = 1) =>
        new(EvidenceId.New(), binding.RoundKey, kind, kind == EvidenceKind.Check ? "build" : kind.ToString(),
            attempt, binding.HeadSha, Tree, binding.PolicyDigest, Env, EvidenceVerdict.Passed, [], null, Now);

    private static ExternalCheckRecord External(RoundBinding binding, int attempt = 1) =>
        new(EvidenceId.New(), Source, attempt, binding.HeadSha, EvidenceVerdict.Passed, null, Now);

    private static ReviewFinding Finding(FindingSeverity severity) =>
        new(FindingId.New(), "File.cs", 12, severity, FindingTriage.Open, "bugs", "Review notes");

    private static ApprovalRecord Approval(RoundBinding binding, WorkspaceRole role = WorkspaceRole.Owner) =>
        new(binding, new Principal(PrincipalKind.User, UserId.New(), role), Now);

    private async Task<VerificationDecision> LocalAsync(RoundBinding binding)
    {
        await RecordCheckAsync(binding, Check(), 1);
        await _rounds.RecordEvidenceAsync(binding, Evidence(binding, EvidenceKind.Qa));
        return await _rounds.RecordEvidenceAsync(binding, Evidence(binding, EvidenceKind.Review));
    }

    private async Task<VerificationDecision> CompleteAsync(RoundBinding binding)
    {
        await LocalAsync(binding);
        return await _rounds.RecordExternalCheckAsync(binding, External(binding));
    }

    [Fact]
    public async Task LifecycleRequiresEveryLocalCheckAndExternalSourceAndPlansExactlyOnce()
    {
        var required = new List<string> { "build", "test" };
        var external = new List<ExternalCheck> { new(Source.Name, Source.AppSlug) };
        var binding = await OpenAsync(policy: Policy with
        {
            MergePolicy = Policy.MergePolicy with { RequiredChecks = required, ExternalChecks = external }
        });
        required.Clear();
        external.Clear();
        var partial = await LocalAsync(binding);
        Assert.Equal(VerificationState.Pending, partial.Snapshot.VerificationState);
        Assert.Equal(["build", "test"], partial.Snapshot.ExpectedRequiredChecks);
        var test = Check("test");
        Assert.Equal(VerificationState.Pending, (await RecordCheckAsync(binding, test, 1)).Snapshot.VerificationState);
        Assert.Empty(Planned);

        var externalCheck = External(binding);
        var passed = await _rounds.RecordExternalCheckAsync(binding, externalCheck);
        Assert.Equal(VerificationState.Verified, passed.Snapshot.VerificationState);
        Assert.True(passed.Round.VerifiedEffectPlanned);
        Assert.Equal(VerificationReason.DuplicateEvidence, (await RecordCheckAsync(binding, test, 1)).Reason);
        Assert.Equal(VerificationReason.DuplicateEvidence, (await _rounds.RecordExternalCheckAsync(binding, externalCheck)).Reason);
        await _rounds.RecordExternalCheckAsync(binding, External(binding));
        await RecordCheckAsync(binding, Check("test"), 1);

        var intent = Assert.Single(Planned);
        Assert.Equal($"pow-verified:{binding.RoundKey}", intent.IntentKey.Value);
        Assert.Equal("proof_of_work.verified", intent.EffectKind);
        Assert.Equal(Policy.ProjectId, intent.ProjectId);
        using var payload = JsonDocument.Parse(intent.PayloadJson);
        Assert.Equal(binding.RoundKey.Value, payload.RootElement.GetProperty("roundKey").GetString());
    }

    [Fact]
    public async Task ConcurrentCoordinatorsCannotPlanTwiceWhileTheFirstPlanIsInFlight()
    {
        var binding = await OpenAsync();
        await LocalAsync(binding);
        var release = new TaskCompletionSource<EffectRecord>(TaskCreationOptions.RunContinuationsAsynchronously);
        _ledger.PlanAsync(Arg.Any<EffectIntent>(), Arg.Any<CancellationToken>())
            .Returns(_ => new ValueTask<EffectRecord>(release.Task));

        var other = new VerificationRoundCoordinator(_store, new(), _clock);
        var check = External(binding);
        var deliveries = Enumerable.Range(0, 12)
            .Select(i => (i % 2 == 0 ? _rounds : other).RecordExternalCheckAsync(binding, check).AsTask()).ToArray();
        Assert.All(deliveries, task => Assert.False(task.IsCompleted));
        release.SetResult(null!);
        var decisions = await Task.WhenAll(deliveries);
        Assert.All(decisions, d => Assert.Equal(VerificationState.Verified, d.Snapshot.VerificationState));
        Assert.Single(Planned);
    }

    [Fact]
    public async Task FailedPlanCanRetryTheSameEventWithoutPrematureVerification()
    {
        var binding = await OpenAsync();
        await LocalAsync(binding);
        var check = External(binding);
        _ledger.PlanAsync(Arg.Any<EffectIntent>(), Arg.Any<CancellationToken>()).Returns(
            _ => ValueTask.FromException<EffectRecord>(new IOException("ledger unavailable")),
            _ => ValueTask.FromResult<EffectRecord>(null!));
        await Assert.ThrowsAsync<IOException>(() => _rounds.RecordExternalCheckAsync(binding, check).AsTask());
        var previous = (await _store.GetAsync(binding.RoundKey))!;
        Assert.Equal(VerificationState.Pending, previous.Snapshot.VerificationState);
        Assert.Empty(previous.Snapshot.ExternalChecks);
        Assert.False(previous.VerifiedEffectPlanned);
        Assert.Equal(VerificationState.Verified, (await _rounds.RecordExternalCheckAsync(binding, check)).Snapshot.VerificationState);
        Assert.Equal(Planned[0], Planned[1]);
    }

    [Theory]
    [InlineData("ci / test", "other-app")]
    [InlineData("ci / test", "GitHub-Actions")]
    [InlineData("ci / Test", "github-actions")]
    [InlineData("noe/proof-of-work", "github-actions")]
    [InlineData("build", "noe-evidence-runner")]
    [InlineData("build", "Noe-Evidence-Runner")]
    public async Task UnexpectedAppOrNameCannotSatisfyExternalCheck(string name, string app)
    {
        var binding = await OpenAsync();
        await LocalAsync(binding);
        var rejected = await _rounds.RecordExternalCheckAsync(binding, External(binding) with { Source = new(name, app) });
        Assert.Equal(VerificationReason.UnexpectedSource, rejected.Reason);
        Assert.Equal(VerificationState.Pending, rejected.Snapshot.VerificationState);
        Assert.Empty(rejected.Snapshot.ExternalChecks);
        Assert.Empty(Planned);
    }

    [Fact]
    public async Task EmptyPolicyRefusesEvenWhenExternalChecksAndReviewPass()
    {
        var policy = Policy with { MergePolicy = Policy.MergePolicy with { RequiredChecks = [] } };
        var binding = await OpenAsync(policy: policy);
        var decision = await CompleteAsync(binding);
        Assert.Equal(VerificationState.Pending, decision.Snapshot.VerificationState);
        Assert.Equal(VerificationReason.EmptyRequiredChecksRefused, decision.Reason);
        Assert.Empty(Planned);
    }

    [Fact]
    public async Task RoundBindingRejectsMismatchesAcrossAllInputs()
    {
        var binding = await OpenAsync();
        (RoundBinding Binding, VerificationReason Reason)[] invalid =
        [
            (binding with { HeadSha = GitRevision.New() }, VerificationReason.HeadMismatch),
            (binding with { BaseSha = GitRevision.New() }, VerificationReason.BaseMismatch),
            (binding with { PolicyDigest = Sha256Digest.New() }, VerificationReason.PolicyMismatch),
            (binding with { IsMergeGroup = true }, VerificationReason.MergeGroupMismatch)
        ];
        foreach (var (wrong, reason) in invalid)
        {
            Assert.Equal(reason, (await RecordCheckAsync(wrong, Check(), 1)).Reason);
            Assert.Equal(reason, (await _rounds.RecordEvidenceAsync(wrong, Evidence(wrong, EvidenceKind.Qa))).Reason);
            Assert.Equal(reason, (await _rounds.RecordExternalCheckAsync(wrong, External(wrong))).Reason);
            Assert.Equal(reason, (await _rounds.ApplyFindingsAsync(wrong, [Finding(FindingSeverity.High)])).Reason);
        }

        var record = Evidence(binding, EvidenceKind.Qa);
        Assert.Equal(VerificationReason.RoundMismatch,
            (await _rounds.RecordEvidenceAsync(binding, record with { RoundKey = RoundKey.New() })).Reason);
        Assert.Equal(VerificationReason.HeadMismatch,
            (await _rounds.RecordEvidenceAsync(binding, record with { HeadSha = GitRevision.New() })).Reason);
        Assert.Equal(VerificationReason.PolicyMismatch,
            (await _rounds.RecordEvidenceAsync(binding, record with { PolicyDigest = Sha256Digest.New() })).Reason);
        Assert.Equal(VerificationReason.HeadMismatch,
            (await _rounds.RecordExternalCheckAsync(binding, External(binding) with { HeadSha = GitRevision.New() })).Reason);

        var snapshot = (await _store.GetAsync(binding.RoundKey))!.Snapshot;
        Assert.Empty(snapshot.Evidence);
        Assert.Empty(snapshot.Findings);
        Assert.Empty(snapshot.ExternalChecks);
        Assert.Empty(Planned);
    }

    [Fact]
    public async Task EarlierReceiptCannotBeRelabeledForAnIdenticalTreeOrANewExecution()
    {
        var original = await OpenAsync();
        var result = await VerificationRoundReceipts.StageAsync(_cas, original, Check());
        var next = await OpenAsync(2);
        Assert.Equal(original.HeadSha, next.HeadSha);
        Assert.Equal(original.BaseSha, next.BaseSha);
        Assert.NotEqual(original.RoundKey, next.RoundKey);
        Assert.Equal(VerificationReason.RoundClosed, (await _rounds.RecordCheckAsync(original, result, 1)).Reason);

        var current = await VerificationRoundReceipts.StageAsync(_cas, next, Check());
        foreach (var invalid in new[]
        {
            result, current with { EvidenceId = EvidenceId.New() }, current with { CheckName = "test" },
            current with { ArtifactDigests = [] }, current with { ArtifactDigests = [Artifact] }
        })
        {
            var rejected = await _rounds.RecordCheckAsync(next, invalid, 1);
            Assert.Equal(VerificationReason.ReceiptBindingMismatch, rejected.Reason);
            Assert.Empty(rejected.Snapshot.Evidence);
            Assert.Empty(rejected.Round.CheckResults);
        }
        Assert.Empty(Planned);
        var accepted = await _rounds.RecordCheckAsync(next, current, 1);
        Assert.Equal(current.EvidenceId, Assert.Single(accepted.Round.CheckResults).EvidenceId);
        Assert.Equal(VerificationReason.DuplicateEvidence, (await _rounds.RecordCheckAsync(next, current, 2)).Reason);
        Assert.Equal(1, Assert.Single((await _store.GetAsync(next.RoundKey))!.Snapshot.Evidence).Attempt);
    }

    [Fact]
    public async Task NoPassingVerdictCanBypassTheCleanTreeOrRunner()
    {
        var binding = await OpenAsync();
        var other = Sha256Digest.New();
        var mutated = Check() with { TreeShaAfter = other };
        var wrongTree = Check() with { TreeShaBefore = other, TreeShaAfter = other };
        Assert.Equal(VerificationReason.MutatedTree, (await RecordCheckAsync(binding, mutated, 1)).Reason);
        Assert.Equal(VerificationReason.TreeMismatch, (await RecordCheckAsync(binding, wrongTree, 1)).Reason);
        Assert.Equal(VerificationReason.InvalidEvidence,
            (await _rounds.RecordEvidenceAsync(binding, Evidence(binding, EvidenceKind.Check))).Reason);
        var stored = (await _store.GetAsync(binding.RoundKey))!;
        Assert.Equal(VerificationState.Failed, stored.Snapshot.VerificationState);
        Assert.Equal(EvidenceVerdict.Failed, Assert.Single(stored.Snapshot.Evidence).Verdict);
        await _rounds.RecordEvidenceAsync(binding, Evidence(binding, EvidenceKind.Qa));
        await _rounds.RecordEvidenceAsync(binding, Evidence(binding, EvidenceKind.Review));
        await _rounds.RecordExternalCheckAsync(binding, External(binding));
        var fault = await RecordCheckAsync(binding, Check() with { FaultKind = FaultKind.Environment }, 1);
        Assert.Equal(VerificationState.Failed, fault.Snapshot.VerificationState);
        Assert.Empty(Planned);
        var retry = await RecordCheckAsync(binding, Check(), 2);
        Assert.Equal(VerificationState.Verified, retry.Snapshot.VerificationState);
        Assert.Single(Planned);
    }

    [Fact]
    public async Task MutatedRerunOnVerifiedRoundInvalidatesPreviousPassingVerdict()
    {
        var binding = await OpenAsync();
        var verified = await CompleteAsync(binding);
        Assert.Equal(VerificationState.Verified, verified.Snapshot.VerificationState);

        // An unverified forged mutated check must not alter the round.
        var forged = Check() with { TreeShaAfter = Sha256Digest.New() };
        var rejectedForged = await _rounds.RecordCheckAsync(binding, forged, 2);
        Assert.Equal(VerificationReason.ReceiptBindingMismatch, rejectedForged.Reason);
        Assert.Equal(VerificationState.Verified, rejectedForged.Snapshot.VerificationState);

        // A valid receipt reporting tree mutation must fail the rerun attempt and leave the round ineligible.
        var mutated = await VerificationRoundReceipts.StageAsync(_cas, binding, Check() with { TreeShaAfter = Sha256Digest.New() });
        var failed = await _rounds.RecordCheckAsync(binding, mutated, 2);
        Assert.Equal(VerificationReason.MutatedTree, failed.Reason);
        Assert.Equal(VerificationState.Failed, failed.Snapshot.VerificationState);
        Assert.Equal(VerificationState.Failed, (await _store.GetAsync(binding.RoundKey))!.Snapshot.VerificationState);
        Assert.Equal(VerificationReason.DuplicateEvidence, (await _rounds.RecordCheckAsync(binding, mutated, 3)).Reason);
        Assert.Single(Planned);
    }

    [Fact]
    public async Task LatestAttemptGovernsOutOfOrderResultsAndReverificationDoesNotRepublish()
    {
        var binding = await OpenAsync();
        var pending = Evidence(binding, EvidenceKind.Check, 2) with { Verdict = EvidenceVerdict.Pending };
        await _rounds.RecordEvidenceAsync(binding, pending);
        await LocalAsync(binding);
        await _rounds.RecordExternalCheckAsync(binding, External(binding, 2) with { Verdict = EvidenceVerdict.Pending });
        await _rounds.RecordExternalCheckAsync(binding, External(binding));
        var waiting = await RecordCheckAsync(binding, Check(), 2);
        Assert.Equal(VerificationState.Pending, waiting.Snapshot.VerificationState);
        Assert.Empty(Planned);
        var verified = await _rounds.RecordExternalCheckAsync(binding, External(binding, 2));
        Assert.Equal(VerificationState.Verified, verified.Snapshot.VerificationState);
        var running = await _rounds.RecordEvidenceAsync(binding, pending with { EvidenceId = EvidenceId.New(), Attempt = 3 });
        Assert.Equal(VerificationState.Pending, running.Snapshot.VerificationState);
        var stale = await RecordCheckAsync(binding, Check(), 2);
        Assert.Equal(VerificationState.Pending, stale.Snapshot.VerificationState);
        var failed = await RecordCheckAsync(binding, Check(exit: 1), 3);
        Assert.Equal(VerificationState.Failed, failed.Snapshot.VerificationState);
        var passed = await RecordCheckAsync(binding, Check(), 4);
        Assert.Equal(VerificationState.Verified, passed.Snapshot.VerificationState);
        Assert.Single(Planned);
    }

    [Theory]
    [InlineData(EvidenceKind.Qa)]
    [InlineData(EvidenceKind.Review)]
    public async Task QaAndReviewAreIndependentlyRequired(EvidenceKind missing)
    {
        var binding = await OpenAsync();
        await RecordCheckAsync(binding, Check(), 1);
        await _rounds.RecordExternalCheckAsync(binding, External(binding));
        var other = missing == EvidenceKind.Qa ? EvidenceKind.Review : EvidenceKind.Qa;
        var waiting = await _rounds.RecordEvidenceAsync(binding, Evidence(binding, other));
        Assert.Equal(VerificationState.Pending, waiting.Snapshot.VerificationState);
        Assert.Empty(Planned);
        var passed = await _rounds.RecordEvidenceAsync(binding, Evidence(binding, missing));
        Assert.Equal(VerificationState.Verified, passed.Snapshot.VerificationState);
        Assert.Single(Planned);
    }

    [Theory]
    [InlineData(FindingSeverity.Critical, FindingTriage.Irrelevant)]
    [InlineData(FindingSeverity.High, FindingTriage.Resolved)]
    public async Task OnlyAttributedTriageUnblocksReviewWithoutRerunningChecks(FindingSeverity severity, FindingTriage triage)
    {
        var binding = await OpenAsync();
        await RecordCheckAsync(binding, Check(), 1);
        await _rounds.RecordExternalCheckAsync(binding, External(binding));
        await _rounds.RecordEvidenceAsync(binding, Evidence(binding, EvidenceKind.Qa));
        var finding = Finding(severity);
        var blocked = await _rounds.RecordEvidenceAsync(binding, Evidence(binding, EvidenceKind.Review), [finding]);
        Assert.Equal(VerificationReason.BlockingFinding, blocked.Reason);
        Assert.Equal(VerificationState.Pending, blocked.Snapshot.VerificationState);
        Assert.Equal(VerificationReason.InvalidFinding,
            (await _rounds.ApplyFindingsAsync(binding, [finding with { Triage = triage }])).Reason);
        Assert.Equal(VerificationReason.InvalidTriage, (await _rounds.TriageAsync(binding, finding.FindingId, triage, default)).Reason);
        Assert.Empty(Planned);

        var actor = UserId.New();
        var verified = await _rounds.TriageAsync(binding, finding.FindingId, triage, actor);
        Assert.Equal(VerificationState.Verified, verified.Snapshot.VerificationState);
        Assert.Same(blocked.Snapshot.Evidence, verified.Snapshot.Evidence);
        Assert.Equal(actor, Assert.Single(verified.Round.Triage).ActorUserId);
        var replay = await _rounds.ApplyFindingsAsync(binding, [finding]);
        Assert.Equal(triage, Assert.Single(replay.Snapshot.Findings).Triage);
        Assert.Single(Planned);
    }

    [Fact]
    public async Task LowerSeveritiesAreAdvisoryUnlessThresholdIsChanged()
    {
        var binding = await OpenAsync();
        await _rounds.ApplyFindingsAsync(binding, [Finding(FindingSeverity.Low), Finding(FindingSeverity.Medium)]);
        Assert.Equal(VerificationState.Verified, (await CompleteAsync(binding)).Snapshot.VerificationState);
        using var services = new ServiceCollection().AddSingleton(_ledger).AddSingleton(_cas)
            .AddNoeVerificationReducer(FindingSeverity.Medium).BuildServiceProvider();
        Assert.Same(services.GetRequiredService<VerificationRoundReducer>(), services.GetRequiredService<IVerificationRoundReducer>());
        var coordinator = services.GetRequiredService<VerificationRoundCoordinator>();
        var next = await coordinator.OpenAsync(Policy, "owner/repo", 7, 2, Head, Tree, false, false);
        var target = next.Round.Binding;
        await coordinator.ApplyFindingsAsync(target, [Finding(FindingSeverity.Medium)]);
        await coordinator.RecordCheckAsync(target, await VerificationRoundReceipts.StageAsync(_cas, target, Check()), 1);
        await coordinator.RecordEvidenceAsync(target, Evidence(target, EvidenceKind.Qa));
        await coordinator.RecordEvidenceAsync(target, Evidence(target, EvidenceKind.Review));
        var blocked = await coordinator.RecordExternalCheckAsync(target, External(target));
        Assert.Equal(VerificationReason.BlockingFinding, blocked.Reason);
        Assert.Single(Planned);
    }

    [Fact]
    public async Task ProtectedPathsRequireExplicitOwnerApprovalForTheExactRound()
    {
        var first = await OpenAsync(protect: true);
        var old = Approval(first);
        await _rounds.ApproveAsync(first, old);
        var binding = await OpenAsync(2, GitRevision.New(), protect: true);
        var blocked = await CompleteAsync(binding);
        Assert.Equal(VerificationReason.OwnerApprovalRequired, blocked.Reason);
        Assert.False(blocked.Snapshot.ProtectedPathApproved);
        Assert.Equal(VerificationReason.HeadMismatch, (await _rounds.ApproveAsync(binding, old)).Reason);
        Assert.Equal(VerificationReason.InvalidOwner,
            (await _rounds.ApproveAsync(binding, Approval(binding, WorkspaceRole.Collaborator))).Reason);
        Assert.Equal(VerificationReason.PolicyMismatch,
            (await _rounds.ApproveAsync(binding, Approval(binding with { PolicyDigest = Sha256Digest.New() }))).Reason);
        Assert.Equal(VerificationReason.BaseMismatch,
            (await _rounds.ApproveAsync(binding, Approval(binding with { BaseSha = GitRevision.New() }))).Reason);
        Assert.Empty(Planned);
        var owner = Approval(binding);
        var verified = await _rounds.ApproveAsync(binding, owner);
        Assert.Equal(owner, verified.Round.Approval);
        Assert.True(verified.Snapshot.ProtectedPathSatisfied);
        Assert.Equal(VerificationState.Verified, verified.Snapshot.VerificationState);
        Assert.Single(Planned);
    }

    [Theory]
    [InlineData("head")]
    [InlineData("base")]
    [InlineData("policy")]
    [InlineData("merge-group")]
    public async Task OpeningNewerRoundSupersedesPriorTupleAndIgnoresLateEvents(string change)
    {
        var old = await OpenAsync();
        await LocalAsync(old);
        var policy = change switch
        {
            "base" => Policy with { TrustedBase = GitRevision.New() },
            "policy" => Policy with { Digest = Sha256Digest.New() },
            _ => Policy
        };
        var next = await OpenAsync(2, change == "head" ? GitRevision.New() : Head, policy, group: change == "merge-group");
        Assert.NotEqual(old.RoundKey, next.RoundKey);
        var late = await _rounds.RecordExternalCheckAsync(old, External(old));
        Assert.Equal(VerificationState.Superseded, late.Snapshot.VerificationState);
        Assert.Equal(VerificationReason.RoundClosed, late.Reason);
        Assert.Empty(late.Snapshot.ExternalChecks);
        Assert.Empty((await _store.GetAsync(next.RoundKey))!.Snapshot.Evidence);
        var delayedOpen = await _rounds.OpenAsync(Policy, "owner/repo", 7, 0, GitRevision.New(), Tree, false, false);
        Assert.Equal(VerificationReason.StaleRound, delayedOpen.Reason);
        Assert.Empty(Planned);
    }

    [Theory]
    [InlineData("base branch pushed")]
    [InlineData("policy changed")]
    public async Task InvalidatedRoundCannotBeRevivedByReplayOrReopening(string reason)
    {
        var binding = await OpenAsync();
        await LocalAsync(binding);
        var closed = await _rounds.InvalidateAsync(binding, reason);
        Assert.Equal(VerificationState.Invalidated, closed.Snapshot.VerificationState);
        Assert.Equal(reason, closed.Round.ClosedReason);
        await OpenAsync();
        var late = await _rounds.RecordExternalCheckAsync(binding, External(binding));
        Assert.Equal(VerificationState.Invalidated, late.Snapshot.VerificationState);
        Assert.Empty(Planned);
    }

    [Fact]
    public async Task PureReducerUsesBoundPolicyAndRejectsAnUnprovenVerifiedState()
    {
        var binding = await OpenAsync();
        var snapshot = (await _store.GetAsync(binding.RoundKey))!.Snapshot;
        IVerificationRoundReducer reducer = new VerificationRoundReducer(expectedExternalChecks: [Source], treeDigest: Tree);
        var qa = Evidence(binding, EvidenceKind.Qa);
        var wrongBase = snapshot with { BaseSha = GitRevision.New() };
        Assert.Same(wrongBase, reducer.Reduce(wrongBase, qa));
        Assert.Same(snapshot, reducer.Reduce(snapshot, qa with { TreeDigest = Sha256Digest.New() }));

        var check = Check();
        var local = Evidence(binding, EvidenceKind.Check) with { EvidenceId = check.EvidenceId, ArtifactRefs = [Artifact] };
        var partial = reducer.Reduce(reducer.Reduce(reducer.Reduce(snapshot, qa), local), Evidence(binding, EvidenceKind.Review));
        Assert.Empty(snapshot.Evidence);
        Assert.Equal(VerificationState.Pending, partial.VerificationState);
        var spoof = External(binding) with { Source = new(Source.Name, "untrusted") };
        Assert.Same(partial, reducer.ReduceExternalCheck(partial, spoof));
        var verified = reducer.ReduceExternalCheck(partial, External(binding));
        Assert.Equal(VerificationState.Verified, verified.VerificationState);
        Assert.Equal(VerificationState.Pending, reducer.ApplyFindings(verified, [Finding(FindingSeverity.High)]).VerificationState);
        var closed = reducer.Invalidate(verified, VerificationState.Invalidated, "base moved", Now);
        Assert.Same(closed, reducer.ReduceExternalCheck(closed, External(binding)));
        Assert.Throws<ArgumentOutOfRangeException>(() => reducer.Invalidate(partial, VerificationState.Verified, "force", Now));

        bool CanBuild(VerificationRoundSnapshot candidate) =>
            reducer.BuildProofOfWork(candidate, PowId.New(), WorkItemId.New(), Tree, [check], [], Now).IsSuccess;
        Assert.True(CanBuild(verified));
        Assert.False(CanBuild(partial with { VerificationState = VerificationState.Verified }));
        Assert.False(CanBuild(verified with { ExpectedRequiredChecks = [] }));
        Assert.False(CanBuild(verified with { ProtectedPathTriggered = true, ProtectedPathApproved = true }));
        Assert.Empty(Planned);
    }

    [Fact]
    public async Task PacketFreezesNestedArtifactsAndNeverUsesClaimsForFacts()
    {
        var binding = await OpenAsync();
        var completed = await VerificationRoundReceipts.StageAsync(_cas, binding, Check());
        var artifacts = completed.ArtifactDigests.ToList();
        await _rounds.RecordCheckAsync(binding, completed with { ArtifactDigests = artifacts }, 1);
        artifacts.Clear();
        await _rounds.RecordEvidenceAsync(binding, Evidence(binding, EvidenceKind.Qa));
        await _rounds.RecordEvidenceAsync(binding, Evidence(binding, EvidenceKind.Review));
        var verified = await _rounds.RecordExternalCheckAsync(binding, External(binding));
        var claims = new List<ProofOfWorkClaim> { new("exitCode", "coding", "exit=99, invented source", Now) };
        var packet = ProofOfWorkPacketBuilder.Build(verified.Round, PowId.New(), WorkItemId.New(), claims, Now).Value;
        claims.Clear();
        Assert.Equal("exit=99, invented source", Assert.Single(packet.Claims).Text);
        Assert.DoesNotContain(packet.Facts, f => f.Value.Contains("invented", StringComparison.Ordinal));
        Assert.Contains(packet.Facts, f => f.Label == "exitCode" && f.Value == "0");
        Assert.Contains(packet.Facts, f => f.Label == "appSlug" && f.Value == Source.AppSlug);
        Assert.Contains(packet.Facts, f => f.Label == "check" && f.Value == Source.Name);
        Assert.Contains(packet.Facts, f => f.ArtifactDigest == Artifact);
        foreach (var value in new[] { Head.Value, binding.BaseSha.Value, Tree.Value, Env.Value, binding.PolicyDigest.Value })
            Assert.Contains(packet.Facts, f => f.Value == value);
        var check = Assert.Single(packet.Evidence);
        Assert.Equal(completed.ArtifactDigests, check.ArtifactDigests);
        Assert.Throws<NotSupportedException>(() => ((IList<Sha256Digest>)check.ArtifactDigests).Clear());
        Assert.Throws<NotSupportedException>(() => ((IList<ProofOfWorkFact>)packet.Facts).Clear());

        var reducer = new VerificationRoundReducer(expectedExternalChecks: [Source], treeDigest: Tree);
        foreach (var bad in new[]
        {
            check with { TreeShaAfter = Sha256Digest.New() }, check with { EnvDigest = Sha256Digest.New() },
            check with { EvidenceId = EvidenceId.New() }, check with { ExitCode = 1 }, check with { ArtifactDigests = [] }
        })
        {
            var result = reducer.BuildProofOfWork(verified.Snapshot, PowId.New(), WorkItemId.New(), Tree, [bad], [], Now);
            Assert.Equal(NoeErrorCode.ValidationFailed, result.Error?.Code);
        }
    }

    [Fact]
    public async Task MigratedDatabasePreservesGroupIdentityAndAppendOnlyAttemptsAcrossSupersession()
    {
        var path = Path.Combine(_directory.FullName, "noe.db");
        await new NoeDbInitializer().InitializeAsync(path, _directory.FullName);
        ServiceProvider Open() => new ServiceCollection()
            .AddSingleton<TimeProvider>(_clock).AddSingleton(_cas)
            .AddSingleton<ISqliteWriteExecutor>(_ => new MainSqliteWriterActor(path, new CommitNotifier()))
            .AddNoeLedger(() => new AuthorityTerm(7))
            .AddNoeVerificationReducer(FindingSeverity.Medium)
            .AddNoeSqliteVerificationRounds()
            .BuildServiceProvider();

        RoundBinding original;
        VerificationRound group;
        await using (var services = Open())
        {
            var rounds = services.GetRequiredService<VerificationRoundCoordinator>();
            original = (await rounds.OpenAsync(Policy, "owner/repo", 7, 1, Head, Tree, false, false)).Round.Binding;
            var next = (await rounds.OpenAsync(Policy, "owner/repo", 7, 2, Head, Tree, true, false)).Round.Binding;
            var failed = Check(exit: 1) with { FaultKind = FaultKind.Work };
            var failure = await rounds.RecordCheckAsync(next, await VerificationRoundReceipts.StageAsync(_cas, next, failed), 1);
            Assert.Equal(VerificationState.Failed, failure.Snapshot.VerificationState);
            await rounds.RecordExternalCheckAsync(next, External(next) with { DetailsUrl = "https://example.test/ci" });
            var retry = await VerificationRoundReceipts.StageAsync(_cas, next, Check());
            group = (await rounds.RecordCheckAsync(next, retry, 2)).Round;
            Assert.Equal(VerificationState.Pending, group.Snapshot.VerificationState);
        }

        await using var reopened = Open();
        var store = reopened.GetRequiredService<IVerificationRoundStore>();
        var closed = Assert.IsType<VerificationRound>(await store.GetAsync(original.RoundKey));
        Assert.Equal(VerificationState.Superseded, closed.Snapshot.VerificationState);
        Assert.Equal("Newer round opened", closed.ClosedReason);
        var loaded = Assert.IsType<VerificationRound>(await store.GetAsync(group.Binding.RoundKey));
        Assert.True(loaded.Binding.IsMergeGroup);
        Assert.Equal(FindingSeverity.Medium, loaded.BlockingSeverity);
        Assert.Equal(JsonSerializer.Serialize(group), JsonSerializer.Serialize(loaded));
        var coordinator = reopened.GetRequiredService<VerificationRoundCoordinator>();
        var stale = await coordinator.OpenAsync(Policy, "owner/repo", 7, 1, GitRevision.New(), Tree, false, false);
        Assert.Equal(VerificationReason.StaleRound, stale.Reason);
        Assert.Equal(group.Binding, stale.Round.Binding);
        Assert.Equal(VerificationReason.DuplicateEvidence,
            (await coordinator.RecordCheckAsync(loaded.Binding, loaded.CheckResults[1], 3)).Reason);
    }

    [Fact]
    public async Task SqliteHookRollsBackTheOutboxInsertIfStoringTheRoundFails()
    {
        var binding = await OpenAsync();
        var pending = await LocalAsync(binding);
        var directory = Directory.CreateTempSubdirectory("noe-verification-");
        try
        {
            await using var writer = new MainSqliteWriterActor(Path.Combine(directory.FullName, "noe.db"), new CommitNotifier());
            await new LedgerSchemaInitializer(writer).InitializeAsync();
            var ledger = new SqliteExecutionLedger(writer, [], _clock, () => new AuthorityTerm(1));
            var rows = Substitute.For<ISqliteVerificationRoundRows>();
            rows.Get(binding.RoundKey).Returns(pending.Round);
            bool fail = true;
            rows.When(r => r.Save(Arg.Any<VerificationRound>())).Do(_ =>
            {
                if (fail) throw new IOException("round storage failed");
            });
            var store = new SqliteVerificationRoundStore(writer, ledger, _ => rows);
            var coordinator = new VerificationRoundCoordinator(store, new(), _clock);
            var last = External(binding);
            await Assert.ThrowsAsync<IOException>(() => coordinator.RecordExternalCheckAsync(binding, last).AsTask());
            Assert.Empty(await ledger.ListUnsettledAsync().ToListAsync());
            fail = false;
            await coordinator.RecordExternalCheckAsync(binding, last);
            var effect = Assert.Single(await ledger.ListUnsettledAsync().ToListAsync());
            Assert.Equal($"pow-verified:{binding.RoundKey}", effect.IntentKey.Value);
        }
        finally { directory.Delete(recursive: true); }
    }
}
