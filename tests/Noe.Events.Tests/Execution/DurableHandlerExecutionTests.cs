using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Threading.Channels;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Time.Testing;
using Noe.Abstractions.Events;
using Noe.Abstractions.Policy;
using Noe.Abstractions.Queues;
using Noe.Contracts.Events;
using Noe.Contracts.Policy;
using Noe.Contracts.Queues;
using Noe.Data.Writers;
using Noe.Events.Bus;
using Noe.Events.Execution;
using Noe.Events.Runtime;
using Noe.Events.Tests.Runtime;
using Noe.Ledger;
using Noe.Policy.Engine;
using Noe.Policy.Parsing;
using Noe.Policy.Service;
using Noe.Primitives;
using Noe.Primitives.Serialization;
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
    private string _databaseName = "noe.db";

    public DurableHandlerExecutionTests()
    {
        _policy = new NoePolicyEngine(
            Substitute.For<ITrustedPolicySource>(), _admin, _manifests, new InMemoryRoundPolicyContextStore(),
            new InMemoryPeerTrustResolver(), new InMemoryGrantGenerationProvider(), timeProvider: _time);
    }

    private string DatabasePath => Path.Combine(_directory.FullName, _databaseName);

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
    [InlineData("policy", "HandlerVersionDrift", "PolicyDigest")]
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
            Assert.False(Assert.IsType<SqliteLedgerCallReader>(provider.GetRequiredService<ILedgerCallReader>()).ReadsReadOnly);
            Assert.NotNull(provider.GetRequiredService<IEventHandlerRuntime>());
        }

        // With the noe.db read pool registered (AddNoeSqliteWriters does), ledger reads stay off the writer (RNEW4-L11).
        await using var readPool = new SqliteReadConnectionPool(DatabasePath);
        var pooled = new ServiceCollection()
            .AddSingleton(Substitute.For<IExecutionLedger>())
            .AddSingleton(Substitute.For<INoeQueue>())
            .AddSingleton(Substitute.For<IPolicyEngine>())
            .AddSingleton<ISqliteWriteExecutor>(_stack.Writer)
            .AddSingleton(readPool);
        pooled.AddNoeDurableEvents(options => options.Storage = DurableEventsStorage.Sqlite);
        await using (var provider = pooled.BuildServiceProvider())
        {
            Assert.True(Assert.IsType<SqliteLedgerCallReader>(provider.GetRequiredService<ILedgerCallReader>()).ReadsReadOnly);
        }
    }

    // ---- Findings FX-EVSEC ------------------------------------------------------------------------------------------

    [Fact]
    public async Task EfMigratedSchema_IsUpgradedInPlace_AndRunsTheFullWaitFlow()
    {
        // RNEW4-B1: noe.db created by the EF Core InitialCreate migration (NOT NULL columns without defaults, V03's
        // execution columns missing, ux_handlers_project_name) must be upgraded, not shadowed, by the V03 schema.
        await _stack.DisposeAsync();
        _databaseName = "noe-ef.db";
        _stack = await OpenAsync(EfInitialCreateHandlerTables);

        Assert.Equal(1L, await CountAsync("SELECT count(*) FROM pragma_table_info('handler_runs') WHERE name = 'policy_digest'"));
        Assert.Equal(1L, await CountAsync("SELECT count(*) FROM pragma_table_info('handler_versions') WHERE name = 'script_source'"));
        Assert.Equal(1L, await CountAsync("SELECT count(*) FROM pragma_table_info('wait_subscriptions') WHERE name = 'timeout_seconds'"));
        Assert.Equal(1L, await CountAsync("SELECT count(*) FROM sqlite_master WHERE type = 'index' AND name = 'ix_handler_versions_project'"));
        Assert.Equal(0L, await CountAsync("SELECT count(*) FROM pragma_table_info('handlers') WHERE dflt_value IS NOT NULL"));

        var version = await PublishAsync(Release, ReleaseScript(), ReleaseManifest, ReleaseGrants);
        var run = await Executor.RunAsync(version.VersionId, Event("custom.release.candidate", Candidate()));
        Assert.Equal(1, await Executor.ProcessPendingAsync());
        Assert.Equal(EventHandlerRunStatus.Waiting, (await Executor.GetRunAsync(run.RunId))!.Status);
        Assert.Single(await Executor.NotifyEventAsync(Event("custom.release.approved", Approved())));
        Assert.Equal(1, await Executor.ProcessPendingAsync());

        Assert.Equal(EventHandlerRunStatus.Completed, (await Executor.GetRunAsync(run.RunId))!.Status);
        Assert.Equal(["announce", "approved"], _effects.Calls.Select(c => c.StepKey));
        Assert.Equal(1L, await CountAsync(
            "SELECT count(*) FROM handlers WHERE handler_id = $id AND default_routing = 'react' AND consecutive_failures = 0 AND authority_term = 0",
            ("$id", Release.Value)));

        // Re-registering the same handler keeps its row; another handler claiming the project's name is refused cleanly.
        var v2 = await PublishAsync(Release, ReleaseScript(version: 2, announce: "Release v2 candidate"), ReleaseManifest, ReleaseGrants);
        Assert.Equal(v2.VersionId, (await Executor.Registry.GetActiveVersionAsync(Release))!.VersionId);
        var conflict = await Assert.ThrowsAsync<HandlerNameConflictException>(async () =>
            await Executor.PublishVersionAsync(new HandlerId("release-impostor"), Project, ReleaseScript()));
        Assert.Equal(Release, conflict.ExistingHandlerId);
        Assert.Equal(1L, await CountAsync("SELECT count(*) FROM handlers"));

        // Schema initialization stays idempotent on the upgraded tables.
        await _stack.DisposeAsync();
        _stack = await OpenAsync();
        Assert.Equal(EventHandlerRunStatus.Completed, (await Executor.GetRunAsync(run.RunId))!.Status);
    }

    [Fact]
    public async Task SecondWait_DeadlineIsMeasuredFromWhenItSuspends_AndAReplayKeepsIt()
    {
        // RNEW4-H5: the run's deterministic clock is its schedule time; a wait reached 59 minutes later must still get its
        // full hour. RNEW4-L10: recovery must not replay a run already waiting on a later wait.
        var handler = new HandlerId("two-waits");
        var version = await PublishAsync(handler, TwoWaitsScript, ReleaseManifest, ReleaseGrants);
        var run = await Executor.RunAsync(version.VersionId, Event("custom.release.candidate", Candidate()));
        Assert.Equal(1, await Executor.ProcessPendingAsync());
        var first = Assert.Single(await Executor.Waits.ListByRunAsync(run.RunId));
        Assert.Equal(Start.AddHours(1).ToUnixTimeMilliseconds(), first.TimeoutAtMs);

        _time.Advance(TimeSpan.FromMinutes(59));
        Assert.Single(await Executor.NotifyEventAsync(Event("custom.release.approved", Approved())));
        Assert.Equal(1, await Executor.ProcessPendingAsync());
        Assert.Equal(EventHandlerRunStatus.Waiting, (await Executor.GetRunAsync(run.RunId))!.Status);

        var deadline = Start.AddMinutes(119).ToUnixTimeMilliseconds();
        var second = Assert.Single(await Executor.Waits.ListByRunAsync(run.RunId), s => s.StepKey == "second");
        Assert.Equal(deadline, second.TimeoutAtMs);
        var timeoutKey = $"wait-timeout:{run.RunId.Value}:second";
        Assert.Equal(deadline, await ScalarAsync("SELECT visible_at_ms FROM queue_items WHERE idempotency_key = $key", ("$key", timeoutKey)));

        // Restart recovery re-arms the second deadline only; the consumed first wait does not replay the run again.
        Assert.Equal(1, await Executor.RecoverAsync());
        Assert.Equal(0, await Executor.ProcessPendingAsync());

        // The old (clock-based) deadline at T+60m fires nothing.
        _time.Advance(TimeSpan.FromMinutes(31));
        Assert.Equal(0, await Executor.ProcessPendingAsync());

        // A replay at T+90m reaches the persisted wait again and keeps its recorded deadline.
        var ordering = (string)(await ScalarAsync("SELECT ordering_key FROM handler_runs WHERE handler_run_id = $id", ("$id", run.RunId.Value)))!;
        await _stack.Queue.EnqueueAsync(HandlerRunQueue.Name, new EnqueueRequest
        {
            PayloadJson = new JsonObject { ["kind"] = "resume", ["lane"] = "resume", ["handlerRunId"] = run.RunId.Value }.ToJsonString(),
            IdempotencyKey = "forced-replay",
            OrderingKey = ordering,
            Lane = HandlerRunQueue.Physical(HandlerRunQueue.ResumeLane),
        }, CancellationToken.None);
        Assert.Equal(1, await Executor.ProcessPendingAsync());
        Assert.Equal(EventHandlerRunStatus.Waiting, (await Executor.GetRunAsync(run.RunId))!.Status);
        Assert.Equal(2, (await Executor.Waits.ListByRunAsync(run.RunId)).Count);
        Assert.Equal(deadline, (await Executor.Waits.GetAsync(second.WaitId))!.TimeoutAtMs);
        Assert.Equal(deadline, await ScalarAsync("SELECT visible_at_ms FROM queue_items WHERE idempotency_key = $key", ("$key", timeoutKey)));

        _time.Advance(TimeSpan.FromMinutes(29) - TimeSpan.FromSeconds(1));
        Assert.Equal(0, await Executor.ProcessPendingAsync());
        _time.Advance(TimeSpan.FromSeconds(2));
        Assert.Equal(2, await Executor.ProcessPendingAsync());

        Assert.Equal(EventHandlerRunStatus.Completed, (await Executor.GetRunAsync(run.RunId))!.Status);
        Assert.Equal("first approved, second timed out", Assert.Single(_effects.Calls).Arguments["text"]!.GetValue<string>());
    }

    [Fact]
    public async Task SecretBearingWaitResult_FailsTheRunTerminally_WithARedactedReason()
    {
        // RNEW4-M12: the ledger refuses the matched event's result; that is not "call not found", so the run must stop
        // instead of resuming into a wait it can never settle.
        const string secret = "tok-ultra-secret-1234";
        var version = await PublishAsync(Release, ReleaseScript(), ReleaseManifest, ReleaseGrants);
        var run = await Executor.RunAsync(version.VersionId, Event("custom.release.candidate", Candidate()));
        Assert.Equal(1, await Executor.ProcessPendingAsync());
        var timeoutKey = $"wait-timeout:{run.RunId.Value}:wait-approval";

        var approved = Approved();
        approved["token"] = secret;
        Assert.Single(await Executor.NotifyEventAsync(Event("custom.release.approved", approved)));
        Assert.Equal(0, await Executor.ProcessPendingAsync());

        var failed = (await Executor.GetRunAsync(run.RunId))!;
        Assert.Equal(EventHandlerRunStatus.Failed, failed.Status);
        Assert.Equal("WaitResultRejected", failed.ErrorCode);
        Assert.Contains("wait-approval", failed.ErrorMessage, StringComparison.Ordinal);
        Assert.DoesNotContain(secret, failed.ErrorMessage, StringComparison.Ordinal);
        Assert.Equal("cancelled", await QueueStatusAsync(timeoutKey));
        Assert.Equal(0L, await CountAsync("SELECT count(*) FROM handler_calls WHERE result_json LIKE $s", ("$s", "%" + secret + "%")));
        Assert.Equal(["announce"], _effects.Calls.Select(c => c.StepKey));

        // FX-EVSEC2: the raw secret never reaches wait_subscriptions.result_json either; the wait keeps only a placeholder.
        Assert.Equal(0L, await CountAsync("SELECT count(*) FROM wait_subscriptions WHERE ifnull(result_json, '') LIKE $s", ("$s", "%" + secret + "%")));
        Assert.Equal(WaitResultGuard.RedactedResult, await ScalarAsync("SELECT result_json FROM wait_subscriptions WHERE handler_run_id = $run", ("$run", run.RunId.Value)));
        Assert.Equal("matched", await ScalarAsync("SELECT state FROM wait_subscriptions WHERE handler_run_id = $run", ("$run", run.RunId.Value)));
        Assert.Equal(0L, await CountAsync("SELECT count(*) FROM queue_items WHERE payload_json LIKE $s", ("$s", "%" + secret + "%")));

        _time.Advance(TimeSpan.FromHours(2));
        Assert.Equal(0, await Executor.ProcessPendingAsync());
    }

    [Fact]
    public async Task ExhaustedQueueAttempts_InterruptTheRunVisibly_InsteadOfLeavingItRunning()
    {
        // RNEW4-M13: the last nack dead-letters the item; the run must not stay Queued/Running with nothing to move it.
        var version = await PublishAsync(Release, ReleaseScript(), ReleaseManifest, ReleaseGrants);
        var run = await Executor.RunAsync(version.VersionId, Event("custom.release.candidate", Candidate()));
        _digests.Fault = new IOException("policy store unavailable");

        Assert.Equal(8, await Executor.ProcessPendingAsync());

        var interrupted = (await Executor.GetRunAsync(run.RunId))!;
        Assert.Equal(EventHandlerRunStatus.Interrupted, interrupted.Status);
        Assert.Equal("RetriesExhausted", interrupted.ErrorCode);
        Assert.Contains("policy store unavailable", interrupted.ErrorMessage, StringComparison.Ordinal);
        Assert.Equal("dead", await QueueStatusAsync("run:" + run.RunId.Value));
        Assert.Empty(_effects.Calls);
    }

    [Fact]
    public async Task StaleRunningRun_WhoseItemWasDeadLettered_IsReEnqueuedByRecovery()
    {
        // RNEW4-M13: a crash left the run Running and its lease expired into the dead letters with nobody watching.
        var version = await PublishAsync(PrFlow, DefaultHandlers.DefaultPrFlow, PrFlowManifest, PrFlowGrants);
        var run = await Executor.RunAsync(version.VersionId, Event("pr.created", PrCreated()));
        await CrashDuringAsync("review", completedCallsBefore: 2);
        _stack = await OpenAsync();
        await ScalarAsync("UPDATE queue_items SET status = 'dead' WHERE idempotency_key = $key", ("$key", "run:" + run.RunId.Value));

        // Not stale yet: a live worker may still hold it.
        Assert.Equal(0, await Executor.RecoverAsync());

        _time.Advance(TimeSpan.FromMinutes(12));
        Assert.Equal(1, await Executor.RecoverAsync());
        Assert.Equal(1, await Executor.RecoverAsync());
        Assert.Equal(1L, await CountAsync("SELECT count(*) FROM queue_items WHERE idempotency_key = $key", ("$key", HandlerRunQueue.RecoverKey(run.RunId, 1))));
        Assert.Equal(1, await Executor.ProcessPendingAsync());

        Assert.Equal(EventHandlerRunStatus.Completed, (await Executor.GetRunAsync(run.RunId))!.Status);
        Assert.Single(_effects.Calls, c => c.StepKey == "gates");
        Assert.Single(_effects.Calls, c => c.StepKey == "qa");
        Assert.Equal([false, true], _effects.Calls.Where(c => c.StepKey == "review").Select(c => c.Reattach));
        Assert.Equal(0, await Executor.RecoverAsync());
    }

    [Fact]
    public async Task SuspendingWaitFor_DoesNotCancelASiblingCallInFlight()
    {
        // RNEW4-M15: Promise.all([postSummary, waitFor]); the suspend used to cancel the sibling's token, stranding a
        // non-resumable call as begun, which the resume then reported as an uncertain effect.
        var handler = new HandlerId("sibling-wait");
        var version = await PublishAsync(handler, SiblingWaitScript, ReleaseManifest, ReleaseGrants);
        var run = await Executor.RunAsync(version.VersionId, Event("custom.release.candidate", Candidate()));
        var stack = _stack;
        var siblingSawCancellation = false;
        _effects.TokenHandler = async (call, token) =>
        {
            if (call.StepKey == "sibling")
            {
                await WaitUntilAsync(stack, "SELECT count(*) FROM wait_subscriptions", 1);
                await Task.WhenAny(Task.Delay(TimeSpan.FromMilliseconds(300), CancellationToken.None), Task.Delay(Timeout.Infinite, token));
                siblingSawCancellation = token.IsCancellationRequested;
                token.ThrowIfCancellationRequested();
            }

            return new JsonObject { ["ok"] = true, ["stepKey"] = call.StepKey };
        };

        Assert.Equal(1, await Executor.ProcessPendingAsync());
        Assert.False(siblingSawCancellation);
        Assert.Equal(EventHandlerRunStatus.Waiting, (await Executor.GetRunAsync(run.RunId))!.Status);
        Assert.Equal(1L, await CountAsync("SELECT count(*) FROM handler_calls WHERE handler_run_id = $run AND operation = 'bot.postSummary' AND completed = 1", ("$run", run.RunId.Value)));

        Assert.Single(await Executor.NotifyEventAsync(Event("custom.release.approved", Approved())));
        Assert.Equal(1, await Executor.ProcessPendingAsync());

        var completed = (await Executor.GetRunAsync(run.RunId))!;
        Assert.True(completed.Status == EventHandlerRunStatus.Completed, $"{completed.Status} {completed.ErrorCode} {completed.ErrorMessage}");
        Assert.Equal(["approved", "sibling"], _effects.Calls.Select(c => c.StepKey).Order(StringComparer.Ordinal));
    }

    [Fact]
    public async Task BusWaitRegistry_AndExecutor_DoNotConsumeEachOthersDeadlines()
    {
        // RNEW4-M16: both used handler_runs/Housekeeping; each acked the other's deadline items as foreign.
        var version = await PublishAsync(Release, ReleaseScript(), ReleaseManifest, ReleaseGrants);
        var run = await Executor.RunAsync(version.VersionId, Event("custom.release.candidate", Candidate()));
        Assert.Equal(1, await Executor.ProcessPendingAsync());

        var bus = new WaitForRegistry(_stack.Queue, _time);
        var busRun = new HandlerRunId("bus-run");
        await bus.RegisterWaitAsync(busRun, Project, new WaitForSpec("bus-wait", "custom.bus.done", [], TimeSpan.FromMinutes(30), default, StepKey: "bus-wait"));
        var busTimeoutKey = WaitForRegistry.BuildTimeoutIdempotencyKey(busRun, "bus-wait");
        Assert.Equal(EventBusQueues.WaitTimeouts.Value, await ScalarAsync("SELECT queue_name FROM queue_items WHERE idempotency_key = $key", ("$key", busTimeoutKey)));

        _time.Advance(TimeSpan.FromMinutes(61));

        // The executor consumes only its own deadline (timeout, then resume); the bus deadline stays ready.
        Assert.Equal(2, await Executor.ProcessPendingAsync());
        Assert.Equal(EventHandlerRunStatus.Completed, (await Executor.GetRunAsync(run.RunId))!.Status);
        Assert.Equal(["announce", "timed-out"], _effects.Calls.Select(c => c.StepKey));
        Assert.Equal("ready", await QueueStatusAsync(busTimeoutKey));

        // The bus consumer sees exactly its own deadline.
        var lease = Assert.Single(await _stack.Queue.DequeueAsync(EventBusQueues.WaitTimeouts, QueueLane.Housekeeping, 10, TimeSpan.FromSeconds(30), CancellationToken.None));
        var resolution = await bus.HandleTimeoutLeaseAsync(lease);
        Assert.NotNull(resolution);
        Assert.True(resolution.TimedOut);
        Assert.True(resolution.ResumeEnqueued);
        Assert.Equal("done", await QueueStatusAsync(busTimeoutKey));
        Assert.Equal(WaitSubscriptionStatus.TimedOut, bus.GetRegistration(busRun, "bus-wait")!.Status);

        // FX-EVSEC2: the bus's resume item has its own queue too, so the executor never leases it (nor has to release it)
        // and nobody has to consume it by hand to keep handler_runs clean.
        var busResumeKey = WaitForRegistry.BuildResumeIdempotencyKey(busRun, "bus-wait");
        Assert.Equal(EventBusQueues.WaitResumes.Value, await ScalarAsync("SELECT queue_name FROM queue_items WHERE idempotency_key = $key", ("$key", busResumeKey)));
        Assert.Equal(0L, await CountAsync("SELECT count(*) FROM queue_items WHERE queue_name = 'handler_runs' AND status IN ('ready', 'leased')"));
        Assert.Equal(0, await Executor.ProcessPendingAsync());
        Assert.Equal("ready", await QueueStatusAsync(busResumeKey));
        Assert.Equal(0L, await CountAsync("SELECT attempts FROM queue_items WHERE idempotency_key = $key", ("$key", busResumeKey)));
    }

    [Fact]
    public async Task LedgerCallReader_ReadsThroughTheReadOnlyPool_WithTheWriterResults()
    {
        // RNEW4-L11.
        var version = await PublishAsync(Release, ReleaseScript(), ReleaseManifest, ReleaseGrants);
        var run = await Executor.RunAsync(version.VersionId, Event("custom.release.candidate", Candidate()));
        Assert.Equal(1, await Executor.ProcessPendingAsync());

        var pooled = new SqliteLedgerCallReader(_stack.Writer, _stack.ReadPool);
        var writerOnly = new SqliteLedgerCallReader(_stack.Writer);
        Assert.True(pooled.ReadsReadOnly);
        Assert.False(writerOnly.ReadsReadOnly);

        var viaPool = await pooled.ListByRunAsync(run.RunId);
        Assert.Equal(2, viaPool.Count);
        Assert.Equal(await writerOnly.ListByRunAsync(run.RunId), viaPool);
        Assert.Equal(1, viaPool.Count(c => c.Completed));
    }

    // ---- Findings FX-EVSEC2 -----------------------------------------------------------------------------------------

    [Fact]
    public async Task ModeBStyleLedgerWrapper_StillRecordsTheRunId_SoListByRunFindsTheCalls()
    {
        // RNEW4-M14: Mode B replaces IExecutionLedger with a wrapper around SqliteExecutionLedger. The call store asked for
        // the concrete type, so under Mode B handler_calls.handler_run_id stayed empty and replay reads found nothing.
        await _stack.DisposeAsync();
        _stack = await OpenAsync(wrapLedger: inner => new RunScopedForwardingLedger(inner));
        var version = await PublishAsync(Release, ReleaseScript(), ReleaseManifest, ReleaseGrants);
        var run = await Executor.RunAsync(version.VersionId, Event("custom.release.candidate", Candidate()));
        Assert.Equal(1, await Executor.ProcessPendingAsync());

        var calls = await RecordedCallsAsync(run.RunId);
        Assert.Equal(["bot.postSummary", "events.waitFor"], calls.Select(c => c.Validation.Operation).Order(StringComparer.Ordinal));
        Assert.All(calls, c => Assert.Equal(run.RunId.Value, c.HandlerRunId));
        Assert.Equal(0L, await CountAsync("SELECT count(*) FROM handler_calls WHERE handler_run_id = ''"));

        // The resumed attempt replays through the same store and completes.
        Assert.Single(await Executor.NotifyEventAsync(Event("custom.release.approved", Approved())));
        Assert.Equal(1, await Executor.ProcessPendingAsync());
        Assert.Equal(EventHandlerRunStatus.Completed, (await Executor.GetRunAsync(run.RunId))!.Status);
        Assert.Equal(3, (await RecordedCallsAsync(run.RunId)).Count);

        // Control: a wrapper without the capability can only use the identity overload, which records no run id.
        await _stack.DisposeAsync();
        _databaseName = "noe-plain-wrapper.db";
        _stack = await OpenAsync(wrapLedger: inner => new ForwardingLedger(inner));
        var plainVersion = await PublishAsync(Release, ReleaseScript(), ReleaseManifest, ReleaseGrants);
        var plainRun = await Executor.RunAsync(plainVersion.VersionId, Event("custom.release.candidate", Candidate()));
        Assert.Equal(1, await Executor.ProcessPendingAsync());
        Assert.Empty(await RecordedCallsAsync(plainRun.RunId));
        Assert.Equal(2L, await CountAsync("SELECT count(*) FROM handler_calls WHERE handler_run_id = ''"));
    }

    [Fact]
    public async Task ForeignHandlerRunsItems_AreReleasedNotAcked_AndUnreadableItemsAreDeadLettered()
    {
        // A V01 router dispatch shares handler_runs/Default; the executor used to ack (drop) anything it did not know.
        var version = await PublishAsync(Release, ReleaseScript(), ReleaseManifest, ReleaseGrants);
        var run = await Executor.RunAsync(version.VersionId, Event("custom.release.candidate", Candidate()));
        async Task EnqueueAsync(string key, string payload, QueueLane lane) =>
            await _stack.Queue.EnqueueAsync(HandlerRunQueue.Name, new EnqueueRequest { PayloadJson = payload, IdempotencyKey = key, Lane = lane }, CancellationToken.None);
        await EnqueueAsync("v01-dispatch", """{"lane":"run","subscriptionId":"sub-1","handlerId":"other","events":[]}""", QueueLane.Default);
        await EnqueueAsync("not-an-object", "[1,2,3]", QueueLane.Control);
        await EnqueueAsync("run-without-id", """{"kind":"run","lane":"run"}""", QueueLane.Default);
        await EnqueueAsync("timeout-without-id", """{"kind":"wait_timeout","lane":"wait_timeout"}""", QueueLane.Housekeeping);

        // The executor's own run executes (the foreign item does not block it); the three unreadable items are its to
        // dead-letter; the foreign one is released, not counted.
        Assert.Equal(4, await Executor.ProcessPendingAsync());
        Assert.Equal(EventHandlerRunStatus.Waiting, (await Executor.GetRunAsync(run.RunId))!.Status);
        Assert.Equal("done", await QueueStatusAsync("run:" + run.RunId.Value));

        Assert.Equal("ready", await QueueStatusAsync("v01-dispatch"));
        Assert.Equal(1L, await CountAsync("SELECT attempts FROM queue_items WHERE idempotency_key = 'v01-dispatch'"));
        Assert.Equal(Start.AddSeconds(5).ToUnixTimeMilliseconds(), await ScalarAsync("SELECT visible_at_ms FROM queue_items WHERE idempotency_key = 'v01-dispatch'"));
        Assert.StartsWith("ForeignItem:", (string)(await ScalarAsync("SELECT last_error FROM queue_items WHERE idempotency_key = 'v01-dispatch'"))!, StringComparison.Ordinal);
        Assert.Equal("dead", await QueueStatusAsync("not-an-object"));
        Assert.Equal("dead", await QueueStatusAsync("run-without-id"));
        Assert.Equal("dead", await QueueStatusAsync("timeout-without-id"));
        Assert.StartsWith("MalformedItem:", (string)(await ScalarAsync("SELECT last_error FROM queue_items WHERE idempotency_key = 'run-without-id'"))!, StringComparison.Ordinal);

        // Its owner can still take it; the executor releases it again rather than ever acknowledging it.
        _time.Advance(TimeSpan.FromSeconds(6));
        var foreign = Assert.Single(await _stack.Queue.DequeueAsync(HandlerRunQueue.Name, QueueLane.Default, 10, TimeSpan.FromMinutes(1), CancellationToken.None));
        Assert.Equal("v01-dispatch", foreign.IdempotencyKey);
        Assert.Equal(HandlerLeaseOutcome.Released, await Executor.ProcessLeaseAsync(foreign));
        Assert.Equal("ready", await QueueStatusAsync("v01-dispatch"));
        Assert.Equal(0, await Executor.ProcessPendingAsync());
    }

    [Fact]
    public async Task InMemoryRegistry_RefusesASecondHandlerUnderAnActiveName_LikeTheSqliteStore()
    {
        // ux_handlers_project_name holds in SQLite (FX-EVSEC); the default in-memory registry must enforce it too.
        var other = new ProjectId("proj-other");
        var impostorId = new HandlerId("impostor");
        HandlerVersionRecord Record(HandlerId handler, ProjectId project, int version = 1) =>
            HandlerVersionRecord.FromScript(handler, HandlerVersionId.New(), project, ReleaseScript(version), EventHandlerStatus.Active, _time.GetUtcNow());

        foreach (var store in new IHandlerRegistryStore[] { new InMemoryHandlerRegistryStore(_time), new SqliteHandlerRegistryStore(_stack.Writer, _time) })
        {
            var first = Record(Release, Project);
            await store.RegisterVersionAsync(first);
            await store.ActivateAsync(first.VersionId);
            await store.RegisterVersionAsync(Record(Release, Project, version: 2));

            var impostor = Record(impostorId, Project);
            var conflict = await Assert.ThrowsAsync<HandlerNameConflictException>(() => store.RegisterVersionAsync(impostor).AsTask());
            Assert.Equal(Release, conflict.ExistingHandlerId);
            Assert.Equal(impostorId, conflict.HandlerId);
            Assert.Equal("release-approval", conflict.Name);
            Assert.Null(await store.GetVersionAsync(impostor.VersionId));
            Assert.Equal(2, (await store.ListVersionsAsync(Project)).Count);

            // The same name in another project belongs to nobody yet.
            await store.RegisterVersionAsync(Record(impostorId, other));
            Assert.Single(await store.ListVersionsAsync(other));
        }
    }

    [Fact]
    public async Task SecretBearingTextPattern_IsNeverWrittenToTheWaitSubscription()
    {
        // A recognizable raw credential without a tell-tale field name is refused the same way as a "token" field.
        const string secret = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
        var version = await PublishAsync(Release, ReleaseScript(), ReleaseManifest, ReleaseGrants);
        var run = await Executor.RunAsync(version.VersionId, Event("custom.release.candidate", Candidate()));
        Assert.Equal(1, await Executor.ProcessPendingAsync());

        var approved = Approved();
        approved["note"] = secret;
        Assert.Single(await Executor.NotifyEventAsync(Event("custom.release.approved", approved)));

        var failed = (await Executor.GetRunAsync(run.RunId))!;
        Assert.Equal(EventHandlerRunStatus.Failed, failed.Status);
        Assert.Equal("WaitResultRejected", failed.ErrorCode);
        Assert.DoesNotContain(secret, failed.ErrorMessage, StringComparison.Ordinal);
        Assert.Equal(WaitResultGuard.RedactedResult, await ScalarAsync("SELECT result_json FROM wait_subscriptions WHERE handler_run_id = $run", ("$run", run.RunId.Value)));
        Assert.Equal(0L, await CountAsync("SELECT count(*) FROM wait_subscriptions WHERE ifnull(result_json, '') LIKE $s", ("$s", "%" + secret + "%")));
    }

    [Fact]
    public async Task RedactedWaitLeftByACrash_IsRejectedByRecovery_NeverResumedWithThePlaceholder()
    {
        // A crash between storing the placeholder and failing the run leaves a resolved wait of a Waiting run: recovery
        // must reject it, never record the placeholder as the wait's result and resume the script with it.
        var version = await PublishAsync(Release, ReleaseScript(), ReleaseManifest, ReleaseGrants);
        var run = await Executor.RunAsync(version.VersionId, Event("custom.release.candidate", Candidate()));
        Assert.Equal(1, await Executor.ProcessPendingAsync());
        await ScalarAsync(
            "UPDATE wait_subscriptions SET state = 'matched', result_json = $result, resolved_at_ms = $now WHERE handler_run_id = $run",
            ("$result", WaitResultGuard.RedactedResult), ("$now", _time.GetUtcNow().ToUnixTimeMilliseconds()), ("$run", run.RunId.Value));

        await Executor.RecoverAsync();
        Assert.Equal(0, await Executor.ProcessPendingAsync());

        var failed = (await Executor.GetRunAsync(run.RunId))!;
        Assert.Equal(EventHandlerRunStatus.Failed, failed.Status);
        Assert.Equal("WaitResultRejected", failed.ErrorCode);
        Assert.Equal(1L, await CountAsync("SELECT count(*) FROM handler_calls WHERE handler_run_id = $run AND completed = 1", ("$run", run.RunId.Value)));
        Assert.Equal(0L, await CountAsync("SELECT count(*) FROM handler_calls WHERE ifnull(result_json, '') LIKE '%redacted%'"));
        Assert.Equal(["announce"], _effects.Calls.Select(c => c.StepKey));
    }

    [Fact]
    public async Task BusWaitRegistry_StoresOnlyARedactedResult_ForASecretBearingMatch()
    {
        const string secret = "tok-bus-secret-5678";
        var store = new SqliteWaitSubscriptionStore(_stack.Writer);
        var bus = new WaitForRegistry(_stack.Queue, _time, store);
        var busRun = new HandlerRunId("bus-secret-run");
        await bus.RegisterWaitAsync(busRun, Project, new WaitForSpec("bus-wait", "custom.bus.done", [], TimeSpan.FromMinutes(30), default, StepKey: "bus-wait"));

        var resolution = Assert.Single(await bus.TryResolveMatchingWaitsAsync(Event("custom.bus.done", new JsonObject { ["token"] = secret })));
        Assert.True(resolution.ResultRejected);
        Assert.False(resolution.TimedOut);
        Assert.Equal(WaitSubscriptionStatus.Matched, resolution.Registration.Status);

        Assert.Equal(WaitResultGuard.RedactedResult, (await store.GetByKeyAsync(WaitForRegistry.BuildWaitLookupKey(busRun, "bus-wait")))!.ResultJson);
        Assert.Equal(0L, await CountAsync("SELECT count(*) FROM wait_subscriptions WHERE ifnull(result_json, '') LIKE $s", ("$s", "%" + secret + "%")));
        var resume = JsonNode.Parse((string)(await ScalarAsync("SELECT payload_json FROM queue_items WHERE queue_name = 'wait_resumes'"))!)!;
        Assert.True(resume["resultRejected"]!.GetValue<bool>());
        Assert.Null(resume["matchedEvent"]);
        Assert.Equal(0L, await CountAsync("SELECT count(*) FROM queue_items WHERE payload_json LIKE $s", ("$s", "%" + secret + "%")));

        // A clean event still stores the event itself.
        var cleanRun = new HandlerRunId("bus-clean-run");
        await bus.RegisterWaitAsync(cleanRun, Project, new WaitForSpec("bus-wait", "custom.bus.done", [], TimeSpan.FromMinutes(30), default, StepKey: "bus-wait"));
        var clean = Assert.Single(await bus.TryResolveMatchingWaitsAsync(Event("custom.bus.done", new JsonObject { ["by"] = "owner" })));
        Assert.False(clean.ResultRejected);
        Assert.Contains("owner", (await store.GetByKeyAsync(WaitForRegistry.BuildWaitLookupKey(cleanRun, "bus-wait")))!.ResultJson, StringComparison.Ordinal);
    }

    [Fact]
    public async Task HostedWorker_IsLazyUntilStarted_ThenRecoversDrainsAndStopsCleanly()
    {
        // RNEW4-L12: hosted services are constructed before NoeDbInitializer may run; neither the schema initializer nor
        // the worker may resolve the writer (opening noe.db and taking its lock) until it starts.
        var version = await PublishAsync(Release, ReleaseScript(), ReleaseManifest, ReleaseGrants);
        var run = await Executor.RunAsync(version.VersionId, Event("custom.release.candidate", Candidate()));
        // Lose the run's queue item: only the worker's startup recovery can bring the queued run back.
        await ScalarAsync("DELETE FROM queue_items WHERE idempotency_key = $key", ("$key", "run:" + run.RunId.Value));

        var writerResolutions = 0;
        var services = new ServiceCollection()
            .AddSingleton<TimeProvider>(_time)
            .AddSingleton<ISqliteWriteExecutor>(_ =>
            {
                Interlocked.Increment(ref writerResolutions);
                return new SharedWriter(_stack.Writer);
            })
            .AddSingleton<INoeQueue>(_stack.Queue)
            .AddSingleton<IExecutionLedger>(_stack.Ledger)
            .AddSingleton<IPolicyEngine>(_policy)
            .AddSingleton<IEventHostBridge>(_effects)
            .AddSingleton<IHandlerPolicyDigestSource>(_digests);
        services.AddNoeDurableEvents(options =>
        {
            options.Storage = DurableEventsStorage.Sqlite;
            options.CurrentTerm = () => Term;
        });
        await using var provider = services.BuildServiceProvider();

        var hosted = provider.GetServices<IHostedService>().ToList();
        var schema = Assert.Single(hosted.OfType<DurableEventsSchemaInitializer>());
        var worker = Assert.Single(hosted.OfType<DurableHandlerWorkerHostedService>());
        Assert.Equal(0, Volatile.Read(ref writerResolutions));

        await schema.StartAsync(CancellationToken.None);
        Assert.Equal(1, Volatile.Read(ref writerResolutions));

        await worker.StartAsync(CancellationToken.None);
        await WaitUntilAsync(_stack, $"SELECT count(*) FROM handler_runs WHERE handler_run_id = '{run.RunId.Value}' AND status = 'waiting'", 1);
        Assert.Equal(["announce"], _effects.Calls.Select(c => c.StepKey));
        Assert.Equal("done", await QueueStatusAsync("run:" + run.RunId.Value));

        await worker.StopAsync(CancellationToken.None);
        Assert.NotNull(worker.ExecuteTask);
        Assert.True(worker.ExecuteTask.IsCompletedSuccessfully, worker.ExecuteTask.Exception?.ToString());
    }

    [Fact]
    public async Task HostedWorker_ExitsCleanly_WithoutAQueue_OrWhenTurnedOff()
    {
        var bare = new ServiceCollection().AddSingleton(Substitute.For<IPolicyEngine>());
        bare.AddNoeDurableEvents();
        await using (var provider = bare.BuildServiceProvider())
        {
            var worker = Assert.Single(provider.GetServices<IHostedService>().OfType<DurableHandlerWorkerHostedService>());
            await worker.StartAsync(CancellationToken.None);
            await worker.ExecuteTask!.WaitAsync(TimeSpan.FromSeconds(30));
            Assert.True(worker.ExecuteTask.IsCompletedSuccessfully);
        }

        var off = new ServiceCollection()
            .AddSingleton(Substitute.For<IExecutionLedger>())
            .AddSingleton(Substitute.For<INoeQueue>())
            .AddSingleton(Substitute.For<IPolicyEngine>());
        off.AddNoeDurableEvents(options => options.RunHostedWorker = false);
        await using (var provider = off.BuildServiceProvider())
        {
            var worker = Assert.Single(provider.GetServices<IHostedService>().OfType<DurableHandlerWorkerHostedService>());
            await worker.StartAsync(CancellationToken.None);
            await worker.ExecuteTask!.WaitAsync(TimeSpan.FromSeconds(30));
            Assert.True(worker.ExecuteTask.IsCompletedSuccessfully);
            await provider.GetRequiredService<INoeQueue>().DidNotReceiveWithAnyArgs().DequeueAsync(default, default, default, default, default);
        }
    }

    // ---- FX-EVSEC3 -------------------------------------------------------------------------------------------------

    private const string PromiseLoop = "const obj = {}; const p2 = Promise.resolve(obj); obj.then = Promise.prototype.then.bind(p2); Promise.resolve(obj);";

    [Fact]
    public async Task PublishingAStatementFreePromiseLoop_IsRefusedPromptly_AndRegistersNothing()
    {
        // B1: PublishVersionAsync registers the script synchronously (FromScript); the loop used to hang it forever.
        var ex = await Assert.ThrowsAsync<ResourceLimitExceededException>(() =>
            Task.Run(() => Executor.PublishVersionAsync(Release, Project, ReleaseScript(extra: PromiseLoop), activate: true).AsTask()).WaitAsync(TimeSpan.FromSeconds(30)));

        Assert.Equal("MaxSlicesPerRun", ex.Limit);
        Assert.Equal(0L, await CountAsync("SELECT count(*) FROM handler_versions"));
        Assert.Empty(_effects.Calls);
    }

    [Fact]
    public async Task PublishingAStatementFreePromiseLoop_StopsWhenTheCallerCancels()
    {
        // B1: with every other bound out of reach, the caller's token still stops the registration pass.
        await _stack.DisposeAsync();
        _stack = await OpenAsync(configure: options =>
        {
            options.Limits = options.Limits with
            {
                MaxSlicesPerRun = int.MaxValue,
                MaxCpuTime = TimeSpan.FromHours(1),
                MaxAllocatedBytes = long.MaxValue,
                MaxRegistrationTime = TimeSpan.FromHours(1),
            };
        });
        using var cts = new CancellationTokenSource(TimeSpan.FromMilliseconds(300));

        await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
            Task.Run(() => Executor.PublishVersionAsync(Release, Project, ReleaseScript(extra: PromiseLoop), activate: true, ct: cts.Token).AsTask())
                .WaitAsync(TimeSpan.FromSeconds(30)));

        Assert.Equal(0L, await CountAsync("SELECT count(*) FROM handler_versions"));
    }

    [Fact]
    public async Task PublishingAStatementFreePromiseLoop_HonorsTheConfiguredRegistrationTime()
    {
        // FX-EVSEC4 L1: registration ran under EventRuntimeLimits.Default whatever DurableEventsOptions.Limits said, so the
        // default slice cap stopped this loop instead of the configured 300 ms registration bound.
        await _stack.DisposeAsync();
        _stack = await OpenAsync(configure: options =>
        {
            options.Limits = options.Limits with
            {
                MaxSlicesPerRun = int.MaxValue,
                MaxCpuTime = TimeSpan.FromHours(1),
                MaxAllocatedBytes = long.MaxValue,
                MaxRegistrationTime = TimeSpan.FromMilliseconds(300),
            };
        });

        var ex = await Assert.ThrowsAsync<ResourceLimitExceededException>(() =>
            Task.Run(() => Executor.PublishVersionAsync(Release, Project, ReleaseScript(extra: PromiseLoop), activate: true).AsTask()).WaitAsync(TimeSpan.FromSeconds(30)));

        Assert.Equal("MaxRegistrationTime", ex.Limit);
        Assert.Equal(0L, await CountAsync("SELECT count(*) FROM handler_versions"));
    }

    [Fact]
    public async Task PublishingWithATightConfiguredSliceCap_IsRefusedByThatCap()
    {
        // FX-EVSEC4 L1: a registration pass that queues more promise jobs than the configured MaxSlicesPerRun is refused.
        await _stack.DisposeAsync();
        _stack = await OpenAsync(configure: options => options.Limits = options.Limits with { MaxSlicesPerRun = 5 });
        const string awaits = "for (let i = 0; i < 20; i++) { Promise.resolve(i).then((v) => v); }";

        var ex = await Assert.ThrowsAsync<ResourceLimitExceededException>(() =>
            Task.Run(() => Executor.PublishVersionAsync(Release, Project, ReleaseScript(extra: awaits), activate: true).AsTask()).WaitAsync(TimeSpan.FromSeconds(30)));

        Assert.Equal("MaxSlicesPerRun", ex.Limit);
        Assert.Equal(0L, await CountAsync("SELECT count(*) FROM handler_versions"));

        // Under the default cap the same script registers.
        await _stack.DisposeAsync();
        _stack = await OpenAsync();
        await Executor.PublishVersionAsync(Release, Project, ReleaseScript(extra: awaits), activate: true);
        Assert.Equal(1L, await CountAsync("SELECT count(*) FROM handler_versions"));
    }

    [Fact]
    public async Task HostStoppingDuringTheItemsLastAttempt_InterruptsTheRunVisibly()
    {
        // M2: the cancel path nacked the last attempt (which dead-letters it) and left the run Running with nothing to move it.
        var version = await PublishAsync(Release, ReleaseScript(), ReleaseManifest, ReleaseGrants);
        var run = await Executor.RunAsync(version.VersionId, Event("custom.release.candidate", Candidate()));
        var runKey = "run:" + run.RunId.Value;
        await ScalarAsync("UPDATE queue_items SET max_attempts = 1 WHERE idempotency_key = $key", ("$key", runKey));
        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        _effects.TokenHandler = async (call, token) =>
        {
            entered.TrySetResult();
            await Task.Delay(Timeout.Infinite, token);
            return null;
        };

        using var stopping = new CancellationTokenSource();
        var processing = Executor.ProcessPendingAsync(ct: stopping.Token).AsTask();
        await entered.Task.WaitAsync(TimeSpan.FromSeconds(30));
        await stopping.CancelAsync();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => processing);

        var interrupted = (await Executor.GetRunAsync(run.RunId))!;
        Assert.Equal(EventHandlerRunStatus.Interrupted, interrupted.Status);
        Assert.Equal("RetriesExhausted", interrupted.ErrorCode);
        Assert.Contains("host stopped", interrupted.ErrorMessage, StringComparison.Ordinal);
        Assert.Equal("dead", await QueueStatusAsync(runKey));

        // Terminal: recovery leaves it alone, nothing runs it again.
        _effects.TokenHandler = null;
        _time.Advance(TimeSpan.FromMinutes(12));
        Assert.Equal(0, await Executor.RecoverAsync());
        Assert.Equal(EventHandlerRunStatus.Interrupted, (await Executor.GetRunAsync(run.RunId))!.Status);
        Assert.Single(_effects.Calls);
    }

    [Fact]
    public async Task HostStoppingBeforeTheLastAttempt_LeavesTheRunToItsRetry()
    {
        // M2 control: an earlier attempt is released for its retry, as before.
        var version = await PublishAsync(Release, ReleaseScript(), ReleaseManifest, ReleaseGrants);
        var run = await Executor.RunAsync(version.VersionId, Event("custom.release.candidate", Candidate()));
        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        _effects.TokenHandler = async (call, token) =>
        {
            entered.TrySetResult();
            await Task.Delay(Timeout.Infinite, token);
            return null;
        };

        using var stopping = new CancellationTokenSource();
        var processing = Executor.ProcessPendingAsync(ct: stopping.Token).AsTask();
        await entered.Task.WaitAsync(TimeSpan.FromSeconds(30));
        await stopping.CancelAsync();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => processing);

        Assert.Equal(EventHandlerRunStatus.Running, (await Executor.GetRunAsync(run.RunId))!.Status);
        Assert.Null((await Executor.GetRunAsync(run.RunId))!.ErrorCode);
        Assert.Equal("ready", await QueueStatusAsync("run:" + run.RunId.Value));
        Assert.Equal(1L, await CountAsync("SELECT attempts FROM queue_items WHERE idempotency_key = $key", ("$key", "run:" + run.RunId.Value)));
    }

    [Fact]
    public async Task RecoveryStopsARunThatKeepsCrashingItsHost_AtMaxTotalAttempts()
    {
        // M3: each recovery enqueued a fresh item with a fresh queue budget, so a run that crashes its host every time was
        // recovered forever.
        static void TwoAttempts(DurableEventsOptions options) => options.MaxTotalAttempts = 2;
        await _stack.DisposeAsync();
        _stack = await OpenAsync(configure: TwoAttempts);
        var version = await PublishAsync(PrFlow, DefaultHandlers.DefaultPrFlow, PrFlowManifest, PrFlowGrants);
        var run = await Executor.RunAsync(version.VersionId, Event("pr.created", PrCreated()));

        // Execution 1 crashes and its item expires into the dead letters; recovery re-enqueues it (1 of 2 used).
        await CrashDuringAsync("review", completedCallsBefore: 2);
        _stack = await OpenAsync(configure: TwoAttempts);
        await ScalarAsync("UPDATE queue_items SET status = 'dead' WHERE queue_name = 'handler_runs' AND status = 'leased'");
        _time.Advance(TimeSpan.FromMinutes(12));
        Assert.Equal(1, await Executor.RecoverAsync());
        Assert.Equal(1L, await CountAsync("SELECT count(*) FROM queue_items WHERE idempotency_key = $key", ("$key", HandlerRunQueue.RecoverKey(run.RunId, 1))));

        // Execution 2 crashes too; recovery now stops the run instead of enqueueing a third execution.
        await CrashDuringAsync("review", completedCallsBefore: 2);
        _stack = await OpenAsync(configure: TwoAttempts);
        await ScalarAsync("UPDATE queue_items SET status = 'dead' WHERE queue_name = 'handler_runs' AND status = 'leased'");
        _time.Advance(TimeSpan.FromMinutes(12));
        Assert.Equal(1, await Executor.RecoverAsync());

        var stopped = (await Executor.GetRunAsync(run.RunId))!;
        Assert.Equal(EventHandlerRunStatus.Interrupted, stopped.Status);
        Assert.Equal("RetriesExhausted", stopped.ErrorCode);
        Assert.Contains("limit 2", stopped.ErrorMessage, StringComparison.Ordinal);
        Assert.Equal(0L, await CountAsync("SELECT count(*) FROM queue_items WHERE idempotency_key = $key", ("$key", HandlerRunQueue.RecoverKey(run.RunId, 2))));
        Assert.Equal(0, await Executor.RecoverAsync());

        // Nothing executes it again.
        Assert.Equal(0, await Executor.ProcessPendingAsync());
        Assert.Equal(EventHandlerRunStatus.Interrupted, (await Executor.GetRunAsync(run.RunId))!.Status);
        Assert.Equal(2, _effects.Calls.Count(c => c.StepKey == "review"));
    }

    [Fact]
    public async Task ResumesOfResolvedWaits_DoNotCountAgainstMaxTotalAttempts()
    {
        // M3 control: a run resumes once per wait; only executions outside those resumes are capped.
        await _stack.DisposeAsync();
        _stack = await OpenAsync(configure: options => options.MaxTotalAttempts = 2);
        var version = await PublishAsync(Release, ReleaseScript(), ReleaseManifest, ReleaseGrants);
        var run = await Executor.RunAsync(version.VersionId, Event("custom.release.candidate", Candidate()));
        Assert.Equal(1, await Executor.ProcessPendingAsync());
        Assert.Single(await Executor.NotifyEventAsync(Event("custom.release.approved", Approved())));

        // The resume (execution 2) is left Running by a lost worker: it counts one execution (the first), within the cap
        // of 2, although the run has executed twice.
        await ScalarAsync("UPDATE handler_runs SET status = 'running', attempt = 2 WHERE handler_run_id = $run", ("$run", run.RunId.Value));
        await ScalarAsync("DELETE FROM queue_items WHERE queue_name = 'handler_runs'");
        _time.Advance(TimeSpan.FromMinutes(12));

        Assert.Equal(1, await Executor.RecoverAsync());
        Assert.Equal(1L, await CountAsync("SELECT count(*) FROM queue_items WHERE idempotency_key = $key", ("$key", HandlerRunQueue.RecoverKey(run.RunId, 2))));
        Assert.Equal(1, await Executor.ProcessPendingAsync());
        Assert.Equal(EventHandlerRunStatus.Completed, (await Executor.GetRunAsync(run.RunId))!.Status);
    }

    [Theory]
    [InlineData("channel-closed")]
    [InlineData("disposed")]
    [InlineData("other-invalid-operation")]
    public async Task InfrastructureFaultRecordingAWaitResult_IsNotARejection_AndRecoverySettlesItLater(string fault)
    {
        // L1: every InvalidOperationException (a stopping writer's ChannelClosedException or ObjectDisposedException
        // included) used to fail the run as WaitResultRejected.
        FlakyLedger? flaky = null;
        await _stack.DisposeAsync();
        _stack = await OpenAsync(wrapLedger: inner => flaky = new FlakyLedger(inner));
        var version = await PublishAsync(Release, ReleaseScript(), ReleaseManifest, ReleaseGrants);
        var run = await Executor.RunAsync(version.VersionId, Event("custom.release.candidate", Candidate()));
        Assert.Equal(1, await Executor.ProcessPendingAsync());

        flaky!.CompleteFault = fault switch
        {
            "channel-closed" => new ChannelClosedException(),
            "disposed" => new ObjectDisposedException("noe.db writer"),
            _ => new InvalidOperationException("database is locked"),
        };
        var thrown = await Assert.ThrowsAnyAsync<InvalidOperationException>(() => Executor.NotifyEventAsync(Event("custom.release.approved", Approved())).AsTask());
        Assert.Same(flaky.CompleteFault, thrown);

        var waiting = (await Executor.GetRunAsync(run.RunId))!;
        Assert.Equal(EventHandlerRunStatus.Waiting, waiting.Status);
        Assert.Null(waiting.ErrorCode);
        Assert.Equal("matched", await ScalarAsync("SELECT state FROM wait_subscriptions WHERE handler_run_id = $run", ("$run", run.RunId.Value)));

        // Once the ledger is back, recovery records the result and resumes the run.
        flaky.CompleteFault = null;
        await Executor.RecoverAsync();
        Assert.Equal(1, await Executor.ProcessPendingAsync());
        var completed = (await Executor.GetRunAsync(run.RunId))!;
        Assert.True(completed.Status == EventHandlerRunStatus.Completed, $"{completed.Status} {completed.ErrorCode} {completed.ErrorMessage}");
        Assert.Equal(["announce", "approved"], _effects.Calls.Select(c => c.StepKey));
    }

    [Fact]
    public async Task RouterDispatchItem_IsAdmittedOnce_EvenWhenItIsDeliveredAgain()
    {
        // L2: a V01 router dispatch was released as foreign on every pass until the queue dead-lettered it.
        var version = await PublishAsync(Release, ReleaseScript(), ReleaseManifest, ReleaseGrants);
        var candidate = Event("custom.release.candidate", Candidate());
        var dispatch = new HandlerDispatchPayload("run", "sub-1", Release, version.VersionId, Project, [candidate.EventId], [candidate]);
        var key = "run:sub-1:" + candidate.EventId.Value;
        async Task EnqueueAsync(string idempotencyKey, string payload) =>
            await _stack.Queue.EnqueueAsync(HandlerRunQueue.Name, new EnqueueRequest { PayloadJson = payload, IdempotencyKey = idempotencyKey, Lane = QueueLane.Default }, CancellationToken.None);
        await EnqueueAsync(key, JsonSerializer.Serialize(dispatch, NoeJsonConventions.Options));

        // Admitted, then its run executes to its wait in the same pass.
        Assert.Equal(2, await Executor.ProcessPendingAsync());
        Assert.Equal("done", await QueueStatusAsync(key));
        var runId = new HandlerRunId((string)(await ScalarAsync("SELECT handler_run_id FROM handler_runs WHERE event_id = $event", ("$event", candidate.EventId.Value)))!);
        Assert.Equal(EventHandlerRunStatus.Waiting, (await Executor.GetRunAsync(runId))!.Status);
        Assert.Equal(["announce"], _effects.Calls.Select(c => c.StepKey));

        // Delivered again (its ack lost in a crash): the derived run id admits nothing twice and re-runs nothing.
        await ScalarAsync("UPDATE queue_items SET status = 'ready', visible_at_ms = 0 WHERE idempotency_key = $key", ("$key", key));
        Assert.Equal(1, await Executor.ProcessPendingAsync());
        Assert.Equal("done", await QueueStatusAsync(key));
        Assert.Equal(1L, await CountAsync("SELECT count(*) FROM handler_runs WHERE event_id = $event", ("$event", candidate.EventId.Value)));
        Assert.Equal(EventHandlerRunStatus.Waiting, (await Executor.GetRunAsync(runId))!.Status);
        Assert.Equal(["announce"], _effects.Calls.Select(c => c.StepKey));

        // An unreadable dispatch is dead-lettered at once, never released forever.
        await EnqueueAsync("bad-dispatch", $$"""{"lane":"run","subscriptionId":"sub-2","versionId":"{{version.VersionId.Value}}","events":[null]}""");
        Assert.Equal(1, await Executor.ProcessPendingAsync());
        Assert.Equal("dead", await QueueStatusAsync("bad-dispatch"));
        Assert.StartsWith("MalformedItem:", (string)(await ScalarAsync("SELECT last_error FROM queue_items WHERE idempotency_key = 'bad-dispatch'"))!, StringComparison.Ordinal);
    }

    [Fact]
    public async Task HostedWorker_RestoresBusWaits_AndDrainsTheirDeadlines_WithoutAdoptingExecutorWaits()
    {
        // L2: nothing consumed wait_timeouts or restored the bus's persisted waits in a real host.
        var version = await PublishAsync(Release, ReleaseScript(), ReleaseManifest, ReleaseGrants);
        var executorRun = await Executor.RunAsync(version.VersionId, Event("custom.release.candidate", Candidate()));
        Assert.Equal(1, await Executor.ProcessPendingAsync());

        // A bus wait persisted by an earlier process whose deadline item was lost: only a restore can re-arm it.
        var busRun = new HandlerRunId("bus-restored-run");
        var earlier = new WaitForRegistry(_stack.Queue, _time, new SqliteWaitSubscriptionStore(_stack.Writer));
        await earlier.RegisterWaitAsync(busRun, Project, new WaitForSpec("bus-wait", "custom.bus.done", [], TimeSpan.FromMinutes(30), default, StepKey: "bus-wait"));
        var busTimeoutKey = WaitForRegistry.BuildTimeoutIdempotencyKey(busRun, "bus-wait");
        await ScalarAsync("DELETE FROM queue_items WHERE idempotency_key = $key", ("$key", busTimeoutKey));

        var services = new ServiceCollection()
            .AddSingleton<TimeProvider>(_time)
            .AddSingleton<ISqliteWriteExecutor>(_ => new SharedWriter(_stack.Writer))
            .AddSingleton<INoeQueue>(_stack.Queue)
            .AddSingleton<IExecutionLedger>(_stack.Ledger)
            .AddSingleton<IPolicyEngine>(_policy)
            .AddSingleton<IEventHostBridge>(_effects)
            .AddSingleton<IHandlerPolicyDigestSource>(_digests);
        services.AddNoeDurableEvents(options =>
        {
            options.Storage = DurableEventsStorage.Sqlite;
            options.CurrentTerm = () => Term;
        });
        services.AddNoeEventBus();
        await using var provider = services.BuildServiceProvider();
        var hosted = provider.GetServices<IHostedService>().ToList();
        await Assert.Single(hosted.OfType<DurableEventsSchemaInitializer>()).StartAsync(CancellationToken.None);
        var worker = Assert.Single(hosted.OfType<DurableHandlerWorkerHostedService>());

        await worker.StartAsync(CancellationToken.None);
        await WaitUntilAsync(_stack, $"SELECT count(*) FROM queue_items WHERE idempotency_key = '{busTimeoutKey}' AND status = 'ready'", 1);

        _time.Advance(TimeSpan.FromMinutes(31));
        await AdvanceUntilAsync($"SELECT count(*) FROM queue_items WHERE idempotency_key = '{busTimeoutKey}' AND status = 'done'", 1);

        var registry = provider.GetRequiredService<WaitForRegistry>();
        var busWait = Assert.Single(registry.ListRegistrations());
        Assert.Equal(busRun, busWait.HandlerRunId);
        Assert.Equal(WaitSubscriptionStatus.TimedOut, busWait.Status);
        Assert.Equal("timed_out", await ScalarAsync("SELECT state FROM wait_subscriptions WHERE handler_run_id = $run", ("$run", busRun.Value)));
        Assert.Equal(EventBusQueues.WaitResumes.Value, await ScalarAsync(
            "SELECT queue_name FROM queue_items WHERE idempotency_key = $key", ("$key", WaitForRegistry.BuildResumeIdempotencyKey(busRun, "bus-wait"))));

        // The executor's own wait (deadline at 60 minutes) is untouched by the bus.
        Assert.Equal("waiting", await ScalarAsync("SELECT state FROM wait_subscriptions WHERE handler_run_id = $run", ("$run", executorRun.RunId.Value)));
        Assert.Equal(EventHandlerRunStatus.Waiting, (await Executor.GetRunAsync(executorRun.RunId))!.Status);

        await worker.StopAsync(CancellationToken.None);
        Assert.True(worker.ExecuteTask!.IsCompletedSuccessfully, worker.ExecuteTask.Exception?.ToString());
    }

    [Theory]
    [InlineData("lease-equals-wall-plus-drain", "LeaseVisibility")]
    [InlineData("wall-above-lease", "LeaseVisibility")]
    [InlineData("total-attempts-zero", "MaxTotalAttempts")]
    [InlineData("limits-slices-zero", "MaxSlicesPerRun")]
    [InlineData("limits-statements-max", "MaxStatementsPerSlice")]
    [InlineData("limits-regex-zero", "RegexTimeout")]
    [InlineData("limits-wall-60-days", "MaxWallTime")]
    [InlineData("limits-registration-60-days", "MaxRegistrationTime")]
    [InlineData("worker-idle-60-days", "WorkerIdleDelay")]
    [InlineData("worker-backoff-60-days", "WorkerFaultBackoff")]
    public void InvalidOptions_AreRefusedWhenTheExecutorIsRegistered(string invalid, string parameter)
    {
        // L3: a lease shorter than an execution and its drain re-delivers an item to a second worker mid-run.
        void Configure(DurableEventsOptions options)
        {
            switch (invalid)
            {
                case "lease-equals-wall-plus-drain":
                    options.LeaseVisibility = options.Limits.MaxWallTime + options.Limits.DrainTimeout;
                    break;
                case "wall-above-lease":
                    options.Limits = options.Limits with { MaxWallTime = TimeSpan.FromMinutes(20) };
                    break;
                case "total-attempts-zero":
                    options.MaxTotalAttempts = 0;
                    break;
                case "limits-slices-zero":
                    options.Limits = options.Limits with { MaxSlicesPerRun = 0 };
                    break;
                case "limits-statements-max":
                    options.Limits = options.Limits with { MaxStatementsPerSlice = int.MaxValue };
                    break;
                case "limits-regex-zero":
                    options.Limits = options.Limits with { RegexTimeout = TimeSpan.Zero };
                    break;

                // FX-EVSEC4 L2: past uint.MaxValue - 1 ms, CancelAfter and Task.Delay throw at run time instead of here.
                case "limits-wall-60-days":
                    options.Limits = options.Limits with { MaxWallTime = TimeSpan.FromDays(60) };
                    options.LeaseVisibility = TimeSpan.FromDays(70);
                    break;
                case "limits-registration-60-days":
                    options.Limits = options.Limits with { MaxRegistrationTime = TimeSpan.FromDays(60) };
                    break;
                case "worker-idle-60-days":
                    options.WorkerIdleDelay = TimeSpan.FromDays(60);
                    break;
                case "worker-backoff-60-days":
                    options.WorkerFaultBackoff = TimeSpan.FromDays(60);
                    break;
                default:
                    throw new ArgumentOutOfRangeException(nameof(invalid), invalid, null);
            }
        }

        var ex = Assert.Throws<ArgumentOutOfRangeException>(() => new ServiceCollection().AddNoeDurableEvents(Configure));
        Assert.Equal(parameter, ex.ParamName);

        // The executor itself refuses them too.
        var invalidOptions = Options(Configure);
        Assert.Throws<ArgumentOutOfRangeException>(() => new DurableHandlerExecutor(
            _stack.Ledger, _stack.Queue, _policy, new SqliteHandlerRegistryStore(_stack.Writer, _time), new SqliteHandlerRunStore(_stack.Writer),
            new SqliteWaitSubscriptionStore(_stack.Writer), _effects, _digests, new SqliteLedgerCallReader(_stack.Writer), invalidOptions, _time));
    }

    [Fact]
    public void ALeaseJustLongerThanAnExecutionAndItsDrain_IsAccepted()
    {
        var services = new ServiceCollection().AddNoeDurableEvents(options =>
            options.LeaseVisibility = options.Limits.MaxWallTime + options.Limits.DrainTimeout + TimeSpan.FromMilliseconds(1));

        Assert.NotNull(services);
    }

    private async Task AdvanceUntilAsync(string sql, long expected)
    {
        // The worker sleeps on the fake clock between passes: keep nudging it until the condition holds.
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(30));
        while (Convert.ToInt64(await QueryScalarAsync(_stack, sql, []), CultureInfo.InvariantCulture) < expected)
        {
            _time.Advance(TimeSpan.FromSeconds(1));
            await Task.Delay(TimeSpan.FromMilliseconds(10), timeout.Token);
        }
    }

    private const string TwoWaitsScript = """
import { on, events, bot } from "@noe/events";

export const meta = { name: "two-waits", version: 1, capabilities: ["events.waitFor", "bot.postSummary"] };

on("custom.release.candidate", async () => {
  const first = await events.waitFor({ type: "custom.release.approved", timeoutSeconds: 3600, stepKey: "first" });
  const second = await events.waitFor({ type: "custom.release.shipped", timeoutSeconds: 3600, stepKey: "second" });
  const describe = (r) => (r.timedOut ? "timed out" : "approved");
  await bot.postSummary({ text: `first ${describe(first)}, second ${describe(second)}`, stepKey: "done" });
});
""";

    private const string SiblingWaitScript = """
import { on, events, bot } from "@noe/events";

export const meta = { name: "sibling-wait", version: 1, capabilities: ["events.waitFor", "bot.postSummary"] };

on("custom.release.candidate", async (ctx) => {
  const [, result] = await Promise.all([
    bot.postSummary({ text: "Waiting for approval.", stepKey: "sibling" }),
    events.waitFor({ type: "custom.release.approved", timeoutSeconds: 3600, stepKey: "wait-approval" }),
  ]);
  await bot.postSummary({ text: `Approved by ${result.event.payload.by}.`, stepKey: "approved" });
});
""";

    /// <summary>The four handler tables exactly as the EF Core <c>InitialCreate</c> migration creates them on SQLite.</summary>
    private const string EfInitialCreateHandlerTables = """
CREATE TABLE "handler_runs" (
    "handler_run_id" TEXT NOT NULL CONSTRAINT "PK_handler_runs" PRIMARY KEY,
    "handler_id" TEXT NOT NULL,
    "handler_version_id" TEXT NOT NULL,
    "event_id" TEXT NOT NULL,
    "project_id" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "authority_term" INTEGER NOT NULL,
    "deterministic_seed" INTEGER NOT NULL,
    "deterministic_clock_ms" INTEGER NOT NULL,
    "host_calls_used" INTEGER NOT NULL,
    "cpu_ms" INTEGER NOT NULL,
    "wall_ms" INTEGER NOT NULL,
    "response_bytes" INTEGER NOT NULL,
    "replayed" INTEGER NOT NULL,
    "error_code" TEXT NULL,
    "error_message" TEXT NULL,
    "started_at_ms" INTEGER NOT NULL,
    "completed_at_ms" INTEGER NULL
);

CREATE TABLE "handler_versions" (
    "handler_version_id" TEXT NOT NULL CONSTRAINT "PK_handler_versions" PRIMARY KEY,
    "handler_id" TEXT NOT NULL,
    "project_id" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "source" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "script_digest" TEXT NOT NULL,
    "script_cas_ref" TEXT NOT NULL,
    "transpiled_cas_ref" TEXT NULL,
    "manifest_digest" TEXT NOT NULL,
    "subscribed_event_types_json" TEXT NOT NULL,
    "capabilities_json" TEXT NOT NULL,
    "filters_json" TEXT NOT NULL,
    "type_checked" INTEGER NOT NULL,
    "approved_by_user_id" TEXT NULL,
    "authority_term" INTEGER NOT NULL,
    "created_at_ms" INTEGER NOT NULL,
    "activated_at_ms" INTEGER NULL
);

CREATE TABLE "handlers" (
    "handler_id" TEXT NOT NULL CONSTRAINT "PK_handlers" PRIMARY KEY,
    "project_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "active_version_id" TEXT NULL,
    "default_routing" TEXT NOT NULL,
    "consecutive_failures" INTEGER NOT NULL,
    "granted_capabilities_json" TEXT NULL,
    "authority_term" INTEGER NOT NULL,
    "created_at_ms" INTEGER NOT NULL,
    "updated_at_ms" INTEGER NOT NULL,
    "disabled_at_ms" INTEGER NULL
);

CREATE TABLE "wait_subscriptions" (
    "wait_id" TEXT NOT NULL CONSTRAINT "PK_wait_subscriptions" PRIMARY KEY,
    "wait_key" TEXT NOT NULL,
    "handler_run_id" TEXT NOT NULL,
    "project_id" TEXT NOT NULL,
    "event_type" TEXT NOT NULL,
    "filters_json" TEXT NOT NULL,
    "step_key" TEXT NULL,
    "item_key" TEXT NULL,
    "call_identity" TEXT NULL,
    "state" TEXT NOT NULL,
    "matched_event_id" TEXT NULL,
    "authority_term" INTEGER NOT NULL,
    "created_at_ms" INTEGER NOT NULL,
    "expires_at_ms" INTEGER NOT NULL,
    "resolved_at_ms" INTEGER NULL
);

CREATE INDEX "ix_handler_runs_event_id" ON "handler_runs" ("event_id");
CREATE INDEX "ix_handler_runs_handler_started" ON "handler_runs" ("handler_id", "started_at_ms");
CREATE INDEX "ix_handler_runs_status" ON "handler_runs" ("status");
CREATE INDEX "ix_handler_versions_script_digest" ON "handler_versions" ("script_digest");
CREATE UNIQUE INDEX "ux_handler_versions_handler_version" ON "handler_versions" ("handler_id", "version");
CREATE UNIQUE INDEX "ux_handlers_project_name" ON "handlers" ("project_id", "name");
CREATE INDEX "ix_wait_subscriptions_event_state" ON "wait_subscriptions" ("event_type", "state");
CREATE INDEX "ix_wait_subscriptions_handler_run_id" ON "wait_subscriptions" ("handler_run_id");
CREATE INDEX "ix_wait_subscriptions_state_expires" ON "wait_subscriptions" ("state", "expires_at_ms");
CREATE UNIQUE INDEX "ux_wait_subscriptions_wait_key" ON "wait_subscriptions" ("wait_key");
""";

    // ---- Harness ---------------------------------------------------------------------------------------------------

    private async Task<Stack> OpenAsync(
        string? preexistingSchemaSql = null, Func<SqliteExecutionLedger, IExecutionLedger>? wrapLedger = null, Action<DurableEventsOptions>? configure = null)
    {
        var notifier = new CommitNotifier();
        var writer = new MainSqliteWriterActor(DatabasePath, notifier);
        if (preexistingSchemaSql is not null)
        {
            await writer.ExecuteAsync((unit, _) =>
            {
                using var command = unit.Connection.CreateCommand();
                command.Transaction = unit.Transaction;
                command.CommandText = preexistingSchemaSql;
                command.ExecuteNonQuery();
                return ValueTask.FromResult(true);
            });
        }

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
        var readPool = new SqliteReadConnectionPool(DatabasePath);
        var executor = new DurableHandlerExecutor(
            wrapLedger?.Invoke(ledger) ?? ledger,
            queue,
            _policy,
            new SqliteHandlerRegistryStore(writer, _time),
            new SqliteHandlerRunStore(writer),
            new SqliteWaitSubscriptionStore(writer),
            _effects,
            _digests,
            new SqliteLedgerCallReader(writer, readPool),
            Options(configure),
            _time);
        return new Stack(writer, scheduler, queue, executor, readPool, ledger);
    }

    private static DurableEventsOptions Options(Action<DurableEventsOptions>? configure)
    {
        var options = new DurableEventsOptions { Storage = DurableEventsStorage.Sqlite, RetryAfter = TimeSpan.Zero, CurrentTerm = () => Term };
        configure?.Invoke(options);
        return options;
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

    private sealed class Stack(
        MainSqliteWriterActor writer, DeadlineScheduler scheduler, SqliteQueueEngine queue, DurableHandlerExecutor executor, SqliteReadConnectionPool readPool,
        SqliteExecutionLedger ledger)
        : IAsyncDisposable
    {
        private int _disposed;

        public MainSqliteWriterActor Writer => writer;

        public SqliteExecutionLedger Ledger => ledger;

        public SqliteQueueEngine Queue => queue;

        public DurableHandlerExecutor Executor => executor;

        public SqliteReadConnectionPool ReadPool => readPool;

        public async ValueTask DisposeAsync()
        {
            if (Interlocked.Exchange(ref _disposed, 1) == 1)
            {
                return;
            }

            queue.Dispose();
            await scheduler.DisposeAsync();
            await readPool.DisposeAsync();
            await writer.DisposeAsync();
        }
    }

    /// <summary>
    /// A ledger that is not <see cref="SqliteExecutionLedger"/> but forwards to one, like Mode B's quorum ledger. It offers
    /// only <see cref="IExecutionLedger"/>; <see cref="RunScopedForwardingLedger"/> also forwards the run-scoped overload.
    /// </summary>
    private class ForwardingLedger(SqliteExecutionLedger inner) : IExecutionLedger
    {
        protected SqliteExecutionLedger Inner => inner;

        public ValueTask<EffectRecord> PlanAsync(EffectIntent intent, CancellationToken ct) => inner.PlanAsync(intent, ct);

        public ValueTask<EffectRecord> MarkDispatchedAsync(EffectId id, AuthorityTerm term, CancellationToken ct) => inner.MarkDispatchedAsync(id, term, ct);

        public ValueTask<EffectRecord> ConfirmAsync(EffectId id, ExternalReceipt receipt, CancellationToken ct) => inner.ConfirmAsync(id, receipt, ct);

        public ValueTask<EffectRecord> FailAsync(EffectId id, EffectFailure failure, CancellationToken ct) => inner.FailAsync(id, failure, ct);

        public ValueTask<EffectRecord> MarkOutcomeUnknownAsync(EffectId id, string reason, CancellationToken ct) => inner.MarkOutcomeUnknownAsync(id, reason, ct);

        public ValueTask<ReconcileResult> ReconcileAsync(EffectId id, CancellationToken ct) => inner.ReconcileAsync(id, ct);

        public IAsyncEnumerable<EffectRecord> ListUnsettledAsync(CancellationToken ct) => inner.ListUnsettledAsync(ct);

        public ValueTask<CallReplay> BeginCallAsync(CallIdentity identity, StoredValidation validation, bool resumable, CancellationToken ct) =>
            inner.BeginCallAsync(identity, validation, resumable, ct);

        public virtual ValueTask CompleteCallAsync(CallIdentity identity, CallResult result, CancellationToken ct) => inner.CompleteCallAsync(identity, result, ct);
    }

    /// <summary>The Mode B shape (<c>QuorumExecutionLedger</c>): a delegating wrapper that also offers <see cref="IRunScopedCallLedger"/>.</summary>
    private sealed class RunScopedForwardingLedger(SqliteExecutionLedger inner) : ForwardingLedger(inner), IRunScopedCallLedger
    {
        public ValueTask<CallReplay> BeginCallAsync(HandlerRunId handlerRunId, string stepKey, string? itemKey,
            StoredValidation validation, bool resumable, CancellationToken ct = default) =>
            Inner.BeginCallAsync(handlerRunId, stepKey, itemKey, validation, resumable, ct);
    }

    /// <summary>A Mode B-shaped ledger whose <see cref="CompleteCallAsync"/> fails with <see cref="CompleteFault"/> while it is set.</summary>
    private sealed class FlakyLedger(SqliteExecutionLedger inner) : ForwardingLedger(inner), IRunScopedCallLedger
    {
        public Exception? CompleteFault { get; set; }

        public override ValueTask CompleteCallAsync(CallIdentity identity, CallResult result, CancellationToken ct) =>
            CompleteFault is { } fault ? ValueTask.FromException(fault) : base.CompleteCallAsync(identity, result, ct);

        public ValueTask<CallReplay> BeginCallAsync(HandlerRunId handlerRunId, string stepKey, string? itemKey,
            StoredValidation validation, bool resumable, CancellationToken ct = default) =>
            Inner.BeginCallAsync(handlerRunId, stepKey, itemKey, validation, resumable, ct);
    }

    /// <summary>A non-disposable view of the writer, so a test service provider never disposes the shared one.</summary>
    private sealed class SharedWriter(ISqliteWriteExecutor inner) : ISqliteWriteExecutor
    {
        public ValueTask<T> ExecuteAsync<T>(Func<IWriteUnit, CancellationToken, ValueTask<T>> operation, CancellationToken ct = default) =>
            inner.ExecuteAsync(operation, ct);
    }

    /// <summary>A policy digest source whose effective policy can be changed mid-run.</summary>
    private sealed class SwitchablePolicyDigests : IHandlerPolicyDigestSource
    {
        public string Salt { get; set; } = "policy-revision-1";

        /// <summary>When set, every lookup fails with it: an infrastructure fault outside the script.</summary>
        public Exception? Fault { get; set; }

        public ValueTask<Sha256Digest> GetPolicyDigestAsync(HandlerVersionRecord version, CancellationToken ct) =>
            Fault is { } fault
                ? ValueTask.FromException<Sha256Digest>(fault)
                : ValueTask.FromResult(Sha256Digest.Compute(version.VersionId.Value + "\0" + Salt));
    }
}
