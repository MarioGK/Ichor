using System.Text.Json.Nodes;
using Noe.Events.Catalog;
using Noe.Events.Replay;
using Noe.Events.Runtime;

namespace Noe.Events.Tests.Runtime;

/// <summary>Executes the §16.7 default PR flow on real Jint 4.18.2 (facade conformance assertions of V02/V03).</summary>
public sealed class DefaultPrFlowTests
{
    [Fact]
    public void Registration_CollectsFiveHandlers_WithZeroHostCalls()
    {
        var (runtime, bridge, _) = Kit.Create();

        var set = runtime.Register(Kit.DefaultPrFlow);

        Assert.Equal(
            [EventCatalog.Git.PrCreated, EventCatalog.Git.PrChecksFailed, EventCatalog.Work.ProofOfWorkVerified, EventCatalog.Git.PrMerged, EventCatalog.Git.BranchChecksFailed],
            set.Registrations.Select(r => r.Type));
        Assert.Empty(bridge.Calls);
        Assert.Equal("default-pr-flow", set.Meta.Name);
        Assert.Equal(3, set.Meta.Version);
        Assert.False(set.Registrations[0].Filter!["/payload/draft"]!.GetValue<bool>());
        Assert.Equal("react", set.Registrations[1].Routing);
        Assert.Null(set.Registrations[2].Options);
        Assert.Equal("main", set.Registrations[3].Filter!["/payload/baseRef"]!.GetValue<string>());
        Assert.Equal(Kit.DefaultPrFlow.ScriptSha256, set.ScriptSha256);
    }

    [Fact]
    public async Task PrCreated_DispatchesGatesQaAndReview_InParallel_EachWithOneObject()
    {
        var (runtime, bridge, _) = Kit.Create();

        var result = await runtime.RunAsync(Kit.DefaultPrFlow, Kit.Event("pr.created", Kit.PrCreatedPayload()));

        Kit.AssertCompleted(result);
        Assert.Equal(3, bridge.Calls.Count);
        var gates = bridge.Single("gates.run");
        Assert.Equal("gates", gates.StepKey);
        Assert.Equal("""{"baseSha":"0011223344","headSha":"abc1234def5678","prNumber":42}""", Hashing.CanonicalJson(gates.Arguments));
        var dispatches = bridge.Calls.Where(c => c.Operation == "specialist.dispatch").OrderBy(c => c.StepKey).ToList();
        Assert.Equal(["qa", "review"], dispatches.Select(d => d.StepKey));
        Assert.Equal("""["bugs","security","tests"]""", dispatches[1].Arguments["angles"]!.ToJsonString());
        Assert.All(bridge.Calls, c => Assert.False(c.Arguments.ContainsKey("stepKey")));
        Assert.All(bridge.Calls, c => Assert.False(c.Reattach));
        Assert.Equal(3, result.Usage.HostCalls);
    }

    [Fact]
    public async Task ChecksFailed_DispatchesCoding()
    {
        var (runtime, bridge, _) = Kit.Create();
        var payload = new JsonObject { ["prNumber"] = 42, ["headSha"] = "beef", ["failedChecks"] = new JsonArray("build", "lint") };

        var result = await runtime.RunAsync(Kit.DefaultPrFlow, Kit.Event("pr.checks_failed", payload));

        Kit.AssertCompleted(result);
        var call = bridge.Single("specialist.dispatch");
        Assert.Equal("fix-beef", call.StepKey);
        Assert.Equal("coding", call.Arguments["role"]!.GetValue<string>());
        Assert.Equal("""["build","lint"]""", call.Arguments["failedChecks"]!.ToJsonString());
    }

    [Fact]
    public async Task ProofOfWorkVerified_RequestsMerge_WithoutCredential()
    {
        var (runtime, bridge, _) = Kit.Create();
        var payload = new JsonObject { ["prNumber"] = 42, ["headSha"] = "abc", ["roundKey"] = "r-7" };

        var result = await runtime.RunAsync(Kit.DefaultPrFlow, Kit.Event("proof_of_work.verified", payload));

        Kit.AssertCompleted(result);
        var call = bridge.Single("merge.request");
        Assert.Equal("merge-r-7", call.StepKey);
        Assert.Equal("""{"expectedHeadSha":"abc","method":"squash","prNumber":42,"roundKey":"r-7"}""", Hashing.CanonicalJson(call.Arguments));
    }

    [Fact]
    public async Task PrMerged_EmitsCustomReleaseCandidate_ThenPostsSummary()
    {
        var (runtime, bridge, _) = Kit.Create();
        var payload = new JsonObject { ["prNumber"] = 42, ["mergeSha"] = "1234567890abc", ["baseRef"] = "main" };

        var result = await runtime.RunAsync(Kit.DefaultPrFlow, Kit.Event("pr.merged", payload));

        Kit.AssertCompleted(result);
        Assert.Equal(["emit", "bot.postSummary"], bridge.Calls.Select(c => c.Operation));
        Assert.Equal("custom.release.candidate", bridge.Calls[0].Arguments["type"]!.GetValue<string>());
        Assert.Equal("Auto-merged PR #42 (`1234567`).", bridge.Calls[1].Arguments["text"]!.GetValue<string>());
    }

    [Fact]
    public async Task MainCiFailure_AsksUser()
    {
        var (runtime, bridge, _) = Kit.Create();
        var payload = new JsonObject { ["branch"] = "main", ["headSha"] = "feedface00" };

        var result = await runtime.RunAsync(Kit.DefaultPrFlow, Kit.Event("branch.checks_failed", payload));

        Kit.AssertCompleted(result);
        var call = bridge.Single("bot.askUser");
        Assert.Equal("main-red-feedface00", call.StepKey);
        Assert.Equal("main CI failed on feedfac", call.Arguments["title"]!.GetValue<string>());
        Assert.True(call.Arguments["urgent"]!.GetValue<bool>());
    }

    [Fact]
    public async Task RemovingMergeCapability_FailsWithCapabilityDenied()
    {
        var script = EventScriptCompiler.Compile(DefaultHandlers.DefaultPrFlow.Replace("    \"merge.request\",\n", string.Empty, StringComparison.Ordinal));
        Assert.DoesNotContain("merge.request", script.Meta.Capabilities);
        var (runtime, bridge, _) = Kit.Create();
        var payload = new JsonObject { ["prNumber"] = 42, ["headSha"] = "abc", ["roundKey"] = "r-7" };

        var result = await runtime.RunAsync(script, Kit.Event("proof_of_work.verified", payload));

        Assert.Equal(HandlerRunStatus.Failed, result.Status);
        var denied = Assert.IsType<CapabilityDeniedException>(result.Error);
        Assert.Equal("merge.request", denied.Capability);
        Assert.Empty(bridge.Calls);
    }

    [Fact]
    public async Task ChangingAngles_AndReplaying_RaisesReplayMismatch_WithoutSecondDispatch()
    {
        var store = new InMemoryCallStore();
        var (runtime, bridge, _) = Kit.Create(store);
        var evt = Kit.Event("pr.created", Kit.PrCreatedPayload());
        Kit.AssertCompleted(await runtime.RunAsync(Kit.DefaultPrFlow, evt));

        var changed = EventScriptCompiler.Compile(DefaultHandlers.DefaultPrFlow.Replace("\"bugs\", \"security\", \"tests\"", "\"bugs\", \"perf\"", StringComparison.Ordinal));
        var (replayRuntime, replayBridge, _) = Kit.Create(store);
        var result = await replayRuntime.RunAsync(changed, evt, attempt: 2);

        Assert.Equal(HandlerRunStatus.Interrupted, result.Status);
        Assert.True(result.NeedsYou);
        var mismatch = Assert.IsType<ReplayDivergenceException>(result.Error);
        Assert.Contains(nameof(StoredValidation.ScriptDigest), mismatch.ChangedFields);
        Assert.Empty(replayBridge.Calls);
        Assert.Equal(3, bridge.Calls.Count);
    }
}
