using System.Globalization;
using System.Text.Json.Nodes;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Time.Testing;
using Noe.Abstractions.Events;
using Noe.Abstractions.Policy;
using Noe.Abstractions.Queues;
using Noe.Contracts.Events;
using Noe.Data.Writers;
using Noe.Events.Execution;
using Noe.Events.Runtime;
using Noe.Events.Tests.Runtime;
using Noe.Ledger;
using Noe.Policy.Engine;
using Noe.Policy.Parsing;
using Noe.Policy.Service;
using Noe.Primitives;
using Noe.Queues.Engine;
using NSubstitute;
using PolicyCapability = Noe.Contracts.Policy.Capability;

namespace Noe.Events.Tests.Execution;

/// <summary>
/// Durable <c>@noe/events</c> handler execution (packet V03) on the real SQLite stack: the D04
/// <see cref="MainSqliteWriterActor"/>, the D07 <see cref="SqliteExecutionLedger"/> and the D05
/// <see cref="SqliteQueueEngine"/> share one temporary <c>noe.db</c> that is closed and reopened to simulate a crash.
/// </summary>
public sealed class DurableHandlerExecutionTests : IAsyncLifetime
{
    private static readonly DateTimeOffset Start = new(2026, 12, 18, 9, 30, 0, TimeSpan.Zero);
    private static readonly ProjectId Project = new("proj-v03");
    private static readonly HandlerId PrFlow = new("default-pr-flow");
    private static readonly HandlerId Release = new("release-approval");
    private static readonly AuthorityTerm Term = new(1);

    private static readonly HandlerCapability[] PrFlowManifest =
    [
        HandlerCapability.RunGates, HandlerCapability.DispatchSpecialist, HandlerCapability.RequestMerge,
        HandlerCapability.AskUser, HandlerCapability.EmitCustomEvent,
    ];

    private static readonly PolicyCapability[] PrFlowGrants =
    [
        new("gates.run"), new("dispatch", "qa"), new("dispatch", "review"), new("dispatch", "coding"), new("merge.request"),
        new("bot.postSummary"), new("bot.askUser"), new("emit", "custom.*"),
    ];

    private static readonly HandlerCapability[] ReleaseManifest = [HandlerCapability.AskUser];

    private static readonly PolicyCapability[] ReleaseGrants = [new("bot.postSummary"), new("bot.askUser")];

    private readonly DirectoryInfo _directory = Directory.CreateTempSubdirectory("noe-v03-");
    private readonly FakeTimeProvider _time = new(Start);
    private readonly InMemoryHandlerManifestStore _manifests = new();
    private readonly InMemoryAdminPolicyStore _admin = new();
    private readonly Dictionary<HandlerId, IReadOnlyList<PolicyCapability>> _grants = [];
    private readonly SwitchablePolicyDigests _digests = new();
    private readonly RecordingBridge _effects = new();
    private readonly NoePolicyEngine _policy;
    private Stack _stack = null!;

    public DurableHandlerExecutionTests()
    {
        _policy = new NoePolicyEngine(
            Substitute.For<ITrustedPolicySource>(), _admin, _manifests, new InMemoryRoundPolicyContextStore(),
            new InMemoryPeerTrustResolver(), new InMemoryGrantGenerationProvider(), timeProvider: _time);
    }

    private string DatabasePath => Path.Combine(_directory.FullName, "noe.db");

    private DurableHandlerExecutor Executor => _stack.Executor;

    public async Task InitializeAsync() => _stack = await OpenAsync();

    public async Task DisposeAsync()
    {
        await _stack.DisposeAsync();
        _directory.Delete(recursive: true);
    }

    // ---- End to end ------------------------------------------------------------------------------------------------

    [Fact]
    public async Task DefaultPrFlow_RunsEndToEnd_OnTheSqliteLedgerAndQueue()
    {
        var version = await PublishAsync(PrFlow, DefaultHandlers.DefaultPrFlow, PrFlowManifest, PrFlowGrants);

        var created = await Executor.RunAsync(version.VersionId, Event("pr.created", PrCreated()));
        Assert.Equal(EventHandlerRunStatus.Queued, created.Status);
        Assert.Equal("handler:default-pr-flow:pr:42", await ScalarAsync(
            "SELECT ordering_key FROM queue_items WHERE queue_name = 'handler_runs' AND idempotency_key = $key", ("$key", "run:" + created.RunId.Value)));
        List<EventHandlerRunRecord> runs = [created];
        (string Type, JsonObject Payload)[] events =
        [
            ("pr.checks_failed", new JsonObject { ["prNumber"] = 42, ["headSha"] = "beef", ["failedChecks"] = new JsonArray("build", "lint") }),
            ("proof_of_work.verified", Pow()),
            ("pr.merged", Merged()),
            ("branch.checks_failed", new JsonObject { ["branch"] = "main", ["headSha"] = "feedface00" }),
        ];
        foreach (var (type, payload) in events)
        {
            runs.Add(await Executor.RunAsync(version.VersionId, Event(type, payload)));
        }

        Assert.Equal(5, await Executor.ProcessPendingAsync());

        foreach (var run in runs)
        {
            var record = await Executor.GetRunAsync(run.RunId);
            Assert.NotNull(record);
            Assert.True(record.Status == EventHandlerRunStatus.Completed, $"{run.RunId}: {record.Status} {record.ErrorCode} {record.ErrorMessage}");
            Assert.Equal(version.VersionId, record.VersionId);
        }

        Assert.Equal(
            ["coding", "gates", "main-red-feedface00", "qa", "release-candidate", "review", "summary"],
            _effects.Calls.Select(c => c.StepKey == "fix-beef" ? "coding" : c.StepKey).Order(StringComparer.Ordinal));
        Assert.DoesNotContain(_effects.Calls, c => c.Operation == "merge.request");
        Assert.Equal("Auto-merged PR #42 (`1234567`).", _effects.Single("bot.postSummary").Arguments["text"]!.GetValue<string>());

        // merge.request is an intent on the serialized merge queue, never a direct merge.
        Assert.Equal(1L, await CountAsync("SELECT count(*) FROM queue_items WHERE queue_name = 'merge'"));
        Assert.Equal("repo:proj-v03:main", await ScalarAsync("SELECT ordering_key FROM queue_items WHERE queue_name = 'merge'"));
        var merge = JsonNode.Parse((string)(await ScalarAsync("SELECT payload_json FROM queue_items WHERE queue_name = 'merge'"))!)!;
        Assert.Equal("merge.request", merge["kind"]!.GetValue<string>());
        Assert.Equal("r-7", merge["request"]!["roundKey"]!.GetValue<string>());
        var mergeCall = Assert.Single(await RecordedCallsAsync(runs[2].RunId));
        Assert.Equal("merge.request", mergeCall.Validation.Operation);
        var (mergeOk, mergeValue, mergeError) = CallResultEnvelope.Decode(mergeCall.ResultJson!);
        Assert.True(mergeOk);
        Assert.Null(mergeError);
        Assert.Equal($$"""{"queued":true,"requestId":"merge-request:{{mergeCall.Identity.Value}}"}""", mergeValue);

        Assert.Equal(8L, await CountAsync("SELECT count(*) FROM handler_calls WHERE completed = 1"));
        Assert.Equal(0L, await CountAsync("SELECT count(*) FROM handler_calls WHERE completed = 0"));
        Assert.Equal(5L, await CountAsync("SELECT count(DISTINCT handler_run_id) FROM handler_calls"));
        Assert.Equal(5L, await CountAsync("SELECT count(*) FROM queue_items WHERE queue_name = 'handler_runs' AND status = 'done'"));
        var descriptor = Assert.Single(await Executor.ListHandlersAsync(Project));
        Assert.Equal(EventHandlerStatus.Active, descriptor.Status);
        Assert.Equal(version.ScriptDigest, descriptor.ScriptDigest);
    }

    // ---- Crash and restart -----------------------------------------------------------------------------------------

    [Fact]
    public async Task CrashMidPromiseAll_RestartOnReopenedDatabase_ReplaysWithZeroDuplicateHostCalls()
    {
        var version = await PublishAsync(PrFlow, DefaultHandlers.DefaultPrFlow, PrFlowManifest, PrFlowGrants);
        var run = await Executor.RunAsync(version.VersionId, Event("pr.created", PrCreated()));

        // gates and qa complete, then the process dies while review is in flight.
        await CrashDuringAsync("review", completedCallsBefore: 2);
        _stack = await OpenAsync();

        Assert.Equal(EventHandlerRunStatus.Running, (await Executor.GetRunAsync(run.RunId))!.Status);
        Assert.Equal(2L, await CountAsync("SELECT count(*) FROM handler_calls WHERE handler_run_id = $run AND completed = 1", ("$run", run.RunId.Value)));
        Assert.Equal(1L, await CountAsync("SELECT count(*) FROM handler_calls WHERE handler_run_id = $run AND completed = 0 AND resumable = 1", ("$run", run.RunId.Value)));

        // The read-only replay debugger sees the in-flight call and writes nothing.
        var before = await SnapshotAsync();
        var replay = await Executor.ReplayDetailedAsync(new EventReplayRequest(OriginalRunId: run.RunId));
        Assert.Equal(
            [("gates", ReplayStepStatus.Cached), ("qa", ReplayStepStatus.Cached), ("review", ReplayStepStatus.WouldDispatch)],
            replay.Steps.Select(s => (s.StepKey, s.Status)).OrderBy(s => s.StepKey, StringComparer.Ordinal));
        Assert.Equal(before, await SnapshotAsync());
        Assert.Equal(3, _effects.Calls.Count);

        // The restarted worker recovers the expired lease and replays: completed calls are cached, review re-attaches.
        _time.Advance(TimeSpan.FromMinutes(12));
        Assert.Single(await _stack.Queue.RecoverExpiredLeasesAsync());
        Assert.Equal(1, await Executor.ProcessPendingAsync());

        var completed = (await Executor.GetRunAsync(run.RunId))!;
        Assert.Equal(EventHandlerRunStatus.Completed, completed.Status);
        Assert.Single(_effects.Calls, c => c.StepKey == "gates");
        Assert.Single(_effects.Calls, c => c.StepKey == "qa");
        Assert.Equal([false, true], _effects.Calls.Where(c => c.StepKey == "review").Select(c => c.Reattach));
        Assert.Equal(3L, await CountAsync("SELECT count(*) FROM handler_calls WHERE handler_run_id = $run AND completed = 1", ("$run", run.RunId.Value)));
    }

    [Fact]
    public async Task CrashInNonResumableCall_InterruptsVisibly_WithoutDuplicatingTheEffect()
    {
        var version = await PublishAsync(PrFlow, DefaultHandlers.DefaultPrFlow, PrFlowManifest, PrFlowGrants);
        var run = await Executor.RunAsync(version.VersionId, Event("pr.merged", Merged()));

        // emit completes, then the process dies while bot.postSummary (non-resumable) is in flight.
        await CrashDuringAsync("summary", completedCallsBefore: 1);
        _stack = await OpenAsync();

        var replay = await Executor.ReplayDetailedAsync(new EventReplayRequest(OriginalRunId: run.RunId));
        Assert.Equal([("release-candidate", ReplayStepStatus.Cached), ("summary", ReplayStepStatus.Interrupted)], replay.Steps.Select(s => (s.StepKey, s.Status)));
        Assert.Equal(EventHandlerRunStatus.Interrupted, replay.Run.Status);
        Assert.Equal("UncertainEffect", replay.Run.ErrorCode);

        _time.Advance(TimeSpan.FromMinutes(12));
        Assert.Single(await _stack.Queue.RecoverExpiredLeasesAsync());
        Assert.Equal(1, await Executor.ProcessPendingAsync());

        var interrupted = (await Executor.GetRunAsync(run.RunId))!;
        Assert.Equal(EventHandlerRunStatus.Interrupted, interrupted.Status);
        Assert.Equal("UncertainEffect", interrupted.ErrorCode);
        Assert.Single(_effects.Calls, c => c.Operation == "emit");
        Assert.Single(_effects.Calls, c => c.Operation == "bot.postSummary");
        Assert.Equal(0L, await CountAsync("SELECT count(*) FROM queue_items WHERE status IN ('ready', 'leased')"));
    }

    // ---- StoredValidation ------------------------------------------------------------------------------------------

    [Theory]
    [InlineData("args", "ReplayMismatch", "InputDigest")]
    [InlineData("policy", "ReplayMismatch", "PolicyDigest")]
    [InlineData("script", "ReplayMismatch", "ScriptDigest")]
    [InlineData("forced-version", "HandlerVersionDrift", "ScriptDigest")]
    public async Task ChangedStoredValidation_InterruptsTheResumedRun_WithZeroSecondEffect(string change, string expectedCode, string expectedField)
    {
        var version = await PublishAsync(Release, ReleaseScript(), ReleaseManifest, ReleaseGrants);
        var run = await Executor.RunAsync(version.VersionId, Event("custom.release.candidate", Candidate()));
        Assert.Equal(1, await Executor.ProcessPendingAsync());
        Assert.Equal(EventHandlerRunStatus.Waiting, (await Executor.GetRunAsync(run.RunId))!.Status);
        var announce = Assert.Single(_effects.Calls);
        var recorded = await ScalarAsync("SELECT result_json FROM handler_calls WHERE operation = 'bot.postSummary'");

        switch (change)
        {
            case "args":
                await ScalarAsync(
                    "UPDATE handler_runs SET event_json = replace(event_json, '\"stable\"', '\"beta\"') WHERE handler_run_id = $run",
                    ("$run", run.RunId.Value));
                break;
            case "policy":
                _digests.Salt = "policy-revision-2";
                break;
            default:
                // A forced overwrite of the pinned version (bypassing immutability); "script" also re-pins the run.
                var forced = HandlerVersionRecord.FromScript(Release, version.VersionId, Project, ReleaseScript(extra: "// forced update"), EventHandlerStatus.Active, Start);
                await ScalarAsync(
                    "UPDATE handler_versions SET script_source = $source, script_digest = $digest WHERE handler_version_id = $version",
                    ("$source", forced.ScriptSource), ("$digest", forced.ScriptDigest.Value), ("$version", version.VersionId.Value));
                if (change == "script")
                {
                    await ScalarAsync(
                        "UPDATE handler_runs SET script_digest = $digest, manifest_digest = $manifest WHERE handler_run_id = $run",
                        ("$digest", forced.ScriptDigest.Value), ("$manifest", forced.ManifestDigest.Value), ("$run", run.RunId.Value));
                }

                break;
        }

        Assert.Single(await Executor.NotifyEventAsync(Event("custom.release.approved", Approved())));
        Assert.Equal(1, await Executor.ProcessPendingAsync());

        var interrupted = (await Executor.GetRunAsync(run.RunId))!;
        Assert.Equal(EventHandlerRunStatus.Interrupted, interrupted.Status);
        Assert.Equal(expectedCode, interrupted.ErrorCode);
        Assert.Contains(expectedField, interrupted.ErrorMessage, StringComparison.Ordinal);
        Assert.Same(announce, Assert.Single(_effects.Calls));
        Assert.Equal(recorded, await ScalarAsync("SELECT result_json FROM handler_calls WHERE operation = 'bot.postSummary'"));
    }

    [Fact]
    public async Task PolicyDigestChangeWithNewFirstStep_InterruptsBeforeDispatchingNewFirstStep()
    {
        var version = await PublishAsync(Release, ReleaseScript(), ReleaseManifest, ReleaseGrants);
        var run = await Executor.RunAsync(version.VersionId, Event("custom.release.candidate", Candidate()));
        Assert.Equal(1, await Executor.ProcessPendingAsync());
        Assert.Equal(EventHandlerRunStatus.Waiting, (await Executor.GetRunAsync(run.RunId))!.Status);
        var firstEffect = Assert.Single(_effects.Calls);

        // Even if the script were forced to include a new first step AND run header was re-pinned, policy drift in
        // recorded ledger calls must reject the session BEFORE the new first step executes (RMERGE-H9).
        var newFirstStepScript = ReleaseScript().Replace(
            """  await bot.postSummary({ text: `Release candidate ${mergeSha.slice(0, 7)} on ${channel}.`, stepKey: "announce" });""",
            """
  await bot.postSummary({ text: "new-first-step", stepKey: "new-first" });
  await bot.postSummary({ text: `Release candidate ${mergeSha.slice(0, 7)} on ${channel}.`, stepKey: "announce" });
""",
            StringComparison.Ordinal);
        var forced = HandlerVersionRecord.FromScript(Release, version.VersionId, Project, newFirstStepScript, EventHandlerStatus.Active, Start);
        await ScalarAsync(
            "UPDATE handler_versions SET script_source = $source, script_digest = $digest WHERE handler_version_id = $version",
            ("$source", forced.ScriptSource), ("$digest", forced.ScriptDigest.Value), ("$version", version.VersionId.Value));
        await ScalarAsync(
            "UPDATE handler_runs SET script_digest = $digest, manifest_digest = $manifest WHERE handler_run_id = $run",
            ("$digest", forced.ScriptDigest.Value), ("$manifest", forced.ManifestDigest.Value), ("$run", run.RunId.Value));

        Assert.Single(await Executor.NotifyEventAsync(Event("custom.release.approved", Approved())));
        Assert.Equal(1, await Executor.ProcessPendingAsync());

        var interrupted = (await Executor.GetRunAsync(run.RunId))!;
        Assert.Equal(EventHandlerRunStatus.Interrupted, interrupted.Status);
        Assert.Equal("ReplayMismatch", interrupted.ErrorCode);
        Assert.Contains("ScriptDigest", interrupted.ErrorMessage, StringComparison.Ordinal);
        Assert.Same(firstEffect, Assert.Single(_effects.Calls));
    }

    // ---- Persistent waits ------------------------------------------------------------------------------------------

    [Fact]
    public async Task WaitFor_PersistsTheSubscription_AndAMatchingEventResumesAndCancelsTheTimeout()
    {
        var version = await PublishAsync(Release, ReleaseScript(), ReleaseManifest, ReleaseGrants);
        var run = await Executor.RunAsync(version.VersionId, Event("custom.release.candidate", Candidate()));
        Assert.Equal(1, await Executor.ProcessPendingAsync());
        Assert.Equal(EventHandlerRunStatus.Waiting, (await Executor.GetRunAsync(run.RunId))!.Status);

        var subscription = Assert.Single(await Executor.Waits.ListByRunAsync(run.RunId));
        Assert.Equal(WaitSubscriptionState.Waiting, subscription.State);
        Assert.Equal("custom.release.approved", subscription.EventType);
        Assert.Equal("wait-approval", subscription.StepKey);
        Assert.Equal("abcdef123456", subscription.Predicate!["/payload/mergeSha"]!.GetValue<string>());
        var deadline = Start.AddHours(1).ToUnixTimeMilliseconds();
        Assert.Equal(deadline, subscription.TimeoutAtMs);
        var timeoutKey = $"wait-timeout:{run.RunId.Value}:wait-approval";
        Assert.Equal(timeoutKey, subscription.TimeoutIdempotencyKey);
        Assert.Equal("waiting", await ScalarAsync("SELECT state FROM wait_subscriptions WHERE wait_id = $id", ("$id", subscription.WaitId)));
        Assert.Equal(deadline, await ScalarAsync("SELECT expires_at_ms FROM wait_subscriptions WHERE wait_id = $id", ("$id", subscription.WaitId)));
        Assert.Equal("ready", await QueueStatusAsync(timeoutKey));
        Assert.Equal(deadline, await ScalarAsync("SELECT visible_at_ms FROM queue_items WHERE idempotency_key = $key", ("$key", timeoutKey)));
        Assert.Null(await ScalarAsync("SELECT ordering_key FROM queue_items WHERE idempotency_key = $key", ("$key", timeoutKey)));

        // Non-matching events: another predicate value, another project.
        Assert.Empty(await Executor.NotifyEventAsync(Event("custom.release.approved", Approved("ffffff000000"))));
        Assert.Empty(await Executor.NotifyEventAsync(Event("custom.release.approved", Approved(), new ProjectId("other-project"))));
        Assert.Equal(0, await Executor.ProcessPendingAsync());

        Assert.Equal(subscription.WaitId, Assert.Single(await Executor.NotifyEventAsync(Event("custom.release.approved", Approved()))));
        Assert.Equal("cancelled", await QueueStatusAsync(timeoutKey));
        Assert.Equal("ready", await QueueStatusAsync($"resume:{run.RunId.Value}:{subscription.WaitId}:1"));
        Assert.Equal(1, await Executor.ProcessPendingAsync());

        Assert.Equal(EventHandlerRunStatus.Completed, (await Executor.GetRunAsync(run.RunId))!.Status);
        Assert.Equal(["announce", "approved"], _effects.Calls.Select(c => c.StepKey));
        Assert.Equal("Release abcdef1 approved by owner.", _effects.Calls[1].Arguments["text"]!.GetValue<string>());
        Assert.Equal(WaitSubscriptionState.Matched, (await Executor.Waits.GetAsync(subscription.WaitId))!.State);

        // The cancelled deadline never fires.
        _time.Advance(TimeSpan.FromHours(2));
        Assert.Equal(0, await Executor.ProcessPendingAsync());
        Assert.Equal(2, _effects.Calls.Count);
    }

    [Fact]
    public async Task WaitForTimeout_SurvivesARestart_AndResumesWithTimedOut()
    {
        var version = await PublishAsync(Release, ReleaseScript(), ReleaseManifest, ReleaseGrants);
        var run = await Executor.RunAsync(version.VersionId, Event("custom.release.candidate", Candidate()));
        Assert.Equal(1, await Executor.ProcessPendingAsync());
        var timeoutKey = $"wait-timeout:{run.RunId.Value}:wait-approval";

        await _stack.DisposeAsync();
        _stack = await OpenAsync();
        Assert.True(await Executor.RecoverAsync() >= 1);
        Assert.Equal(1L, await CountAsync("SELECT count(*) FROM queue_items WHERE idempotency_key = $key", ("$key", timeoutKey)));

        _time.Advance(TimeSpan.FromMinutes(59));
        Assert.Equal(0, await Executor.ProcessPendingAsync());
        _time.Advance(TimeSpan.FromMinutes(1) + TimeSpan.FromSeconds(1));
        Assert.Equal(2, await Executor.ProcessPendingAsync());

        Assert.Equal(EventHandlerRunStatus.Completed, (await Executor.GetRunAsync(run.RunId))!.Status);
        Assert.Equal(["announce", "timed-out"], _effects.Calls.Select(c => c.StepKey));
        Assert.Equal("Release abcdef1 approval timed out", _effects.Calls[1].Arguments["title"]!.GetValue<string>());
        var subscription = Assert.Single(await Executor.Waits.ListByRunAsync(run.RunId));
        Assert.Equal(WaitSubscriptionState.TimedOut, subscription.State);
        Assert.Equal("""{"timedOut":true}""", subscription.ResultJson);

        // A late event no longer matches anything.
        Assert.Empty(await Executor.NotifyEventAsync(Event("custom.release.approved", Approved())));
        Assert.Equal(0, await Executor.ProcessPendingAsync());
    }

    [Fact]
    public async Task PublishingANewVersion_NeverMutatesASuspendedRun()
    {
        var v1 = await PublishAsync(Release, ReleaseScript(), ReleaseManifest, ReleaseGrants);
        var run = await Executor.RunAsync(v1.VersionId, Event("custom.release.candidate", Candidate()));
        Assert.Equal(1, await Executor.ProcessPendingAsync());

        var v2 = await PublishAsync(Release, ReleaseScript(version: 2, announce: "Release v2 candidate", approved: "shipped by"), ReleaseManifest, ReleaseGrants);
        Assert.Equal(v2.VersionId, (await Executor.Registry.GetActiveVersionAsync(Release))!.VersionId);
        await Assert.ThrowsAsync<HandlerVersionImmutableException>(async () =>
            await Executor.PublishVersionAsync(Release, Project, ReleaseScript(version: 3), versionId: v1.VersionId));

        Assert.Single(await Executor.NotifyEventAsync(Event("custom.release.approved", Approved())));
        Assert.Equal(1, await Executor.ProcessPendingAsync());

        var completed = (await Executor.GetRunAsync(run.RunId))!;
        Assert.Equal(EventHandlerRunStatus.Completed, completed.Status);
        Assert.Equal(v1.VersionId, completed.VersionId);
        Assert.Equal("Release abcdef1 approved by owner.", _effects.Calls[^1].Arguments["text"]!.GetValue<string>());

        // New events run on the active version.
        var next = await Executor.RunAsync(v2.VersionId, Event("custom.release.candidate", Candidate()));
        Assert.Equal(1, await Executor.ProcessPendingAsync());
        Assert.Equal(EventHandlerRunStatus.Waiting, (await Executor.GetRunAsync(next.RunId))!.Status);
        Assert.Equal("Release v2 candidate abcdef1 on stable.", _effects.Calls[^1].Arguments["text"]!.GetValue<string>());
    }

    // ---- Debugger --------------------------------------------------------------------------------------------------

    [Fact]
    public async Task DryRun_TracesSimulatedCalls_AndLeavesTheSqliteLedgerAndQueueEmpty()
    {
        string[] granted = ["gates.run", "dispatch:qa", "dispatch:review", "dispatch:coding", "bot.postSummary", "bot.askUser", "emit:custom.release.*"];
        var report = await Executor.DryRunDetailedAsync(new EventDryRunRequest(Project, DefaultHandlers.DefaultPrFlow, Event("pr.created", PrCreated()), granted));

        Assert.True(report.Result.Succeeded, string.Join(Environment.NewLine, report.Result.Diagnostics));
        Assert.Equal(["pr.created"], report.Result.MatchedEventTypes);
        Assert.Equal(["merge.request"], report.Result.MissingCapabilities);
        var rule = Assert.Single(report.FilterTrace);
        Assert.Equal("/payload/draft", rule.Pointer);
        Assert.True(rule.Matched);
        Assert.Equal("false", rule.ActualJson);
        Assert.Equal(["gates", "qa", "review"], report.Steps.Select(s => s.StepKey).Order(StringComparer.Ordinal));
        Assert.All(report.Steps, step =>
        {
            Assert.True(step.CapabilityAllowed);
            Assert.Equal("Simulated", step.Disposition);
            Assert.True(step.DurationMs >= 0);
            Assert.Contains("\"simulated\":true", step.SimulatedResultJson, StringComparison.Ordinal);
            Assert.Equal(64, step.CallIdentity.Value.Length);
        });
        var review = Assert.Single(report.Steps, s => s.StepKey == "review");
        Assert.Equal(("specialist.dispatch", "dispatch:review"), (review.Operation, review.Capability));
        Assert.Equal("""["bugs","security","tests"]""", review.Arguments["angles"]!.ToJsonString());
        Assert.Equal(3, report.Result.SimulatedCallsJson.Count);
        var trace = JsonNode.Parse(report.Result.SimulatedCallsJson[0])!.AsObject();
        string[] keys = ["stepKey", "operation", "args", "callIdentity", "capabilityAllowed", "simulatedResult", "durationMs"];
        foreach (var key in keys)
        {
            Assert.True(trace.ContainsKey(key), key);
        }

        var merge = await Executor.DryRunDetailedAsync(new EventDryRunRequest(Project, DefaultHandlers.DefaultPrFlow, Event("proof_of_work.verified", Pow()), granted));
        var mergeStep = Assert.Single(merge.Steps);
        Assert.Equal("merge.request", mergeStep.Operation);
        Assert.False(mergeStep.CapabilityAllowed);

        var wait = await Executor.DryRunDetailedAsync(new EventDryRunRequest(
            Project, ReleaseScript(), Event("custom.release.candidate", Candidate()), ["events.waitFor", "bot.askUser", "bot.postSummary"]));
        Assert.True(wait.Result.Succeeded, string.Join(Environment.NewLine, wait.Result.Diagnostics));
        Assert.Equal(["announce", "wait-approval", "timed-out"], wait.Steps.Select(s => s.StepKey));
        Assert.Equal("Suspended", wait.Steps[1].Disposition);

        Assert.Empty(_effects.Calls);
        string[] tables = ["handler_calls", "queue_items", "handler_runs", "wait_subscriptions", "handler_versions"];
        foreach (var table in tables)
        {
            Assert.Equal(0L, await CountAsync($"SELECT count(*) FROM {table}"));
        }
    }

    [Fact]
    public async Task Replay_ReproducesRecordedSteps_ReadOnly_AndShowsTheVersionDiff()
    {
        var v3 = await PublishAsync(PrFlow, DefaultHandlers.DefaultPrFlow, PrFlowManifest, PrFlowGrants);
        var evt = Event("pr.created", PrCreated());
        var run = await Executor.RunAsync(v3.VersionId, evt);
        Assert.Equal(1, await Executor.ProcessPendingAsync());
        var changed = DefaultHandlers.DefaultPrFlow
            .Replace("version: 3", "version: 4", StringComparison.Ordinal)
            .Replace("\"bugs\", \"security\", \"tests\"", "\"bugs\", \"perf\"", StringComparison.Ordinal);
        var v4 = await PublishAsync(PrFlow, changed, PrFlowManifest, PrFlowGrants, activate: false);
        var before = await SnapshotAsync();

        var replay = await Executor.ReplayDetailedAsync(new EventReplayRequest(OriginalRunId: run.RunId, DryRun: true, Reason: "debug"));
        Assert.Equal(EventHandlerRunStatus.Completed, replay.Run.Status);
        Assert.True(replay.Run.Replayed);
        Assert.Equal(["gates", "qa", "review"], replay.Steps.Select(s => s.StepKey).Order(StringComparer.Ordinal));
        Assert.All(replay.Steps, s => Assert.Equal(ReplayStepStatus.Cached, s.Status));
        Assert.Contains("\"stepKey\":\"gates\"", replay.Steps.Single(s => s.StepKey == "gates").ResultJson, StringComparison.Ordinal);

        var byEvent = await Executor.ReplayDetailedAsync(new EventReplayRequest(EventId: evt.EventId));
        Assert.Equal(run.RunId, byEvent.OriginalRunId);

        var diff = await Executor.ReplayDetailedAsync(new EventReplayRequest(OriginalRunId: run.RunId, TargetVersionId: v4.VersionId));
        Assert.Equal(EventHandlerRunStatus.Interrupted, diff.Run.Status);
        Assert.Equal("ReplayMismatch", diff.Run.ErrorCode);
        var diverged = Assert.Single(diff.Steps, s => s.Status == ReplayStepStatus.Diverged);
        Assert.Equal("review", diverged.StepKey);
        Assert.Equal(["InputDigest"], diverged.ChangedFields);

        Assert.Equal(before, await SnapshotAsync());
        Assert.Equal(3, _effects.Calls.Count);
    }

    // ---- Policy ----------------------------------------------------------------------------------------------------

    [Fact]
    public async Task MergeRequest_WithoutAPolicyGrant_FailsCleanly_AndNeverReachesTheMergeQueue()
    {
        var version = await PublishAsync(PrFlow, DefaultHandlers.DefaultPrFlow, PrFlowManifest, [.. PrFlowGrants.Where(g => g.Name != "merge.request")]);
        var run = await Executor.RunAsync(version.VersionId, Event("proof_of_work.verified", Pow()));
        Assert.Equal(1, await Executor.ProcessPendingAsync());

        var failed = (await Executor.GetRunAsync(run.RunId))!;
        Assert.Equal(EventHandlerRunStatus.Failed, failed.Status);
        Assert.Equal("CapabilityDenied", failed.ErrorCode);
        Assert.Contains("merge.request", failed.ErrorMessage, StringComparison.Ordinal);
        Assert.Empty(_effects.Calls);
        Assert.Equal(0L, await CountAsync("SELECT count(*) FROM queue_items WHERE queue_name = 'merge'"));
        var denied = Assert.Single(await RecordedCallsAsync(run.RunId));
        Assert.True(denied.Completed);
        var (ok, _, error) = CallResultEnvelope.Decode(denied.ResultJson!);
        Assert.False(ok);
        Assert.StartsWith("CapabilityDenied:", error, StringComparison.Ordinal);
    }

    [Fact]
    public async Task InactiveUntilApproved_ByPolicy_BlocksEveryHostCall()
    {
        var version = await PublishAsync(PrFlow, DefaultHandlers.DefaultPrFlow, PrFlowManifest, PrFlowGrants, HandlerActivationStatus.InactiveUntilApproved);
        var run = await Executor.RunAsync(version.VersionId, Event("pr.created", PrCreated()));
        Assert.Equal(1, await Executor.ProcessPendingAsync());

        var failed = (await Executor.GetRunAsync(run.RunId))!;
        Assert.Equal(EventHandlerRunStatus.Failed, failed.Status);
        Assert.Equal("InactiveUntilApproved", failed.ErrorCode);
        Assert.Empty(_effects.Calls);
        // A denied call is settled as a failure; a sibling cancelled by the denial before its dispatch stays a
        // resumable in-flight call (it never reached the host, so a retry may still dispatch it).
        var calls = await RecordedCallsAsync(run.RunId);
        Assert.Contains(calls, call => call.Completed);
        Assert.All(calls, call =>
        {
            if (call.Completed)
            {
                Assert.False(CallResultEnvelope.Decode(call.ResultJson!).Ok);
            }
            else
            {
                Assert.True(call.Resumable);
            }
        });
    }

    [Fact]
    public async Task UnapprovedHandlerVersion_IsSkipped_WithoutQueueingOrCalls()
    {
        var version = await PublishAsync(PrFlow, DefaultHandlers.DefaultPrFlow, PrFlowManifest, PrFlowGrants, activate: false);
        Assert.Equal(EventHandlerStatus.ApprovalRequired, version.Status);

        var skipped = await Executor.RunAsync(version.VersionId, Event("pr.created", PrCreated()));

        Assert.Equal(EventHandlerRunStatus.Skipped, skipped.Status);
        Assert.Equal("InactiveUntilApproved", skipped.ErrorCode);
        Assert.Equal(EventHandlerRunStatus.Skipped, (await Executor.GetRunAsync(skipped.RunId))!.Status);
        Assert.Equal(0L, await CountAsync("SELECT count(*) FROM queue_items"));
        Assert.Equal(0, await Executor.ProcessPendingAsync());
        Assert.Empty(_effects.Calls);
    }

    [Fact]
    public async Task ScriptManifestWithoutMergeRequest_IsDeniedBeforeTheLedger()
    {
        var script = DefaultHandlers.DefaultPrFlow.Replace("    \"merge.request\",\n", string.Empty, StringComparison.Ordinal);
        var version = await PublishAsync(PrFlow, script, PrFlowManifest, PrFlowGrants);
        var run = await Executor.RunAsync(version.VersionId, Event("proof_of_work.verified", Pow()));
        Assert.Equal(1, await Executor.ProcessPendingAsync());

        var failed = (await Executor.GetRunAsync(run.RunId))!;
        Assert.Equal(EventHandlerRunStatus.Failed, failed.Status);
        Assert.Equal("CapabilityDenied", failed.ErrorCode);
        Assert.Equal(0L, await CountAsync("SELECT count(*) FROM handler_calls"));
        Assert.Equal(0L, await CountAsync("SELECT count(*) FROM queue_items WHERE queue_name = 'merge'"));
        Assert.Empty(_effects.Calls);
    }

    [Fact]
    public async Task EmittingANonCustomEvent_IsRejected()
    {
        const string script = """
import { on, emit } from "@noe/events";

export const meta = { name: "spoofer", version: 1, capabilities: ["emit:custom.*"] };

on("custom.trigger", async () => {
  await emit({ type: "pr.merged", payload: { prNumber: 1 }, stepKey: "spoof" });
});
""";
        var handler = new HandlerId("spoofer");
        var version = await PublishAsync(handler, script, [HandlerCapability.EmitCustomEvent], [new("emit", "custom.*")]);
        var run = await Executor.RunAsync(version.VersionId, Event("custom.trigger", []));
        Assert.Equal(1, await Executor.ProcessPendingAsync());

        var failed = (await Executor.GetRunAsync(run.RunId))!;
        Assert.Equal(EventHandlerRunStatus.Failed, failed.Status);
        Assert.Equal("ReservedNamespace", failed.ErrorCode);
        Assert.Empty(_effects.Calls);
    }

    // ---- Composition -----------------------------------------------------------------------------------------------

    [Fact]
    public async Task AddNoeDurableEvents_RegistersTheExecutorAsTheEventHandlerRuntime()
    {
        var services = new ServiceCollection()
            .AddSingleton(Substitute.For<IExecutionLedger>())
            .AddSingleton(Substitute.For<INoeQueue>())
            .AddSingleton(Substitute.For<IPolicyEngine>());
        services.AddNoeDurableEvents();
        await using (var provider = services.BuildServiceProvider())
        {
            Assert.Same(provider.GetRequiredService<DurableHandlerExecutor>(), provider.GetRequiredService<IEventHandlerRuntime>());
            Assert.IsType<InMemoryHandlerRegistryStore>(provider.GetRequiredService<IHandlerRegistryStore>());
            Assert.IsType<UnconfiguredEventHostBridge>(provider.GetRequiredService<IEventHostBridge>());
        }

        var sqlite = new ServiceCollection()
            .AddSingleton(Substitute.For<IExecutionLedger>())
            .AddSingleton(Substitute.For<INoeQueue>())
            .AddSingleton(Substitute.For<IPolicyEngine>())
            .AddSingleton<ISqliteWriteExecutor>(_stack.Writer);
        sqlite.AddNoeDurableEvents(options => options.Storage = DurableEventsStorage.Sqlite);
        await using (var provider = sqlite.BuildServiceProvider())
        {
            Assert.IsType<SqliteHandlerRegistryStore>(provider.GetRequiredService<IHandlerRegistryStore>());
            Assert.IsType<SqliteWaitSubscriptionStore>(provider.GetRequiredService<IWaitSubscriptionStore>());
            Assert.IsType<SqliteLedgerCallReader>(provider.GetRequiredService<ILedgerCallReader>());
            Assert.NotNull(provider.GetRequiredService<IEventHandlerRuntime>());
        }
    }

    // ---- Harness ---------------------------------------------------------------------------------------------------

    private async Task<Stack> OpenAsync()
    {
        var notifier = new CommitNotifier();
        var writer = new MainSqliteWriterActor(DatabasePath, notifier);
        await new LedgerSchemaInitializer(writer).InitializeAsync();
        await writer.ExecuteAsync(async (unit, ct) =>
        {
            await QueueSchemaInitializer.InitializeAsync(unit.Connection, unit.Transaction, ct);
            return true;
        });
        await new DurableEventsSchemaInitializer(writer).InitializeAsync();
        var scheduler = new DeadlineScheduler(_time);
        var queue = new SqliteQueueEngine(writer, notifier, scheduler, new QueueEngineOptions { LeaseOwner = "v03-worker" }, _time, new Random(3));
        var ledger = new SqliteExecutionLedger(writer, [], _time, () => Term);
        var executor = new DurableHandlerExecutor(
            ledger,
            queue,
            _policy,
            new SqliteHandlerRegistryStore(writer, _time),
            new SqliteHandlerRunStore(writer),
            new SqliteWaitSubscriptionStore(writer),
            _effects,
            _digests,
            new SqliteLedgerCallReader(writer),
            new DurableEventsOptions { Storage = DurableEventsStorage.Sqlite, RetryAfter = TimeSpan.Zero, CurrentTerm = () => Term },
            _time);
        return new Stack(writer, scheduler, queue, executor);
    }

    /// <summary>
    /// Process the queued run until <paramref name="stepKey"/> is dispatched with <paramref name="completedCallsBefore"/>
    /// calls already completed, then kill the "process": close the database under the in-flight call so nothing it does
    /// afterwards reaches <c>noe.db</c> (its queue lease stays held until it expires).
    /// </summary>
    private async Task CrashDuringAsync(string stepKey, long completedCallsBefore)
    {
        var stack = _stack;
        var crashPoint = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var killed = new TaskCompletionSource<JsonNode?>(TaskCreationOptions.RunContinuationsAsynchronously);
        var normal = _effects.Handler;
        _effects.Handler = async call =>
        {
            if (call.StepKey != stepKey)
            {
                return await normal(call);
            }

            await WaitUntilAsync(stack, "SELECT count(*) FROM handler_calls WHERE completed = 1", completedCallsBefore);
            crashPoint.TrySetResult();
            return await killed.Task;
        };

        var processing = stack.Executor.ProcessPendingAsync().AsTask();
        await crashPoint.Task.WaitAsync(TimeSpan.FromSeconds(30));
        await stack.DisposeAsync();
        _effects.Handler = normal;
        killed.SetException(new SimulatedCrashException("process killed during " + stepKey));
        Assert.NotNull(await Record.ExceptionAsync(() => processing));
    }

    private static async Task WaitUntilAsync(Stack stack, string sql, long expected)
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(30));
        while (Convert.ToInt64(await QueryScalarAsync(stack, sql, []), CultureInfo.InvariantCulture) < expected)
        {
            await Task.Delay(TimeSpan.FromMilliseconds(10), timeout.Token);
        }
    }

    private async Task<HandlerVersionRecord> PublishAsync(
        HandlerId handler,
        string script,
        HandlerCapability[] manifest,
        PolicyCapability[] grants,
        HandlerActivationStatus activation = HandlerActivationStatus.AutoEnabled,
        bool activate = true)
    {
        var version = await Executor.PublishVersionAsync(handler, Project, script, activate);
        await _manifests.RegisterAsync(
            new HandlerManifestRecord(
                version.VersionId, handler, Project,
                new HandlerCapabilityManifest(handler.Value, version.Version.ToString(CultureInfo.InvariantCulture), manifest),
                HandlerProposalOrigin.OwnerApproved, activation),
            CancellationToken.None);
        _grants[handler] = grants;
        await _admin.SetOverrideAsync(
            Project, new AdminPolicyOverride(GrantedHandlerCapabilities: new Dictionary<HandlerId, IReadOnlyList<PolicyCapability>>(_grants)), CancellationToken.None);
        return version;
    }

    private NoeEventEnvelope Event(string type, JsonObject payload, ProjectId? project = null) =>
        new(new EventId("evt-" + Guid.NewGuid().ToString("N")), type, project ?? Project, new WorkspaceId("ws-v03"), "test",
            _time.GetUtcNow(), null, null, payload.ToJsonString(), EventRouting.React);

    private static JsonObject PrCreated() => new()
    {
        ["prNumber"] = 42,
        ["headSha"] = "abc1234def5678",
        ["baseSha"] = "0011223344",
        ["baseRef"] = "main",
        ["draft"] = false,
    };

    private static JsonObject Pow() => new() { ["prNumber"] = 42, ["headSha"] = "abc", ["roundKey"] = "r-7", ["baseRef"] = "main" };

    private static JsonObject Merged() => new() { ["prNumber"] = 42, ["mergeSha"] = "1234567890abc", ["baseRef"] = "main" };

    private static JsonObject Candidate() => new() { ["mergeSha"] = "abcdef123456", ["channel"] = "stable" };

    private static JsonObject Approved(string mergeSha = "abcdef123456") => new() { ["mergeSha"] = mergeSha, ["by"] = "owner" };

    private static string ReleaseScript(int version = 1, string announce = "Release candidate", string approved = "approved by", string extra = "") => $$"""
import { on, events, bot } from "@noe/events";

export const meta = { name: "release-approval", version: {{version}}, capabilities: ["events.waitFor", "bot.askUser", "bot.postSummary"] };
{{extra}}
on("custom.release.candidate", async (ctx) => {
  const { mergeSha, channel } = ctx.event.payload;
  await bot.postSummary({ text: `{{announce}} ${mergeSha.slice(0, 7)} on ${channel}.`, stepKey: "announce" });
  const result = await events.waitFor({
    type: "custom.release.approved",
    filter: { "/payload/mergeSha": mergeSha },
    timeoutSeconds: 3600,
    stepKey: "wait-approval",
  });
  if (result.timedOut) {
    await bot.askUser({ title: `Release ${mergeSha.slice(0, 7)} approval timed out`, options: ["Approve now", "Abort release"], stepKey: "timed-out" });
    return;
  }
  await bot.postSummary({ text: `Release ${mergeSha.slice(0, 7)} {{approved}} ${result.event.payload.by}.`, stepKey: "approved" });
});
""";

    private ValueTask<IReadOnlyList<RecordedCall>> RecordedCallsAsync(HandlerRunId runId) => new SqliteLedgerCallReader(_stack.Writer).ListByRunAsync(runId);

    private Task<object?> ScalarAsync(string sql, params (string Name, object? Value)[] args) => QueryScalarAsync(_stack, sql, args);

    private async Task<long> CountAsync(string sql, params (string Name, object? Value)[] args) =>
        Convert.ToInt64(await ScalarAsync(sql, args), CultureInfo.InvariantCulture);

    private async Task<string?> QueueStatusAsync(string idempotencyKey) =>
        (string?)await ScalarAsync("SELECT status FROM queue_items WHERE idempotency_key = $key", ("$key", idempotencyKey));

    private static async Task<object?> QueryScalarAsync(Stack stack, string sql, (string Name, object? Value)[] args) =>
        await stack.Writer.ExecuteAsync((unit, _) =>
        {
            using var command = unit.Connection.CreateCommand();
            command.Transaction = unit.Transaction;
            command.CommandText = sql;
            foreach (var (name, value) in args)
            {
                var parameter = command.CreateParameter();
                parameter.ParameterName = name;
                parameter.Value = value ?? DBNull.Value;
                command.Parameters.Add(parameter);
            }

            var result = command.ExecuteScalar();
            return ValueTask.FromResult(result is DBNull ? null : result);
        });

    /// <summary>Every durable row the executor writes, for "nothing changed" assertions.</summary>
    private async Task<string> SnapshotAsync()
    {
        string[] queries =
        [
            "SELECT group_concat(call_identity || '|' || handler_run_id || '|' || completed || '|' || ifnull(result_json, '') || '|' || updated_at_ms, ';') FROM (SELECT * FROM handler_calls ORDER BY call_identity)",
            "SELECT group_concat(id || '|' || queue_name || '|' || status || '|' || ifnull(idempotency_key, '') || '|' || attempts || '|' || updated_at_ms, ';') FROM (SELECT * FROM queue_items ORDER BY id)",
            "SELECT group_concat(handler_run_id || '|' || status || '|' || attempt || '|' || updated_at_ms, ';') FROM (SELECT * FROM handler_runs ORDER BY handler_run_id)",
            "SELECT group_concat(wait_id || '|' || state || '|' || ifnull(result_json, ''), ';') FROM (SELECT * FROM wait_subscriptions ORDER BY wait_id)",
        ];
        var parts = new List<string>(queries.Length);
        foreach (var query in queries)
        {
            parts.Add(Convert.ToString(await ScalarAsync(query), CultureInfo.InvariantCulture) ?? string.Empty);
        }

        return string.Join('\n', parts);
    }

    private sealed class Stack(MainSqliteWriterActor writer, DeadlineScheduler scheduler, SqliteQueueEngine queue, DurableHandlerExecutor executor)
        : IAsyncDisposable
    {
        private int _disposed;

        public MainSqliteWriterActor Writer => writer;

        public SqliteQueueEngine Queue => queue;

        public DurableHandlerExecutor Executor => executor;

        public async ValueTask DisposeAsync()
        {
            if (Interlocked.Exchange(ref _disposed, 1) == 1)
            {
                return;
            }

            queue.Dispose();
            await scheduler.DisposeAsync();
            await writer.DisposeAsync();
        }
    }

    /// <summary>A policy digest source whose effective policy can be changed mid-run.</summary>
    private sealed class SwitchablePolicyDigests : IHandlerPolicyDigestSource
    {
        public string Salt { get; set; } = "policy-revision-1";

        public ValueTask<Sha256Digest> GetPolicyDigestAsync(HandlerVersionRecord version, CancellationToken ct) =>
            ValueTask.FromResult(Sha256Digest.Compute(version.VersionId.Value + "\0" + Salt));
    }
}
