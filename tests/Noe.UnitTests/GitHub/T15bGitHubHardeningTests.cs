using System.Reflection;
using Noe.Abstractions.Policy;
using Noe.Contracts.Agents;
using Noe.Contracts.Policy;
using Noe.GitHub.Ingress;
using Noe.GitHub.Merge;
using Noe.Ledger;
using Noe.Primitives;
using NSubstitute;
using NSubstitute.ExceptionExtensions;

namespace Noe.UnitTests.GitHub;

/// <summary>FX-T15B regressions: R-RET15A M6 and L10, and R-RESBXLOW L4.</summary>
public sealed class T15bGitHubHardeningTests : IAsyncLifetime
{
    private const UnixFileMode OwnerOnly = UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute;

    private GitHubIngressFixture _f = null!;

    public async Task InitializeAsync() => _f = await GitHubIngressFixture.CreateAsync();

    public async Task DisposeAsync() => await _f.DisposeAsync();

    // -------------------------------------------------------------------------
    // R-RET15A M6: replay dedupe ignores the unsigned X-GitHub-Event header
    // -------------------------------------------------------------------------

    [Fact]
    public async Task RRet15aM6_CapturedSignedBodyReplayedUnderAnotherEventName_IsDeduplicated()
    {
        var body = GitHubIngressPayloads.PullRequestSynchronize(title: "captured");

        var original = await _f.SendAsync("d-m6-original", "pull_request", body);
        // Same signed bytes, fresh delivery ID, and an event header the signature does not cover.
        var replay = await _f.SendAsync("d-m6-replay", "issue_comment", body);

        Assert.Equal(202, original.StatusCode);
        Assert.Equal(200, replay.StatusCode);
        Assert.True(replay.Duplicate);
        Assert.Equal("d-m6-original", replay.Receipt!.DeliveryId);
        Assert.Equal(original.Receipt!.WebhookId, replay.Receipt.WebhookId);
        Assert.Equal(1L, _f.Receipts);
        Assert.Equal(1L, _f.QueueItems);
        Assert.Equal(0L, _f.Count("SELECT count(*) FROM github_inbox_deliveries WHERE delivery_id = 'd-m6-replay'"));
    }

    [Fact]
    public void RRet15aM6_ReplayLookupIsIndexedOnDigestAndReceiptTime_NotOnEventName()
    {
        Assert.Equal(1L, _f.Count("""
            SELECT count(*) FROM sqlite_schema
            WHERE type = 'index' AND name = 'ix_github_inbox_deliveries_payload_received'
              AND sql LIKE '%(payload_digest, received_at_ms)%'
            """));
        Assert.Equal(0L, _f.Count("SELECT count(*) FROM sqlite_schema WHERE type = 'index' AND name = 'ix_github_inbox_deliveries_payload'"));
        Assert.DoesNotContain("event_name", GitHubIngressSchemaSql.ReplayIndex, StringComparison.Ordinal);
    }

    // -------------------------------------------------------------------------
    // R-RET15A L10: payload root must not be a symlink; subdirectories are owner-only
    // -------------------------------------------------------------------------

    [Fact]
    public async Task RRet15aL10_StagingAndFanoutDirectoriesAreOwnerOnly()
    {
        if (OperatingSystem.IsWindows())
            return;

        var body = GitHubIngressPayloads.PullRequestSynchronize(title: "private dirs");
        var accepted = await _f.SendAsync("d-l10-dirs", "pull_request", body);
        Assert.Equal(202, accepted.StatusCode);

        var digest = accepted.Receipt!.PayloadDigest.Value;
        var root = _f.Options.PayloadDirectory;
        foreach (var directory in new[]
                 {
                     root,
                     _f.Payloads.StagingDirectory,
                     Path.Combine(root, "sha256"),
                     Path.Combine(root, "sha256", digest[..2]),
                 })
        {
            Assert.True(Directory.Exists(directory), directory);
            Assert.Equal(OwnerOnly, File.GetUnixFileMode(directory));
        }

        // A loosened fanout directory is tightened again by the next store into it (here a deduplicated replay,
        // whose payload is persisted before the receipt lookup).
        var fanout = Path.Combine(root, "sha256", digest[..2]);
        File.SetUnixFileMode(fanout, OwnerOnly | UnixFileMode.GroupRead | UnixFileMode.GroupExecute | UnixFileMode.OtherRead);
        var again = await _f.SendAsync("d-l10-dirs-again", "pull_request", body);
        Assert.True(again.Duplicate);
        Assert.Equal(OwnerOnly, File.GetUnixFileMode(fanout));
    }

    [Fact]
    public void RRet15aL10_SymlinkedPayloadRootIsRejectedBeforeItsTargetIsChmodded()
    {
        if (OperatingSystem.IsWindows())
            return;

        var scratch = Directory.CreateTempSubdirectory("noe-t15b-l10-");
        try
        {
            var target = Directory.CreateDirectory(Path.Combine(scratch.FullName, "elsewhere"));
            const UnixFileMode Shared = OwnerOnly | UnixFileMode.GroupRead | UnixFileMode.GroupExecute |
                UnixFileMode.OtherRead | UnixFileMode.OtherExecute;
            File.SetUnixFileMode(target.FullName, Shared);
            var link = Path.Combine(scratch.FullName, "payloads");
            Directory.CreateSymbolicLink(link, target.FullName);

            var options = new GitHubIngressOptions
            {
                PayloadDirectory = link,
                WebhookSecrets = [GitHubIngressFixture.Secret],
                AppId = 777,
            };

            var error = Assert.Throws<InvalidOperationException>(() => new GitHubPayloadStore(options));
            Assert.Contains("symbolic link", error.Message, StringComparison.Ordinal);
            Assert.Equal(Shared, File.GetUnixFileMode(target.FullName));
            Assert.False(Directory.Exists(Path.Combine(target.FullName, "staging")));

            // A symlinked staging directory inside a real root is refused too.
            var realRoot = Directory.CreateDirectory(Path.Combine(scratch.FullName, "real"));
            Directory.CreateSymbolicLink(Path.Combine(realRoot.FullName, "staging"), target.FullName);
            Assert.Throws<InvalidOperationException>(() => new GitHubPayloadStore(new GitHubIngressOptions
            {
                PayloadDirectory = realRoot.FullName,
                WebhookSecrets = [GitHubIngressFixture.Secret],
                AppId = 777,
            }));
            Assert.Equal(Shared, File.GetUnixFileMode(target.FullName));
        }
        finally
        {
            scratch.Delete(recursive: true);
        }
    }

    // -------------------------------------------------------------------------
    // R-RESBXLOW L4: an already-OutcomeUnknown effect must still be this worker's own dispatch
    // -------------------------------------------------------------------------

    private static readonly AuthorityTerm WorkerTerm = new(5);

    private static MergeRequest Request(AuthorityTerm term) => new(
        RequestId.New(), new ProjectId("project-merge"), "octo/repo", 42, "main", RoundKey.New(),
        GitRevision.New(), GitRevision.New(), Sha256Digest.Compute("policy"), term, IsMergeGroup: false,
        RequestedByUserId: null, RequestedAtUtc: DateTimeOffset.UnixEpoch);

    private static EffectRecord Effect(EffectId id, EffectState state, AuthorityTerm? dispatchedTerm, int attempts) => new(
        id, new IntentKey("merge:octo/repo:42:round"), GitHubMergeReconciler.Kind, state, WorkerTerm, dispatchedTerm, attempts,
        ReceiptJson: null, FailureReason: null, DateTimeOffset.UnixEpoch, DateTimeOffset.UnixEpoch, new ProjectId("project-merge"),
        PayloadJson: "{}", CorrelationId: "round");

    /// <summary>Runs the executor's private EnsureOutcomeUnknownAsync against a ledger that already left Dispatched.</summary>
    private static async Task EnsureOutcomeUnknownAsync(MergeRequest request, EffectRecord planned, EffectRecord current)
    {
        var ledger = Substitute.For<IExecutionLedger>();
        ledger.MarkOutcomeUnknownAsync(planned.EffectId, Arg.Any<string>(), Arg.Any<CancellationToken>())
            .Throws(new InvalidOperationException("Effect is not dispatched."));
        ledger.PlanAsync(Arg.Any<EffectIntent>(), Arg.Any<CancellationToken>()).Returns(ValueTask.FromResult(current));

        // EnsureOutcomeUnknownAsync touches only the ledger and the request.
        var executor = new NoeMergeExecutor(null!, null!, null!, null!, null!, null!, null!, ledger, () => WorkerTerm,
            null!, null!, TimeProvider.System);
        var method = typeof(NoeMergeExecutor).GetMethod("EnsureOutcomeUnknownAsync", BindingFlags.NonPublic | BindingFlags.Instance)!;
        await ((ValueTask)method.Invoke(executor, [request, planned, "GitHub submission interrupted."])!).AsTask();
    }

    [Fact]
    public async Task RResbxlowL4_AlreadyOutcomeUnknown_UnderTheWorkersOwnTermAndAttempt_IsIdempotent()
    {
        var id = EffectId.New();
        var planned = Effect(id, EffectState.Planned, null, 0);

        // Forced recovery quarantined this worker's own dispatch: same effect, same term, one attempt.
        await EnsureOutcomeUnknownAsync(Request(WorkerTerm), planned, Effect(id, EffectState.OutcomeUnknown, WorkerTerm, 1));
    }

    [Fact]
    public async Task RResbxlowL4_StaleWorker_CannotAdoptANewerTermsOutcomeUnknown()
    {
        var id = EffectId.New();
        var planned = Effect(id, EffectState.Planned, null, 0);

        // A newer term re-dispatched the effect, and its own attempt is now OutcomeUnknown.
        var newerTerm = await Assert.ThrowsAsync<StaleAuthorityTermException>(() => EnsureOutcomeUnknownAsync(
            Request(WorkerTerm), planned, Effect(id, EffectState.OutcomeUnknown, new AuthorityTerm(6), 2)));
        Assert.Contains(id.Value, newerTerm.Message, StringComparison.Ordinal);

        // Same term, but another attempt re-dispatched it after this worker's.
        await Assert.ThrowsAsync<StaleAuthorityTermException>(() => EnsureOutcomeUnknownAsync(
            Request(WorkerTerm), planned, Effect(id, EffectState.OutcomeUnknown, WorkerTerm, 2)));

        // The worker's request term is older than the term that dispatched the effect.
        await Assert.ThrowsAsync<StaleAuthorityTermException>(() => EnsureOutcomeUnknownAsync(
            Request(new AuthorityTerm(4)), planned, Effect(id, EffectState.OutcomeUnknown, WorkerTerm, 1)));
    }

    [Theory]
    [InlineData(EffectState.Confirmed)]
    [InlineData(EffectState.Failed)]
    [InlineData(EffectState.Dispatched)]
    public async Task RResbxlowL4_SettledOrLiveEffects_RethrowTheInvalidTransition(EffectState state)
    {
        var id = EffectId.New();
        var error = await Assert.ThrowsAsync<InvalidOperationException>(() => EnsureOutcomeUnknownAsync(
            Request(WorkerTerm), Effect(id, EffectState.Planned, null, 0), Effect(id, state, WorkerTerm, 1)));
        Assert.IsNotType<StaleAuthorityTermException>(error);
        Assert.Equal("Effect is not dispatched.", error.Message);
    }

    [Fact]
    public async Task RResbxlowL4_IntentNowMapsToAnotherEffect_RethrowsTheConflict()
    {
        var planned = Effect(EffectId.New(), EffectState.Planned, null, 0);
        var error = await Assert.ThrowsAsync<InvalidOperationException>(() => EnsureOutcomeUnknownAsync(
            Request(WorkerTerm), planned, Effect(EffectId.New(), EffectState.OutcomeUnknown, WorkerTerm, 1)));
        Assert.IsNotType<StaleAuthorityTermException>(error);
    }
}
