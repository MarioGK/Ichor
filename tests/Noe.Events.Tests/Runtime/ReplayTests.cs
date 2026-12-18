using System.Collections.Concurrent;
using System.Text.Json.Nodes;
using Noe.Events.Replay;
using Noe.Events.Runtime;

namespace Noe.Events.Tests.Runtime;

/// <summary>Durable calls (§16.5, Astra B10): CallIdentity vs StoredValidation, crash replay, divergence, waits.</summary>
public sealed class ReplayTests
{
    [Fact]
    public void CallIdentity_IsSha256OfRunStepAndItem_AndIgnoresArguments()
    {
        var expected = Hashing.Sha256Hex("run-1\0step\0item");
        Assert.Equal(expected, CallIdentity.Compute("run-1", "step", "item").Value);
        Assert.Equal(Hashing.Sha256Hex("run-1\0step\0"), CallIdentity.Compute("run-1", "step", null).Value);
        Assert.NotEqual(CallIdentity.Compute("run-1", "a", "bc"), CallIdentity.Compute("run-1", "ab", "c"));
    }

    [Fact]
    public void CanonicalArgumentDigest_IsKeyOrderIndependent_AndExcludesIdentityFields()
    {
        var a = new JsonObject { ["b"] = 1, ["a"] = new JsonObject { ["y"] = 2, ["x"] = "s" }, ["stepKey"] = "one" };
        var b = new JsonObject { ["a"] = new JsonObject { ["x"] = "s", ["y"] = 2 }, ["b"] = 1, ["stepKey"] = "two", ["itemKey"] = "i" };
        Assert.Equal(Hashing.CanonicalArgumentDigest(a), Hashing.CanonicalArgumentDigest(b));
        Assert.Equal("""{"a":{"x":"s","y":2},"b":1}""", Hashing.CanonicalJson(a, Hashing.IdentityFields));
    }

    [Fact]
    public async Task Ledger_RejectsDuplicateIdentity_InOneAttempt_ButReplaysAcrossAttempts()
    {
        var ledger = new DurableCallLedger(new InMemoryCallStore());
        var args = new JsonObject { ["text"] = "hi" };
        var first = ledger.OpenSession("run-1", "script", 1);
        var ticket = await first.BeginAsync(new CallRequest("bot.postSummary", "s", null, args, false));
        Assert.Equal(CallDisposition.Execute, ticket.Disposition);
        await first.CompleteAsync(ticket, "{\"messageId\":\"m1\"}");
        await Assert.ThrowsAsync<DuplicateStepKeyException>(async () => await first.BeginAsync(new CallRequest("bot.postSummary", "s", null, args, false)));

        var second = ledger.OpenSession("run-1", "script", 2);
        var replay = await second.BeginAsync(new CallRequest("bot.postSummary", "s", null, args, false));
        Assert.Equal(CallDisposition.Replayed, replay.Disposition);
        Assert.Equal("{\"messageId\":\"m1\"}", replay.ResultJson);
    }

    [Theory]
    [InlineData("github.comment", "hi", "script", nameof(StoredValidation.Operation))]
    [InlineData("bot.postSummary", "changed", "script", nameof(StoredValidation.CanonicalArgumentDigest))]
    [InlineData("bot.postSummary", "hi", "script-v2", nameof(StoredValidation.ScriptDigest))]
    public async Task Ledger_ThrowsReplayDivergence_WhenValidationChanges(string operation, string text, string script, string field)
    {
        var ledger = new DurableCallLedger(new InMemoryCallStore());
        var first = ledger.OpenSession("run-1", "script", 1);
        var ticket = await first.BeginAsync(new CallRequest("bot.postSummary", "s", null, new JsonObject { ["text"] = "hi" }, false));
        await first.CompleteAsync(ticket, null);

        var replay = ledger.OpenSession("run-1", script, 2);
        var ex = await Assert.ThrowsAsync<ReplayDivergenceException>(async () =>
            await replay.BeginAsync(new CallRequest(operation, "s", null, new JsonObject { ["text"] = text }, false)));
        Assert.Equal([field], ex.ChangedFields);
    }

    [Fact]
    public async Task PromiseAll_ReplaysDeterministically_AcrossSimulatedCrash_RegardlessOfCompletionOrder()
    {
        const string body = """
on("pr.created", async (ctx) => {
  const { prNumber, headSha } = ctx.event.payload;
  const [a, b, c] = await Promise.all([
    gates.run({ prNumber, headSha, stepKey: "gates" }),
    specialist.dispatch({ role: "qa", prNumber, headSha, stepKey: "qa" }),
    specialist.dispatch({ role: "review", prNumber, headSha, stepKey: "review" }),
  ]);
  await bot.postSummary({
    text: [a.tag, b.tag, c.tag, Math.random(), Date.now(), new Date().toISOString()].join("|"),
    stepKey: "summary",
  });
});
""";
        var script = EventScriptCompiler.Compile(Kit.Script(body, "\"gates.run\", \"dispatch:qa\", \"dispatch:review\", \"bot.postSummary\"", "on, bot, gates, specialist"));
        var store = new InMemoryCallStore();
        var evt = Kit.Event("pr.created", Kit.PrCreatedPayload());

        // Attempt 1: qa completes before gates although it was dispatched later; the process "dies" on review.
        var (runtime1, bridge1, _) = Kit.Create(store);
        var completionOrder = new ConcurrentQueue<string>();
        bridge1.Handler = async call =>
        {
            switch (call.StepKey)
            {
                case "gates":
                    await Task.Delay(150);
                    break;
                case "qa":
                    await Task.Delay(10);
                    break;
                case "review":
                    await Task.Delay(400);
                    throw new SimulatedCrashException("process killed between dispatches");
            }

            completionOrder.Enqueue(call.StepKey);
            return new JsonObject { ["tag"] = call.StepKey + "-1" };
        };
        var crashed = await runtime1.RunAsync(script, evt);
        Assert.Equal(HandlerRunStatus.Failed, crashed.Status);
        Assert.IsType<SimulatedCrashException>(crashed.Error);
        Assert.Equal(["qa", "gates"], completionOrder);
        var records = await store.ListByRunAsync("run-1");
        Assert.Equal(CallState.Done, records.Single(r => r.StepKey == "gates").State);
        Assert.Equal(CallState.Done, records.Single(r => r.StepKey == "qa").State);
        Assert.Equal(CallState.Started, records.Single(r => r.StepKey == "review").State);
        Assert.DoesNotContain(records, r => r.StepKey == "summary");

        // Attempt 2: the recorded gates/qa results are replayed, the resumable review re-attaches, the summary runs once.
        var (runtime2, bridge2, _) = Kit.Create(store);
        bridge2.Handler = call => Task.FromResult<JsonNode?>(new JsonObject { ["tag"] = call.StepKey + "-2" });
        var resumed = await runtime2.RunAsync(script, evt, attempt: 2);
        Kit.AssertCompleted(resumed);
        Assert.Equal(["specialist.dispatch", "bot.postSummary"], bridge2.Calls.Select(c => c.Operation));
        Assert.True(bridge2.Calls[0].Reattach);
        Assert.Equal("review", bridge2.Calls[0].StepKey);
        var text = bridge2.Single("bot.postSummary").Arguments["text"]!.GetValue<string>();
        Assert.StartsWith("gates-1|qa-1|review-2|", text, StringComparison.Ordinal);
        Assert.EndsWith("|" + Kit.Clock.ToUnixTimeMilliseconds() + "|2026-12-18T09:30:00.000Z", text, StringComparison.Ordinal);
        Assert.Contains(resumed.Calls, c => c.StepKey == "gates" && c.Disposition == CallDisposition.Replayed);
        Assert.Contains(resumed.Calls, c => c.StepKey == "review" && c.Disposition == CallDisposition.Reattach);

        // Attempt 3: everything is recorded; the replay reproduces identical arguments (clock, seeded random, results)
        // in a different completion order, so no validation diverges and no host effect runs.
        var (runtime3, bridge3, _) = Kit.Create(store);
        var replayed = await runtime3.RunAsync(script, evt, attempt: 3);
        Kit.AssertCompleted(replayed);
        Assert.Empty(bridge3.Calls);
        Assert.All(replayed.Calls, c => Assert.Equal(CallDisposition.Replayed, c.Disposition));
        Assert.Equal(4, replayed.Calls.Count);
    }

    [Fact]
    public async Task ChangedEventPayload_OnReplay_RaisesDivergenceOnArguments_WithoutSecondEffect()
    {
        var store = new InMemoryCallStore();
        var (runtime, bridge, _) = Kit.Create(store);
        Kit.AssertCompleted(await runtime.RunAsync(Kit.DefaultPrFlow, Kit.Event("pr.created", Kit.PrCreatedPayload("aaaa"))));

        var (replayRuntime, replayBridge, _) = Kit.Create(store);
        var result = await replayRuntime.RunAsync(Kit.DefaultPrFlow, Kit.Event("pr.created", Kit.PrCreatedPayload("bbbb")), attempt: 2);

        Assert.Equal(HandlerRunStatus.Interrupted, result.Status);
        var ex = Assert.IsType<ReplayDivergenceException>(result.Error);
        Assert.Equal([nameof(StoredValidation.CanonicalArgumentDigest)], ex.ChangedFields);
        Assert.Empty(replayBridge.Calls);
        Assert.Equal(3, bridge.Calls.Count);
    }

    [Fact]
    public async Task ChangedOperation_ForSameStepKey_RaisesDivergence()
    {
        const string body = """
on("custom.flip", async (ctx) => {
  if (ctx.event.payload.comment) {
    await github.comment({ prNumber: 1, body: "x", stepKey: "notify" });
  } else {
    await bot.postSummary({ text: "x", stepKey: "notify" });
  }
});
""";
        var script = EventScriptCompiler.Compile(Kit.Script(body, "\"bot.postSummary\", \"github.comment\"", "on, bot, github"));
        var store = new InMemoryCallStore();
        var (runtime, _, _) = Kit.Create(store);
        Kit.AssertCompleted(await runtime.RunAsync(script, Kit.Event("custom.flip", new JsonObject { ["comment"] = false })));

        var (replayRuntime, replayBridge, _) = Kit.Create(store);
        var result = await replayRuntime.RunAsync(script, Kit.Event("custom.flip", new JsonObject { ["comment"] = true }), attempt: 2);

        var ex = Assert.IsType<ReplayDivergenceException>(result.Error);
        Assert.Contains(nameof(StoredValidation.Operation), ex.ChangedFields);
        Assert.Empty(replayBridge.Calls);
    }

    [Fact]
    public async Task DuplicateStepKey_InOneRun_FailsBeforeSecondEffect_ButItemKeysAreDistinct()
    {
        const string body = """
on("custom.dup", async (ctx) => {
  for (const label of ["a", "b", "c"]) {
    await github.label({ prNumber: 1, label, stepKey: "label", itemKey: label });
  }
  await bot.postSummary({ text: "one", stepKey: "same" });
  await bot.postSummary({ text: "two", stepKey: "same" });
});
""";
        var script = EventScriptCompiler.Compile(Kit.Script(body, "\"bot.postSummary\", \"github.label\"", "on, bot, github"));
        var (runtime, bridge, _) = Kit.Create();

        var result = await runtime.RunAsync(script, Kit.Event("custom.dup", []));

        Assert.Equal(HandlerRunStatus.Failed, result.Status);
        var ex = Assert.IsType<DuplicateStepKeyException>(result.Error);
        Assert.Equal("same", ex.StepKey);
        Assert.Equal(3, bridge.Count("github.label"));
        Assert.Equal("one", bridge.Single("bot.postSummary").Arguments["text"]!.GetValue<string>());
    }

    [Fact]
    public async Task NonResumableCall_InFlightAtCrash_IsInterrupted_AndNeverPostedTwice()
    {
        var store = new InMemoryCallStore();
        var payload = new JsonObject { ["prNumber"] = 42, ["mergeSha"] = "1234567890abc", ["baseRef"] = "main" };
        var (runtime, bridge, _) = Kit.Create(store);
        bridge.Handler = call => call.Operation == "bot.postSummary"
            ? throw new SimulatedCrashException("crash while posting")
            : Task.FromResult<JsonNode?>(new JsonObject { ["eventId"] = "e1" });
        var crashed = await runtime.RunAsync(Kit.DefaultPrFlow, Kit.Event("pr.merged", payload));
        Assert.IsType<SimulatedCrashException>(crashed.Error);

        var (replayRuntime, replayBridge, _) = Kit.Create(store);
        var result = await replayRuntime.RunAsync(Kit.DefaultPrFlow, Kit.Event("pr.merged", payload), attempt: 2);

        Assert.Equal(HandlerRunStatus.Interrupted, result.Status);
        var ex = Assert.IsType<CallInterruptedException>(result.Error);
        Assert.Equal("bot.postSummary", ex.Operation);
        Assert.Empty(replayBridge.Calls);
        Assert.Equal(CallDisposition.Replayed, result.Calls[0].Disposition);
    }

    [Fact]
    public async Task HostFailure_IsObservableByScript_AndReplayedWithoutRerunning()
    {
        const string body = """
on("custom.fail", async () => {
  try {
    await github.comment({ prNumber: 1, body: "x", stepKey: "comment" });
  } catch (e) {
    await bot.postSummary({ text: "comment failed: " + e.message, stepKey: "report" });
  }
});
""";
        var script = EventScriptCompiler.Compile(Kit.Script(body, "\"bot.postSummary\", \"github.comment\"", "on, bot, github"));
        var store = new InMemoryCallStore();
        var (runtime, bridge, _) = Kit.Create(store);
        bridge.Handler = call => call.Operation == "github.comment"
            ? throw new HostCallFailedException(call.Operation, "422 locked")
            : Task.FromResult<JsonNode?>(null);

        Kit.AssertCompleted(await runtime.RunAsync(script, Kit.Event("custom.fail", [])));
        Assert.Equal("comment failed: 422 locked", bridge.Single("bot.postSummary").Arguments["text"]!.GetValue<string>());

        var (replayRuntime, replayBridge, _) = Kit.Create(store);
        var replay = await replayRuntime.RunAsync(script, Kit.Event("custom.fail", []), attempt: 2);
        Kit.AssertCompleted(replay);
        Assert.Empty(replayBridge.Calls);
        Assert.Equal(CallDisposition.ReplayedFailure, replay.Calls[0].Disposition);
    }

    [Theory]
    [InlineData(false, "approved")]
    [InlineData(true, "timeout")]
    public async Task WaitFor_SuspendsWithoutHoldingEngine_AndResumesByReplay(bool timedOut, string expectedStep)
    {
        const string body = """
on("custom.release.candidate", async (ctx) => {
  const { mergeSha } = ctx.event.payload;
  const result = await events.waitFor({
    type: "custom.release.approved",
    filter: { "/payload/mergeSha": mergeSha },
    timeoutSeconds: 3600,
    stepKey: `wait-approval-${mergeSha}`,
  });
  if (result.timedOut) {
    await bot.askUser({ title: `Release ${mergeSha.slice(0, 7)} approval timed out`, options: ["Approve now", "Abort release"], stepKey: "timeout" });
    return;
  }
  await bot.postSummary({ text: `Release ${mergeSha.slice(0, 7)} approved by ${result.event.payload.by}.`, stepKey: "approved" });
});
""";
        var script = EventScriptCompiler.Compile(Kit.Script(body, "\"events.waitFor\", \"bot.askUser\", \"bot.postSummary\"", "on, events, bot"));
        var store = new InMemoryCallStore();
        var evt = Kit.Event("custom.release.candidate", new JsonObject { ["mergeSha"] = "abcdef123456" });

        var (runtime1, bridge1, ledger) = Kit.Create(store);
        var suspended = await runtime1.RunAsync(script, evt);
        Assert.Equal(HandlerRunStatus.Suspended, suspended.Status);
        Assert.IsType<SuspendForWaitException>(suspended.Error);
        var spec = suspended.Wait!;
        Assert.Equal("custom.release.approved", spec.EventType);
        Assert.Equal("wait-approval-abcdef123456", spec.StepKey);
        Assert.Equal(3600, spec.TimeoutSeconds);
        Assert.Equal(Kit.Clock.ToUnixTimeMilliseconds() + 3_600_000, spec.DeadlineAtMs);
        Assert.Equal("abcdef123456", spec.Filter!["/payload/mergeSha"]!.GetValue<string>());
        Assert.Empty(bridge1.Calls);
        Assert.Equal(CallState.Waiting, (await store.GetAsync(spec.Identity))!.State);

        // A replay before the event arrives suspends again.
        var (runtime2, _, _) = Kit.Create(store);
        var still = await runtime2.RunAsync(script, evt, attempt: 2);
        Assert.Equal(HandlerRunStatus.Suspended, still.Status);
        Assert.Equal(spec, still.Wait);

        JsonNode outcome = timedOut
            ? new JsonObject { ["timedOut"] = true }
            : new JsonObject { ["timedOut"] = false, ["event"] = new JsonObject { ["type"] = "custom.release.approved", ["payload"] = new JsonObject { ["by"] = "owner" } } };
        Assert.True(await ledger.ResolveWaitAsync("run-1", spec.StepKey, null, outcome));
        Assert.False(await ledger.ResolveWaitAsync("run-1", spec.StepKey, null, outcome));

        var (runtime3, bridge3, _) = Kit.Create(store);
        var resumed = await runtime3.RunAsync(script, evt, attempt: 3);
        Kit.AssertCompleted(resumed);
        var call = Assert.Single(bridge3.Calls);
        Assert.Equal(expectedStep, call.StepKey);
        if (!timedOut)
        {
            Assert.Equal("Release abcdef1 approved by owner.", call.Arguments["text"]!.GetValue<string>());
        }
    }
}
