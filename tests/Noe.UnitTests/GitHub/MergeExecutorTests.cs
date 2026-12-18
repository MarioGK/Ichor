using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Noe.Abstractions.Agents;
using Noe.Abstractions.Events;
using Noe.Abstractions.Policy;
using Noe.Abstractions.Queues;
using Noe.Contracts.Agents;
using Noe.Contracts.Events;
using Noe.Contracts.Policy;
using Noe.Contracts.Queues;
using Noe.Data;
using Noe.Data.Configurations;
using Noe.Data.Entities;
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
using Noe.Primitives.Serialization;
using Noe.Queues.Engine;
using NSubstitute;

namespace Noe.UnitTests.GitHub;

public sealed class MergeExecutorTests : IAsyncLifetime
{
    private const string Repo = "owner/repo";
    private const string Base = "main";
    private const string Branch = "noe/topic";
    private const int Number = 7;
    private static readonly GitRevision Head = GitRevision.New();
    private static readonly GitRevision Commit = GitRevision.New();
    private static readonly GitRevision InitialBase = GitRevision.New();
    private static readonly ProjectId Project = ProjectId.New();
    private static readonly Sha256Digest Digest = Sha256Digest.Compute("policy");
    private static readonly Sha256Digest Tree = Sha256Digest.Compute("tree");
    private static readonly DateTimeOffset Now = DateTimeOffset.UtcNow;

    private readonly DirectoryInfo _directory = Directory.CreateTempSubdirectory("noe-merge-");
    private readonly IGitHubAppClient _app = Substitute.For<IGitHubAppClient>();
    private readonly IPolicyEngine _policy = Substitute.For<IPolicyEngine>();
    private readonly IFreezeStateProvider _freeze = Substitute.For<IFreezeStateProvider>();
    private readonly IMergeContextProvider _contexts = Substitute.For<IMergeContextProvider>();
    private readonly Forge _forge = new();
    private readonly List<GitHubMergeRequest> _puts = [];
    private readonly List<GitHubCheckRunUpsert> _groups = [];
    private MergeContext _context = new(WorkspaceId.New(), false, true, false, [ThreadId.New()]);
    private AuthorityTerm _term = AuthorityTerm.New();
    private GitHubBranchProtection _protection = new(Repo, Base, true, true, false, ["ci"], 1);
    private PolicySnapshot _effective = new(Project, InitialBase, Digest,
        new(true, "squash", true, true, 3, ["build"], [new("ci", "actions")]),
        [], new Dictionary<HandlerId, IReadOnlyList<Capability>>(), []);
    private Func<GitHubMergeRequest, Task<GitHubMergeResult>>? _onMerge;
    private ServiceProvider _services = null!;
    private NoeMergeExecutor Executor => _services.GetRequiredService<NoeMergeExecutor>();
    private SqliteExecutionLedger Ledger => _services.GetRequiredService<SqliteExecutionLedger>();
    private VerificationRoundCoordinator Rounds => _services.GetRequiredService<VerificationRoundCoordinator>();
    private AttachmentCasStore Cas => _services.GetRequiredService<AttachmentCasStore>();
    private IVerificationRoundStore Store => _services.GetRequiredService<IVerificationRoundStore>();
    private INoeQueue Queue => _services.GetRequiredService<INoeQueue>();
    private int _roundNumber;

    public async Task InitializeAsync()
    {
        _app.GetPullRequestAsync(Repo, Arg.Any<int>(), Arg.Any<CancellationToken>())
            .Returns(call => _forge.Pr with { PrNumber = call.ArgAt<int>(1) });
        _app.GetBranchProtectionAsync(Repo, Base, Arg.Any<CancellationToken>()).Returns(_ => _protection);
        _app.ListCheckRunsAsync(Repo, Arg.Any<string>(), Arg.Any<CancellationToken>()).Returns(call =>
            (IReadOnlyList<GitHubCheckRun>)[new GitHubCheckRun(1, "ci", call.ArgAt<string>(1), "completed", "success", "actions")]);
        _app.UpsertCheckRunAsync(Arg.Any<GitHubCheckRunUpsert>(), Arg.Any<CancellationToken>()).Returns(call =>
        {
            var check = call.Arg<GitHubCheckRunUpsert>();
            _groups.Add(check);
            return new GitHubCheckRun(2, check.Name, check.HeadSha, check.Status, check.Conclusion);
        });
        _app.MergePullRequestAsync(Arg.Any<GitHubMergeRequest>(), Arg.Any<CancellationToken>()).Returns(call =>
            PutAsync(call.Arg<GitHubMergeRequest>()));
        _contexts.GetAsync(Project, Arg.Any<GitHubPullRequestState>(), Arg.Any<string?>(), Branch, Arg.Any<CancellationToken>())
            .Returns(_ => _context);
        _policy.GetEffectiveAsync(Project, Arg.Any<GitRevision>(), Arg.Any<CancellationToken>())
            .Returns(call => _effective with { TrustedBase = call.Arg<GitRevision>() });

        _services = BuildServices(Path.Combine(_directory.FullName, "noe.db"));
        await _services.GetRequiredService<LedgerSchemaInitializer>().InitializeAsync();
        await using var model = new IntentSchema();
        var sql = model.Database.GenerateCreateScript();
        await _services.GetRequiredService<ISqliteWriteExecutor>().ExecuteAsync(async (unit, ct) =>
        {
            await QueueSchemaInitializer.InitializeAsync(unit.Connection, unit.Transaction, ct);
            using var command = unit.Connection.CreateCommand();
            command.Transaction = unit.Transaction;
            command.CommandText = sql;
            return await command.ExecuteNonQueryAsync(ct);
        });
    }

    private ServiceProvider BuildServices(string path, bool durable = false, CloneLockRegistry? locks = null)
    {
        var services = new ServiceCollection()
            .AddSingleton<ICommitNotifier, CommitNotifier>()
            .AddSingleton<ISqliteWriteExecutor>(sp => new MainSqliteWriterActor(
                path, sp.GetRequiredService<ICommitNotifier>(),
                new() { MaxBatchDelay = TimeSpan.Zero }))
            .AddSingleton(_app).AddSingleton(_policy).AddSingleton(_contexts).AddSingleton(_freeze)
            .AddNoeQueueEngine().AddNoeEventBus().AddNoeLedger(() => _term)
            .AddNoeJournals(o => o.DataDirectory = _directory.FullName)
            .AddNoeGitHubMerge(builder => builder.ConfigurePrimaryHttpMessageHandler(() => _forge));
        if (locks != null) services.AddSingleton(locks);
        if (durable) services.AddNoeSqliteVerificationRounds();
        return services.BuildServiceProvider();
    }

    private sealed class IntentSchema : DbContext
    {
        protected override void OnConfiguring(DbContextOptionsBuilder builder) => builder.UseSqlite("Data Source=:memory:");
        protected override void OnModelCreating(ModelBuilder builder) => builder.ApplyConfiguration(new MergeIntentEntityConfiguration());
    }

    public async Task DisposeAsync()
    {
        await _services.DisposeAsync();
        _directory.Delete(recursive: true);
    }

    private async Task<GitHubMergeResult> PutAsync(GitHubMergeRequest request)
    {
        _puts.Add(request);
        // Query through a separate committed write unit from inside the simulated network call.
        var effect = await Ledger.GetEffectAsync(request.EffectId!.Value);
        Assert.Equal(EffectState.Dispatched, effect.EffectState);
        Assert.Equal(_term, effect.DispatchedTerm);
        Assert.Equal("github.merge", effect.EffectKind);
        if (_onMerge != null) return await _onMerge(request);
        _forge.Confirm();
        return new(true, Commit.Value);
    }

    private async Task<MergeRequest> VerifyAsync(bool protect = false, bool group = false, int number = Number)
    {
        var policy = _effective with { TrustedBase = GitRevision.Parse(_forge.Pr.BaseSha) };
        var head = group ? _forge.Group!.Value : GitRevision.Parse(_forge.Pr.HeadSha);
        var round = (await Rounds.OpenAsync(policy, Repo, number, ++_roundNumber, head, Tree, group, protect)).Round;
        var binding = round.Binding;
        var check = await VerificationRoundReceipts.StageAsync(Cas, binding, new(EvidenceId.New(), "build",
            "dotnet build", 0, TimeSpan.FromTicks(12345), Tree, Tree, Tree, Tree, Tree, [], null, Now));
        await Rounds.RecordCheckAsync(binding, check, 1);
        foreach (var kind in new[] { EvidenceKind.Qa, EvidenceKind.Review })
            await Rounds.RecordEvidenceAsync(binding, new(EvidenceId.New(), binding.RoundKey, kind, kind.ToString(),
                1, head, Tree, Digest, Tree, EvidenceVerdict.Passed, [], null, Now));
        var decision = await Rounds.RecordExternalCheckAsync(binding, new(EvidenceId.New(), new("ci", "actions"),
            1, head, EvidenceVerdict.Passed, null, Now));
        if (!protect) Assert.Equal(VerificationState.Verified, decision.Snapshot.VerificationState);
        return new(RequestId.New(), Project, Repo, number, _forge.Pr.BaseRef, binding.RoundKey, head, policy.TrustedBase,
            Digest, _term, group, null, Now);
    }

    private async Task<MergeOutcome> RunAsync(MergeRequest request) => (await Executor.ExecuteMergeAsync(request)).Value;
    private ValueTask<MergeIntentEntity> ReadIntentAsync(RoundKey key) =>
        _services.GetRequiredService<ISqliteWriteExecutor>().ExecuteAsync((unit, _) =>
        {
            using var db = new NoeDbContext(NoeDbContext.CreateOptions((SqliteConnection)unit.Connection));
            db.Database.UseTransaction(unit.Transaction);
            return ValueTask.FromResult(db.MergeIntents.Single(m => m.RoundKey == key.Value));
        });

    private ValueTask<IReadOnlyList<QueueLease>> LeaseAsync(QueueName name) =>
        Queue.DequeueAsync(name, QueueLane.Default, 10, TimeSpan.FromMinutes(1), default);

    private async Task AssertNoSideEffectsAsync()
    {
        Assert.Empty(_puts);
        Assert.Empty(_groups);
        Assert.Empty(_forge.Updates);
        Assert.Empty(_forge.Enqueues);
        Assert.Empty(_forge.Deletes);
        Assert.Empty(await LeaseAsync(EventBusQueues.Events));
    }

    [Fact]
    public async Task RestartReloadsMigratedVerificationRoundAndReconcilesAlreadyMergedSubmission()
    {
        await _services.DisposeAsync();
        var path = Path.Combine(_directory.FullName, "migrated.db");
        var initializer = new NoeDbInitializer();
        Assert.True((await initializer.InitializeAsync(path, _directory.FullName)).Created);
        _services = BuildServices(path, durable: true);
        var ledgerSchema = _services.GetRequiredService<LedgerSchemaInitializer>();
        try { await ledgerSchema.InitializeAsync(); }
        catch (SqliteException ex) when (ex.Message.Contains("no such column: state", StringComparison.Ordinal))
        {
            // InitialCreate v1 uses effect_state, while the standalone ledger expects state.
            // Keep the migrated verification, merge and queue tables and use the real ledger
            // initializer for its two incompatible, still-empty tables in this fresh fixture.
            await _services.GetRequiredService<ISqliteWriteExecutor>().ExecuteAsync((unit, _) =>
            {
                using var command = unit.Connection.CreateCommand();
                command.Transaction = unit.Transaction;
                command.CommandText = """
                    ALTER TABLE effects RENAME TO initial_effects;
                    ALTER TABLE effect_attempts RENAME TO initial_effect_attempts;
                    """;
                return ValueTask.FromResult(command.ExecuteNonQuery());
            });
            await ledgerSchema.InitializeAsync();
        }

        var request = await VerifyAsync(protect: true);
        var binding = new RoundBinding(request.RoundKey, Head, InitialBase, Digest, false);
        var finding = new ReviewFinding(FindingId.New(), "a.cs", 3, FindingSeverity.High, FindingTriage.Open, "bugs", "fix");
        await Rounds.ApplyFindingsAsync(binding, [finding]);
        await Rounds.TriageAsync(binding, finding.FindingId, FindingTriage.Resolved, UserId.New());
        var owner = new Principal(PrincipalKind.User, UserId.New(), WorkspaceRole.Owner);
        var verified = await Rounds.ApproveAsync(binding, new(binding, owner, Now));
        Assert.Equal(VerificationState.Verified, verified.Snapshot.VerificationState);
        _onMerge = _ => throw new TimeoutException();
        Assert.Equal(MergeStatus.NeedsYou, (await RunAsync(request)).Status);
        var effect = Assert.Single(_puts).EffectId!.Value;
        Assert.Equal(EffectState.OutcomeUnknown, (await Ledger.GetEffectAsync(effect)).EffectState);

        await _services.DisposeAsync();
        _forge.Confirm();
        Assert.False((await initializer.InitializeAsync(path, _directory.FullName)).Created);
        _services = BuildServices(path, durable: true);
        Assert.IsType<SqliteVerificationRoundStore>(Store);
        var loaded = Assert.IsType<VerificationRound>(await Store.GetAsync(request.RoundKey));
        Assert.Equal(JsonSerializer.Serialize(verified.Round), JsonSerializer.Serialize(loaded));
        Assert.NotNull(await EvidenceReceipt.ReadVerifiedAsync(Cas, loaded.Binding, Assert.Single(loaded.CheckResults)));
        Assert.True(ProofOfWorkPacketBuilder.Build(loaded, PowId.New(), WorkItemId.New(), [], Now).IsSuccess);
        Assert.Equal(MergeStatus.Merged, (await RunAsync(request)).Status);
        Assert.Equal(EffectState.Confirmed, (await Ledger.GetEffectAsync(effect)).EffectState);
        Assert.Equal(MergeStatus.Merged, (await RunAsync(request)).Status);
        Assert.Single(_puts);
        Assert.Single(_forge.Deletes);
        Assert.Single(await LeaseAsync(EventBusQueues.Events));
    }

    [Fact]
    public async Task SerializedQueuePinsHeadDispatchesDurablyAndEmitsOneTerminalEvent()
    {
        Assert.Same(Executor, _services.GetRequiredService<IMergeExecutor>());
        var request = await VerifyAsync();
        var second = await VerifyAsync(number: Number + 1);
        Assert.Equal(EnqueueStatus.Enqueued, (await Executor.EnqueueMergeRequestAsync(request)).Status);
        Assert.Equal(EnqueueStatus.Deduplicated, (await Executor.EnqueueMergeRequestAsync(request)).Status);
        await Executor.EnqueueMergeRequestAsync(second);
        var first = Assert.Single(await LeaseAsync(new("merge")));
        Assert.Equal($"repo:{Project}:main", first.OrderingKey);
        Assert.Equal(request.RoundKey.Value, first.IdempotencyKey);
        Assert.Equal(request, JsonSerializer.Deserialize<MergeRequest>(first.PayloadJson, NoeJsonConventions.Options));
        Assert.Empty(await LeaseAsync(new("merge")));
        var result = await RunAsync(request);
        Assert.Equal(MergeStatus.Merged, result.Status);
        Assert.Equal(Commit, result.MergeCommitSha);
        Assert.Equal(MergeStatus.Merged, (await RunAsync(request)).Status);
        var put = Assert.Single(_puts);
        Assert.Equal(Head.Value, put.ExpectedHeadSha);
        Assert.Equal(GitHubMergeMethod.Squash, put.Method);
        var effect = await Ledger.GetEffectAsync(put.EffectId!.Value);
        Assert.Equal($"merge:{Repo}:{Number}:{request.RoundKey}", effect.IntentKey.Value);
        Assert.Equal(EffectState.Confirmed, effect.EffectState);
        Assert.Equal(_term, effect.PlannedTerm);
        Assert.Equal(1, effect.Attempts);
        Assert.Contains(Commit.Value, effect.ReceiptJson);
        var delivery = Assert.Single(await LeaseAsync(EventBusQueues.Events));
        var envelope = JsonSerializer.Deserialize<NoeEventEnvelope>(delivery.PayloadJson, NoeJsonConventions.Options)!;
        Assert.True(envelope.IsTerminal);
        Assert.Equal("pr.merged", envelope.EventType);
        Assert.Equal(_context.WorkspaceId, envelope.WorkspaceId);
        Assert.Equal(effect.EffectId, envelope.OriginEffectId);
        Assert.Contains(Commit.Value, envelope.PayloadJson);
        Assert.True(await Queue.AckAsync(delivery, default));
        Assert.Empty(await LeaseAsync(EventBusQueues.Events));
        Assert.True(await Queue.AckAsync(first, default));
        Assert.Equal(second.RoundKey.Value, Assert.Single(await LeaseAsync(new("merge"))).IdempotencyKey);
    }

    [Fact]
    public async Task ConcurrentPrRechecksTheBaseAfterTheFirstPrLands()
    {
        var first = await VerifyAsync();
        var second = await VerifyAsync(number: Number + 1);
        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        _onMerge = async _ =>
        {
            entered.SetResult();
            await release.Task;
            _forge.Pr = _forge.Pr with { BaseSha = Commit.Value };
            return new(true, Commit.Value);
        };
        var one = RunAsync(first);
        await entered.Task.WaitAsync(TimeSpan.FromSeconds(5));
        var two = RunAsync(second);
        Assert.False(two.IsCompleted);
        release.SetResult();
        Assert.Equal(MergeStatus.Merged, (await one).Status);
        Assert.Equal(MergeStatus.BaseMoved, (await two).Status);
        Assert.Single(_puts);
        Assert.Equal(Head.Value, Assert.Single(_forge.Updates));
    }

    [Fact]
    public async Task QueueEnrollmentPinsPrHeadAndGroupCheckUsesOnlyTheVerifiedSyntheticSha()
    {
        _protection = _protection with { UsesMergeQueue = true, StrictUpToDate = false };
        var pr = await VerifyAsync();
        Assert.Equal(MergeStatus.EnqueuedInMergeQueue, (await RunAsync(pr)).Status);
        Assert.Equal(Head.Value, Assert.Single(_forge.Enqueues));
        _forge.Group = GitRevision.New();
        var forged = pr with { IsMergeGroup = true, ExpectedHeadSha = _forge.Group.Value };
        Assert.Equal(MergeStatus.BlockedByChecks, (await RunAsync(forged)).Status);
        var group = await VerifyAsync(group: true);
        Assert.Equal(MergeStatus.EnqueuedInMergeQueue, (await RunAsync(group)).Status);
        Assert.Equal(_forge.Group.Value.Value, Assert.Single(_groups).HeadSha);
        Assert.Single(_forge.Enqueues);
        Assert.Empty(_puts);
        Assert.Empty(await LeaseAsync(EventBusQueues.Events));
        _forge.Confirm();
        Assert.Equal(MergeStatus.Merged, (await RunAsync(pr)).Status);
        Assert.Single(await LeaseAsync(EventBusQueues.Events));
    }

    [Theory]
    [InlineData("local", MergeStatus.BlockedByPolicy)]
    [InlineData("authority", MergeStatus.BlockedByPolicy)]
    [InlineData("late-freeze", MergeStatus.BlockedByPolicy)]
    [InlineData("term", MergeStatus.BlockedByPolicy)]
    [InlineData("strict", MergeStatus.BlockedByPolicy)]
    [InlineData("bypass", MergeStatus.BlockedByPolicy)]
    [InlineData("unknown-bypass", MergeStatus.BlockedByPolicy)]
    [InlineData("unprotected", MergeStatus.BlockedByPolicy)]
    [InlineData("empty", MergeStatus.BlockedByPolicy)]
    [InlineData("disabled", MergeStatus.BlockedByPolicy)]
    [InlineData("policy", MergeStatus.BlockedByPolicy)]
    [InlineData("draft", MergeStatus.BlockedByPolicy)]
    [InlineData("closed", MergeStatus.BlockedByPolicy)]
    [InlineData("changed", MergeStatus.Conflict)]
    [InlineData("retargeted", MergeStatus.Conflict)]
    [InlineData("unmergeable", MergeStatus.Conflict)]
    [InlineData("review", MergeStatus.BlockedByChecks)]
    [InlineData("source", MergeStatus.BlockedByChecks)]
    [InlineData("pending", MergeStatus.BlockedByChecks)]
    [InlineData("superseded", MergeStatus.BlockedByChecks)]
    [InlineData("finding", MergeStatus.BlockedByChecks)]
    [InlineData("protected", MergeStatus.BlockedByProtectedPath)]
    [InlineData("stale-approval", MergeStatus.BlockedByProtectedPath)]
    public async Task NegativeAuthorizationRefusesBeforeSubmission(string scenario, MergeStatus expected)
    {
        var request = await VerifyAsync(protect: scenario is "protected" or "stale-approval");
        var binding = new RoundBinding(request.RoundKey, Head, InitialBase, Digest, false);
        switch (scenario)
        {
            case "local": _freeze.IsLocallyFrozenAsync(Project, default).Returns(true); break;
            case "authority": _freeze.IsAuthoritativelyFrozenAsync(Project, default).Returns(true); break;
            case "late-freeze": _freeze.IsLocallyFrozenAsync(Project, default).Returns(false, false, true); break;
            case "term": _term = _term.Next(); break;
            case "strict": _protection = _protection with { StrictUpToDate = false }; break;
            case "bypass": _context = _context with { AppBypassesProtection = true }; break;
            case "unknown-bypass": _context = _context with { AppBypassesProtection = null }; break;
            case "unprotected": _protection = _protection with { Protected = false }; break;
            case "empty": _effective = _effective with { MergePolicy = _effective.MergePolicy with { RequiredChecks = [] } }; break;
            case "disabled": _effective = _effective with { MergePolicy = _effective.MergePolicy with { AutoMerge = false } }; break;
            case "policy": _effective = _effective with { Digest = Sha256Digest.New() }; break;
            case "draft": _forge.Pr = _forge.Pr with { IsDraft = true }; break;
            case "closed": _forge.Pr = _forge.Pr with { State = "closed", MergeCommitSha = Commit.Value }; break;
            case "changed": _forge.Pr = _forge.Pr with { HeadSha = GitRevision.New().Value }; break;
            case "retargeted": _forge.Pr = _forge.Pr with { BaseRef = "other" }; break;
            case "unmergeable": _forge.Pr = _forge.Pr with { Mergeable = null }; break;
            case "review": _forge.Review = "CHANGES_REQUESTED"; break;
            case "source": _forge.Slug = "impostor"; break;
            case "pending": _app.ListCheckRunsAsync(Repo, Head.Value, default).Returns(
                (IReadOnlyList<GitHubCheckRun>)[new(1, "ci", Head.Value, "completed", "success"), new(2, "ci", Head.Value, "queued")]); break;
            case "superseded": await VerifyAsync(); break;
            case "finding":
                await Rounds.ApplyFindingsAsync(binding,
                    [new(FindingId.New(), "a.cs", 1, FindingSeverity.High, FindingTriage.Open, "bugs", "block")]);
                break;
            case "stale-approval":
                // Even a persisted approval flag cannot authorize a different binding.
                await _services.GetRequiredService<IVerificationRoundStore>().ApplyAsync(rows =>
                {
                    var original = rows.Get(request.RoundKey)!;
                    var stale = original with
                    {
                        Approval = new(binding with { HeadSha = GitRevision.New() },
                            new(PrincipalKind.User, UserId.New(), WorkspaceRole.Owner), Now),
                        Snapshot = original.Snapshot with { ProtectedPathApproved = true, VerificationState = VerificationState.Verified }
                    };
                    return new(new(stale, VerificationReason.None), [stale]);
                });
                break;
        }
        Assert.Equal(expected, (await RunAsync(request)).Status);
        await AssertNoSideEffectsAsync();
    }

    [Fact]
    public async Task PendingRetryDuringRemoteChecksInvalidatesThePreviouslyVerifiedRound()
    {
        var request = await VerifyAsync();
        var binding = new RoundBinding(request.RoundKey, Head, InitialBase, Digest, false);
        _app.ListCheckRunsAsync(Repo, Head.Value, default).Returns(async _ =>
        {
            await Rounds.RecordExternalCheckAsync(binding, new(EvidenceId.New(), new("ci", "actions"), 2,
                Head, EvidenceVerdict.Pending, null, Now));
            return (IReadOnlyList<GitHubCheckRun>)[new(1, "ci", Head.Value, "completed", "success")];
        });
        Assert.Equal(MergeStatus.BlockedByChecks, (await RunAsync(request)).Status);
        await AssertNoSideEffectsAsync();
    }

    [Theory]
    [InlineData(false, false)]
    [InlineData(true, false)]
    [InlineData(false, true)]
    [InlineData(true, true)]
    public async Task FinalRefusalAbortsOnlyTheUnsubmittedIntentAndFailsItsEffect(bool queue, bool invalidate)
    {
        _protection = _protection with { UsesMergeQueue = queue };
        var request = await VerifyAsync();
        if (invalidate)
        {
            var binding = new RoundBinding(request.RoundKey, Head, InitialBase, Digest, false);
            var reads = 0;
            async ValueTask<bool> CheckFreezeAsync()
            {
                if (++reads == 2) await Rounds.InvalidateAsync(binding, "Base moved");
                return false;
            }
            _freeze.IsLocallyFrozenAsync(Project, default).Returns(_ => CheckFreezeAsync());
        }
        else _freeze.IsLocallyFrozenAsync(Project, default).Returns(false, false, true);

        var result = await RunAsync(request);
        Assert.Equal(invalidate ? MergeStatus.BlockedByChecks : MergeStatus.BlockedByPolicy, result.Status);
        var intent = await ReadIntentAsync(request.RoundKey);
        Assert.Equal("aborted", intent.Status);
        Assert.NotNull(intent.CompletedAtMs);
        var failed = await Ledger.GetEffectAsync(new(intent.EffectId!));
        Assert.Equal(EffectState.Failed, failed.EffectState);
        Assert.Equal(intent.Reason, failed.FailureReason);
        Assert.Equal(queue ? "github.enqueue" : "github.merge", failed.EffectKind);
        _freeze.IsLocallyFrozenAsync(Project, default).Returns(false);
        Assert.Equal(result.Status, (await RunAsync(request)).Status);
        await AssertNoSideEffectsAsync();
    }

    [Fact]
    public async Task AbortedUpdateReleasesTheReservationBeforeTheNextRound()
    {
        var request = await VerifyAsync();
        _forge.Pr = _forge.Pr with { BaseSha = GitRevision.New().Value };
        _freeze.IsLocallyFrozenAsync(Project, default).Returns(false, false, true);
        Assert.Equal(MergeStatus.BlockedByPolicy, (await RunAsync(request)).Status);
        var intent = await ReadIntentAsync(request.RoundKey);
        Assert.Equal("aborted", intent.Status);
        Assert.Equal(0, intent.UpdateAttempts);
        await AssertNoSideEffectsAsync();

        _freeze.IsLocallyFrozenAsync(Project, default).Returns(false);
        var next = await VerifyAsync();
        _forge.Pr = _forge.Pr with { BaseSha = GitRevision.New().Value };
        var updated = await RunAsync(next);
        Assert.Equal(MergeStatus.BaseMoved, updated.Status);
        Assert.Equal(1, updated.UpdateAttempts);
        Assert.Single(_forge.Updates);
    }

    [Fact]
    public async Task FailedLedgerAuditRollsBackTheAbortMarker()
    {
        var request = await VerifyAsync();
        _freeze.IsLocallyFrozenAsync(Project, default).Returns(false, false, true);
        await _services.GetRequiredService<ISqliteWriteExecutor>().ExecuteAsync((unit, _) =>
        {
            using var command = unit.Connection.CreateCommand();
            command.Transaction = unit.Transaction;
            command.CommandText = """
                CREATE TRIGGER reject_failure BEFORE UPDATE ON effect_attempts WHEN NEW.outcome='failed'
                BEGIN SELECT RAISE(ABORT, 'ledger audit failed'); END
                """;
            return ValueTask.FromResult(command.ExecuteNonQuery());
        });
        await Assert.ThrowsAsync<SqliteException>(() => RunAsync(request));
        var intent = await ReadIntentAsync(request.RoundKey);
        Assert.Equal("merging", intent.Status);
        Assert.Null(intent.CompletedAtMs);
        Assert.Equal(EffectState.Dispatched, (await Ledger.GetEffectAsync(new(intent.EffectId!))).EffectState);
        await AssertNoSideEffectsAsync();
    }

    [Fact]
    public async Task ExactOwnerApprovalAndTrustedCheckSourcePermitMergeDespiteOtherAppsUsingTheName()
    {
        var request = await VerifyAsync(protect: true);
        var binding = new RoundBinding(request.RoundKey, Head, InitialBase, Digest, false);
        await Rounds.ApproveAsync(binding, new(binding, new(PrincipalKind.User, UserId.New(), WorkspaceRole.Owner), Now));
        _app.ListCheckRunsAsync(Repo, Head.Value, default).Returns((IReadOnlyList<GitHubCheckRun>)[
            new(1, "ci", Head.Value, "completed", "success"), new(3, "ci", Head.Value, "queued")]);
        Assert.Equal(MergeStatus.Merged, (await RunAsync(request)).Status);
        Assert.Single(_puts);
    }

    [Fact]
    public async Task HandlerWithoutMergeRequestCannotEnqueue()
    {
        var handler = HandlerVersionId.New();
        _policy.AuthorizeHandlerAsync(handler, new("merge.request"), Arg.Any<ResourceRef>(), default)
            .Returns(new Decision(false, "Missing capability."));
        var result = await Executor.EnqueueHandlerRequestAsync(handler, await VerifyAsync());
        Assert.Equal(NoeErrorCode.PolicyDenied, result.Error?.Code);
        Assert.Empty(await LeaseAsync(new("merge")));
    }

    [Theory]
    [InlineData(3)]
    [InlineData(1)]
    public async Task UpdateBudgetSurvivesNewHeadsRoundsAndRequestIds(int limit)
    {
        _effective = _effective with { MergePolicy = _effective.MergePolicy with { MaxUpdateAttempts = limit } };
        for (int attempt = 1; attempt <= limit + 1; attempt++)
        {
            _forge.Pr = _forge.Pr with { HeadSha = GitRevision.New().Value };
            var request = await VerifyAsync();
            _forge.Pr = _forge.Pr with { BaseSha = GitRevision.New().Value };
            var result = await RunAsync(request);
            Assert.Equal(Math.Min(attempt, limit), result.UpdateAttempts);
            if (attempt <= limit)
            {
                Assert.Equal(MergeStatus.BaseMoved, result.Status);
                Assert.Equal(request.ExpectedHeadSha.Value, _forge.Updates[^1]);
                Assert.Equal(MergeStatus.BaseMoved, (await RunAsync(request)).Status);
            }
            else
            {
                Assert.Equal(MergeStatus.NeedsYou, result.Status);
                Assert.Contains($"{limit} update-branch attempts", result.Reason);
            }
        }
        Assert.Equal(limit, _forge.Updates.Count);
        Assert.Empty(_puts);
    }

    [Fact]
    public async Task RetargetingToReleaseCannotResetTheThreeAttemptBudget()
    {
        for (int attempt = 1; attempt <= 3; attempt++)
        {
            var request = await VerifyAsync();
            _forge.Pr = _forge.Pr with { BaseSha = GitRevision.New().Value };
            Assert.Equal(MergeStatus.BaseMoved, (await RunAsync(request)).Status);
        }

        _forge.Pr = _forge.Pr with { BaseRef = "release" };
        _app.GetBranchProtectionAsync(Repo, "release", default).Returns(_protection with { Branch = "release" });
        var retargeted = await VerifyAsync();
        _forge.Pr = _forge.Pr with { BaseSha = GitRevision.New().Value };
        var blocked = await RunAsync(retargeted);
        Assert.Equal(MergeStatus.NeedsYou, blocked.Status);
        Assert.Equal(3, blocked.UpdateAttempts);
        Assert.Contains("3 update-branch attempts", blocked.Reason);
        Assert.Equal(3, _forge.Updates.Count);
        Assert.Empty(_puts);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task ContributorBranchRequiresExplicitUpdateGrant(bool authorized)
    {
        _context = _context with { NoeOwnedBranch = false, ContributorAuthorizedUpdate = authorized };
        var request = await VerifyAsync();
        _forge.Pr = _forge.Pr with { BaseSha = GitRevision.New().Value };
        var result = await RunAsync(request);
        Assert.Equal(authorized ? MergeStatus.BaseMoved : MergeStatus.BlockedByPolicy, result.Status);
        Assert.Equal(authorized ? 1 : 0, _forge.Updates.Count);
        Assert.Empty(_puts);
    }

    [Theory]
    [InlineData(409, false)]
    [InlineData(422, false)]
    [InlineData(409, true)]
    public async Task RejectionRefetchesPrBeforeAttemptingExpectedHeadUpdate(int code, bool headChanged)
    {
        _onMerge = _ =>
        {
            _forge.Pr = _forge.Pr with { HeadSha = headChanged ? GitRevision.New().Value : Head.Value, BaseSha = GitRevision.New().Value };
            throw new HttpRequestException("out of date", null, (HttpStatusCode)code);
        };
        var result = await RunAsync(await VerifyAsync());
        Assert.Equal(headChanged ? MergeStatus.Conflict : MergeStatus.BaseMoved, result.Status);
        if (headChanged) Assert.Empty(_forge.Updates);
        else Assert.Equal(Head.Value, Assert.Single(_forge.Updates));
        Assert.Equal(EffectState.Failed, (await Ledger.GetEffectAsync(Assert.Single(_puts).EffectId!.Value)).EffectState);
        Assert.Empty(_forge.Deletes);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task TimeoutOrMissingShaRequiresPositiveReconciliationBeforeAnyCleanup(bool timeout)
    {
        _onMerge = _ => timeout ? throw new TimeoutException() : Task.FromResult(new GitHubMergeResult(true));
        var request = await VerifyAsync();
        var result = await RunAsync(request);
        Assert.Equal(MergeStatus.NeedsYou, result.Status);
        Assert.Null(result.MergeCommitSha);
        var id = Assert.Single(_puts).EffectId!.Value;
        Assert.Equal(EffectState.OutcomeUnknown, (await Ledger.GetEffectAsync(id)).EffectState);
        Assert.Equal(MergeStatus.NeedsYou, (await RunAsync(request)).Status);
        Assert.Single(_puts);
        _forge.Pr = _forge.Pr with { BaseSha = GitRevision.New().Value };
        Assert.Equal(MergeStatus.NeedsYou, (await RunAsync(request)).Status);
        Assert.Empty(_forge.Updates);
        Assert.False((await Executor.CleanupAfterMergeAsync(Project, Repo, Number, Head, Base, default)).IsSuccess);
        _forge.Pr = _forge.Pr with { State = "closed", MergeCommitSha = Commit.Value };
        Assert.Equal(ReconcileOutcome.StillUnknown, (await Ledger.ReconcileAsync(id)).Outcome);
        _forge.Confirm();
        _forge.Pr = _forge.Pr with { HeadSha = GitRevision.New().Value };
        Assert.Equal(ReconcileOutcome.StillUnknown, (await Ledger.ReconcileAsync(id)).Outcome);
        _forge.Pr = _forge.Pr with { HeadSha = Head.Value };
        Assert.Equal(ReconcileOutcome.Confirmed, (await Ledger.ReconcileAsync(id)).Outcome);
        Assert.Equal(EffectState.Confirmed, (await Ledger.GetEffectAsync(id)).EffectState);
        _forge.Pr = _forge.Pr with { MergeCommitSha = GitRevision.New().Value };
        Assert.Equal(MergeStatus.NeedsYou, (await RunAsync(request)).Status);
        _forge.Confirm();
        Assert.Empty(_forge.Deletes);
        Assert.Empty(await LeaseAsync(EventBusQueues.Events));
        Assert.Equal(MergeStatus.Merged, (await RunAsync(request)).Status);
        Assert.Single(_forge.Deletes);
        Assert.Single(_puts);
    }

    [Fact]
    public async Task TimeoutWithImmediatePositiveReadConfirmsOnce()
    {
        _onMerge = _ =>
        {
            _forge.Confirm();
            throw new TimeoutException();
        };
        Assert.Equal(MergeStatus.Merged, (await RunAsync(await VerifyAsync())).Status);
        var effect = await Ledger.GetEffectAsync(Assert.Single(_puts).EffectId!.Value);
        Assert.Equal(EffectState.Confirmed, effect.EffectState);
        Assert.Single(_forge.Deletes);
    }

    [Theory]
    [InlineData("matching")]
    [InlineData("advanced")]
    [InlineData("race")]
    [InlineData("automatic")]
    public async Task RemoteCleanupIsConditionalAndReturnsTheObservedTipAndThreads(string scenario)
    {
        var newer = GitRevision.New();
        if (scenario == "advanced") _forge.Tip = newer;
        if (scenario == "race") _forge.PushDuringDelete = newer;
        if (scenario == "automatic") _forge.Automatic = true;

        // Simulate a lagging read after the authoritative PUT. Resume cleanup from the recorded receipt.
        _onMerge = _ => Task.FromResult(new GitHubMergeResult(true, Commit.Value));
        var request = await VerifyAsync();
        Assert.Equal(MergeStatus.Merged, (await RunAsync(request)).Status);
        Assert.Empty(_forge.Deletes);
        Assert.Empty(await LeaseAsync(EventBusQueues.Events));
        _forge.Confirm();
        _forge.Pr = _forge.Pr with { MergeCommitSha = GitRevision.New().Value };
        Assert.False((await Executor.CleanupAfterMergeAsync(Project, Repo, Number, Head, Base, default)).IsSuccess);
        _forge.Confirm();
        var cleanup = (await Executor.CleanupAfterMergeAsync(Project, Repo, Number, Head, Base, default)).Value;
        Assert.Equal(_context.OwningThreads, cleanup.SettledThreadIds);
        Assert.Equal(scenario == "matching", cleanup.RemoteBranchDeleted);
        if (scenario is "race" or "advanced")
        {
            Assert.Equal(newer, cleanup.ObservedRemoteTipSha);
            Assert.Equal(newer, _forge.Tip);
        }
        if (scenario == "automatic") Assert.Equal(0, _forge.TipReads);
        if (scenario is "automatic" or "advanced") Assert.Empty(_forge.Deletes);
        else Assert.Equal(Head.Value, Assert.Single(_forge.Deletes));
        Assert.Single(await LeaseAsync(EventBusQueues.Events));
    }

    [Theory]
    [InlineData("landed")]
    [InlineData("unmerged")]
    [InlineData("changed")]
    public async Task RealGitRequiresEqualMergeTreeAndCompareAndSwapOfVerifiedTip(string scenario)
    {
        var path = Directory.CreateDirectory(Path.Combine(_directory.FullName, "work")).FullName;
        var git = new GitProcessRunner();
        async Task<string> RunGit(params string[] args)
        {
            var result = await git.RunAsync(path, args);
            Assert.True(result.ExitCode == 0, result.Stderr);
            return result.Stdout.Trim();
        }

        await RunGit("init", "-b", Base);
        await RunGit("config", "user.name", "Noe");
        await RunGit("config", "user.email", "noe@example.invalid");
        await RunGit("config", "commit.gpgSign", "false");
        await RunGit("commit", "--allow-empty", "-m", "base");
        await RunGit("checkout", "-b", Branch);
        await File.WriteAllTextAsync(Path.Combine(path, "change"), "land me");
        await RunGit("add", "change");
        await RunGit("commit", "-m", "topic");
        var head = GitRevision.Parse(await RunGit("rev-parse", "HEAD"));
        if (scenario == "changed") await RunGit("commit", "--allow-empty", "-m", "keep me");
        var localTip = await RunGit("rev-parse", "HEAD");
        await RunGit("checkout", Base);
        if (scenario != "unmerged")
        {
            await RunGit("merge", "--squash", head.Value);
            await RunGit("commit", "-m", "landed as squash");
        }
        await RunGit("update-ref", "refs/remotes/origin/main", "HEAD");
        _context = _context with { LocalRepositoryPath = path };
        _forge.Pr = _forge.Pr with { HeadSha = head.Value };
        _forge.Automatic = true;
        _onMerge = _ => Task.FromResult(new GitHubMergeResult(true, Commit.Value));
        await RunAsync(await VerifyAsync());
        _forge.Confirm();
        var result = (await Executor.CleanupAfterMergeAsync(Project, Repo, Number, head, Base, default)).Value;
        Assert.Equal(scenario != "unmerged", result.MergeTreeEqualToBase);
        Assert.Equal(scenario == "landed", result.LocalRefDeleted);
        if (scenario == "landed") Assert.Empty(await RunGit("branch", "--list", Branch));
        else Assert.Equal(localTip, await RunGit("rev-parse", Branch));
    }

    [Theory]
    [InlineData("freeze-cancel")]
    [InlineData("freeze-throw")]
    [InlineData("round-cancel")]
    [InlineData("round-throw")]
    public async Task PreSubmissionCancellationOrReadFailureAbortsIntentAndFailsEffect(string scenario)
    {
        var request = await VerifyAsync();
        using var cts = new CancellationTokenSource();
        var freezeCalls = 0;

        if (scenario is "freeze-cancel" or "freeze-throw")
        {
            _freeze.IsLocallyFrozenAsync(Project, Arg.Any<CancellationToken>()).Returns(call =>
            {
                if (++freezeCalls < 3) return ValueTask.FromResult(false);
                if (scenario == "freeze-cancel")
                {
                    cts.Cancel();
                    return ValueTask.FromCanceled<bool>(cts.Token);
                }
                return ValueTask.FromException<bool>(new IOException("freeze store unavailable"));
            });
            if (scenario == "freeze-cancel")
                await Assert.ThrowsAnyAsync<OperationCanceledException>(() => Executor.ExecuteMergeAsync(request, cts.Token));
            else
                await Assert.ThrowsAsync<IOException>(() => Executor.ExecuteMergeAsync(request, cts.Token));
        }
        else
        {
            var innerStore = Store;
            var wrappedStore = Substitute.For<IVerificationRoundStore>();
            var getCalls = 0;
            wrappedStore.GetAsync(Arg.Any<RoundKey>(), Arg.Any<CancellationToken>()).Returns(call =>
            {
                if (++getCalls < 2)
                    return innerStore.GetAsync(call.ArgAt<RoundKey>(0), call.ArgAt<CancellationToken>(1));
                if (scenario == "round-cancel")
                {
                    cts.Cancel();
                    return ValueTask.FromCanceled<VerificationRound?>(cts.Token);
                }
                return ValueTask.FromException<VerificationRound?>(new IOException("round store unavailable"));
            });
            wrappedStore.ApplyAsync(Arg.Any<Func<IVerificationRoundReader, VerificationWrite>>(), Arg.Any<CancellationToken>())
                .Returns(call => innerStore.ApplyAsync(
                    call.ArgAt<Func<IVerificationRoundReader, VerificationWrite>>(0),
                    call.ArgAt<CancellationToken>(1)));

            var customExecutor = new NoeMergeExecutor(
                Queue, _app, _services.GetRequiredService<GitHubMergeApi>(), _freeze, _contexts, _policy,
                wrappedStore, Ledger, () => _term, _services.GetRequiredService<MergeIntentStore>(),
                _services.GetRequiredService<PostMergeCleanupService>(), TimeProvider.System);

            if (scenario == "round-cancel")
                await Assert.ThrowsAnyAsync<OperationCanceledException>(() => customExecutor.ExecuteMergeAsync(request, cts.Token));
            else
                await Assert.ThrowsAsync<IOException>(() => customExecutor.ExecuteMergeAsync(request, cts.Token));
        }

        var intent = await ReadIntentAsync(request.RoundKey);
        Assert.Equal("aborted", intent.Status);
        Assert.NotNull(intent.CompletedAtMs);
        var failed = await Ledger.GetEffectAsync(new(intent.EffectId!));
        Assert.Equal(EffectState.Failed, failed.EffectState);
        Assert.Equal(intent.Reason, failed.FailureReason);
        await AssertNoSideEffectsAsync();
    }

    [Fact]
    public async Task RemoteSubmissionThrowDoesNotAbortIntentAndMarksOutcomeUnknown()
    {
        var request = await VerifyAsync();
        _onMerge = _ => throw new InvalidOperationException("provider crashed after send");
        await Assert.ThrowsAsync<InvalidOperationException>(() => RunAsync(request));

        var intent = await ReadIntentAsync(request.RoundKey);
        Assert.Equal("merging", intent.Status);
        Assert.Null(intent.CompletedAtMs);
        var effect = await Ledger.GetEffectAsync(new(intent.EffectId!));
        Assert.Equal(EffectState.OutcomeUnknown, effect.EffectState);
        Assert.Single(_puts);
    }

    [Fact]
    public async Task PostMergeCleanupSerializesViaCloneLockRegistryAndRechecksWorktreeOccupancy()
    {
        var sharedLocks = new CloneLockRegistry();
        await _services.DisposeAsync();
        var dbPath = Path.Combine(_directory.FullName, "cleanup-lock.db");
        _services = BuildServices(dbPath, locks: sharedLocks);
        await _services.GetRequiredService<LedgerSchemaInitializer>().InitializeAsync();
        await using var model = new IntentSchema();
        var sql = model.Database.GenerateCreateScript();
        await _services.GetRequiredService<ISqliteWriteExecutor>().ExecuteAsync(async (unit, ct) =>
        {
            await QueueSchemaInitializer.InitializeAsync(unit.Connection, unit.Transaction, ct);
            using var command = unit.Connection.CreateCommand();
            command.Transaction = unit.Transaction;
            command.CommandText = sql;
            return await command.ExecuteNonQueryAsync(ct);
        });

        var path = Directory.CreateDirectory(Path.Combine(_directory.FullName, "lock-work")).FullName;
        var git = new GitProcessRunner();
        async Task<string> RunGit(params string[] args)
        {
            var result = await git.RunAsync(path, args);
            Assert.True(result.ExitCode == 0, result.Stderr);
            return result.Stdout.Trim();
        }

        await RunGit("init", "-b", Base);
        await RunGit("config", "user.name", "Noe");
        await RunGit("config", "user.email", "noe@example.invalid");
        await RunGit("config", "commit.gpgSign", "false");
        await RunGit("commit", "--allow-empty", "-m", "base");
        await RunGit("checkout", "-b", Branch);
        await File.WriteAllTextAsync(Path.Combine(path, "change"), "land me");
        await RunGit("add", "change");
        await RunGit("commit", "-m", "topic");
        var head = GitRevision.Parse(await RunGit("rev-parse", "HEAD"));
        await RunGit("checkout", Base);
        await RunGit("merge", "--squash", head.Value);
        await RunGit("commit", "-m", "landed as squash");
        await RunGit("update-ref", "refs/remotes/origin/main", "HEAD");

        _context = _context with { LocalRepositoryPath = path };
        _forge.Pr = _forge.Pr with { HeadSha = head.Value };
        _forge.Automatic = true;
        _onMerge = _ => Task.FromResult(new GitHubMergeResult(true, Commit.Value));
        await RunAsync(await VerifyAsync());
        _forge.Confirm();

        var commonDir = await new GitWorktreeManager(git, sharedLocks).GetCommonDirectoryAsync(path);
        var linkedWorktree = Path.Combine(_directory.FullName, "active-wt");
        Task<NoeResult<CleanupOutcome>> cleanupTask;
        await using (await sharedLocks.AcquireAsync(commonDir))
        {
            cleanupTask = Executor.CleanupAfterMergeAsync(Project, Repo, Number, head, Base, default);
            await Task.Delay(100);
            Assert.False(cleanupTask.IsCompleted);

            // Acquire the branch in an active worktree without changing its tip SHA while holding the clone lock.
            await RunGit("worktree", "add", "--quiet", "--", linkedWorktree, Branch);
            await Task.Delay(50);
            Assert.False(cleanupTask.IsCompleted);
        }

        // Cleanup must wait until the lock is released, then see the branch is occupied and preserve it.
        var outcome = (await cleanupTask.WaitAsync(TimeSpan.FromSeconds(10))).Value;
        Assert.False(outcome.LocalRefDeleted);
        Assert.Equal(head.Value, await RunGit("rev-parse", Branch));
        Assert.Contains("in use", outcome.SkipReason, StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public async Task RevertPlansRunInReverseOrderAndRequireMatchingMergedCommitAndEffectMarker()
    {
        var first = new RevertTarget("other/repo", 1, GitRevision.New(), EffectId.New());
        var second = new RevertTarget(Repo, Number, Commit, EffectId.New());
        var plans = RevertPrHelper.PlanFailedAllOrNone([first, second]);
        Assert.Equal([second, first], plans.Select(p => p.Target));
        Assert.Equal(RevertPrHelper.Plan(second), plans[0]);
        var helper = _services.GetRequiredService<RevertPrHelper>();
        Assert.False((await helper.RequestAsync(plans[0])).IsSuccess);
        Assert.Empty(_forge.Reverts);
        _forge.Confirm();
        Assert.True((await helper.RequestAsync(plans[0])).IsSuccess);
        Assert.Contains($"<!-- noe:effect:{second.EffectId} -->", Assert.Single(_forge.Reverts));
    }

    private sealed class Forge : HttpMessageHandler
    {
        public GitHubPullRequestState Pr = new(Repo, Number, Head.Value, InitialBase.Value, Base, "open", false, true, "clean");
        public bool Merged;
        public bool Automatic;
        public GitRevision? Tip = Head;
        public GitRevision? Group;
        public GitRevision? PushDuringDelete;
        public string Review = "APPROVED";
        public string Slug = "actions";
        public int TipReads;
        public readonly List<string> Updates = [];
        public readonly List<string> Deletes = [];
        public readonly List<string> Enqueues = [];
        public readonly List<string> Reverts = [];

        public void Confirm()
        {
            Merged = true;
            Pr = Pr with { State = "closed", MergeCommitSha = Commit.Value };
        }

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            var path = request.RequestUri!.AbsolutePath;
            if (path.StartsWith($"/repos/{Repo}/check-runs/", StringComparison.Ordinal))
            {
                var id = int.Parse(path.Split('/')[^1]);
                return Json(new { id, name = "ci", head_sha = Group?.Value ?? Pr.HeadSha,
                    app = new { slug = id == 3 ? "unrelated" : Slug }, status = "completed", conclusion = "success" });
            }
            if (path == $"/repos/{Repo}/git/ref/heads/{Branch}")
            {
                TipReads++;
                return Tip == null ? new(HttpStatusCode.NotFound) : Json(new { @object = new { sha = Tip.Value.Value } });
            }
            var payload = await request.Content!.ReadFromJsonAsync<JsonElement>(ct);
            if (path.EndsWith("/update-branch", StringComparison.Ordinal))
            {
                Assert.Equal(HttpMethod.Put, request.Method);
                Updates.Add(payload.GetProperty("expected_head_sha").GetString()!);
                return new(HttpStatusCode.Accepted);
            }
            Assert.Equal("/graphql", path);
            var query = payload.GetProperty("query").GetString()!;
            if (query.StartsWith("query", StringComparison.Ordinal))
            {
                var pull = new
                {
                    id = "PR", headRefOid = Pr.HeadSha, headRefName = Branch, headRepository = new { nameWithOwner = Repo },
                    baseRefOid = Pr.BaseSha, baseRefName = Pr.BaseRef, merged = Merged,
                    mergeCommit = new { oid = Pr.MergeCommitSha }, reviewDecision = Review,
                    mergeQueueEntry = Group == null ? null : new { headCommit = new { oid = Group.Value.Value } }
                };
                return Json(new { data = new { repository = new { id = "REPO", deleteBranchOnMerge = Automatic,
                    defaultBranchRef = new { name = Base }, pullRequest = pull } } });
            }
            var input = payload.GetProperty("variables").GetProperty("input");
            if (query.Contains("enqueuePullRequest", StringComparison.Ordinal))
            {
                Enqueues.Add(input.GetProperty("expectedHeadOid").GetString()!);
                return Json(new { data = new { enqueuePullRequest = new { mergeQueueEntry = new { id = "entry" } } } });
            }
            if (query.Contains("revertPullRequest", StringComparison.Ordinal))
            {
                Reverts.Add(input.GetProperty("body").GetString()!);
                return Json(new { data = new { revertPullRequest = new { revertPullRequest = new { url = "https://example.invalid/1" } } } });
            }
            Assert.Contains("updateRefs", query);
            var update = input.GetProperty("refUpdates")[0];
            Assert.Equal($"refs/heads/{Branch}", update.GetProperty("name").GetString());
            var expected = update.GetProperty("beforeOid").GetString()!;
            Assert.Equal(new string('0', expected.Length), update.GetProperty("afterOid").GetString());
            Deletes.Add(expected);
            Tip = PushDuringDelete ?? Tip;
            if (Tip?.Value != expected) return Json(new { errors = new[] { "ref changed" } });
            Tip = null;
            return Json(new { data = new { updateRefs = new { clientMutationId = expected } } });
        }

        private static HttpResponseMessage Json(object value) => new(HttpStatusCode.OK) { Content = JsonContent.Create(value) };
    }
}
