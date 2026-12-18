using System.Text.Json.Nodes;
using Noe.Events.Replay;
using Noe.Events.Runtime;

namespace Noe.Events.Tests.Runtime;

/// <summary>Registration without side effects, stripped globals, determinism, capability rules and aggregate limits.</summary>
public sealed class SandboxTests
{
    [Theory]
    [InlineData("emit({ type: \"custom.x\", stepKey: \"s\" });", "emit")]
    [InlineData("bot.postSummary({ text: \"hi\", stepKey: \"s\" });", "bot.postSummary")]
    [InlineData("(async () => { await null; await specialist.dispatch({ role: \"qa\", stepKey: \"s\" }); })();", "specialist.dispatch")]
    public void HostCallDuringRegistration_ThrowsRegistrationSideEffect(string topLevel, string operation)
    {
        var script = EventScriptCompiler.Compile(Kit.Script(
            "on(\"custom.a\", async () => {});\ntry { " + topLevel + " } catch (e) { /* cannot be swallowed */ }",
            "\"bot.postSummary\", \"emit:custom.*\", \"dispatch:qa\"",
            "on, emit, bot, specialist"));
        var (runtime, bridge, _) = Kit.Create();

        var ex = Assert.Throws<RegistrationSideEffectException>(() => runtime.Register(script));

        Assert.Equal(operation, ex.Operation);
        Assert.Empty(bridge.Calls);
    }

    [Fact]
    public async Task HostCallDuringRegistration_FailsTheRunToo()
    {
        var script = EventScriptCompiler.Compile(Kit.Script(
            "on(\"custom.a\", async () => {});\nbot.postSummary({ text: \"hi\", stepKey: \"s\" });"));
        var (runtime, bridge, _) = Kit.Create();

        var result = await runtime.ExecuteAsync(script, new EventRunRequest { HandlerRunId = "r", HandlerIndex = 0, Event = Kit.Event("custom.a", []) });

        Assert.IsType<RegistrationSideEffectException>(result.Error);
        Assert.Empty(bridge.Calls);
    }

    [Theory]
    [InlineData("pr.merged")]
    [InlineData("proof_of_work.verified")]
    [InlineData("custom.")]
    [InlineData("custom.Bad Name")]
    public async Task EmitOfNonCustomType_IsRejected(string type)
    {
        var script = EventScriptCompiler.Compile(Kit.Script(
            $$"""on("custom.a", async () => { await emit({ type: "{{type}}", stepKey: "e" }); });""", "\"emit:*\"", "on, emit"));
        var (runtime, bridge, _) = Kit.Create();

        var result = await runtime.RunAsync(script, Kit.Event("custom.a", []));

        Assert.Equal(HandlerRunStatus.Failed, result.Status);
        Assert.IsType<ReservedNamespaceException>(result.Error);
        Assert.Empty(bridge.Calls);
    }

    [Fact]
    public async Task EmitOutsideGrantedCustomNamespace_IsCapabilityDenied()
    {
        var script = EventScriptCompiler.Compile(Kit.Script(
            """on("custom.a", async () => { await emit({ type: "custom.deploy.now", stepKey: "e" }); });""", "\"emit:custom.release.*\"", "on, emit"));
        var (runtime, bridge, _) = Kit.Create();

        var result = await runtime.RunAsync(script, Kit.Event("custom.a", []));

        var denied = Assert.IsType<CapabilityDeniedException>(result.Error);
        Assert.Equal("emit:custom.deploy.now", denied.Capability);
        Assert.Empty(bridge.Calls);
    }

    [Theory]
    [InlineData("bot.postSummary({ text: \"no step\" })", "stepKey")]
    [InlineData("bot.postSummary(\"text\", \"s\")", "one plain options object")]
    [InlineData("bot.postSummary({ text: \"a\", stepKey: \"s\" }, { extra: true })", "one plain options object")]
    [InlineData("bot.postSummary([{ stepKey: \"s\" }])", "one plain options object")]
    [InlineData("bot.postSummary({ text: \"a\", stepKey: \"s\", itemKey: 5 })", "itemKey")]
    public async Task FacadeCallConvention_IsEnforced_AndCannotBeCaught(string call, string expected)
    {
        var script = EventScriptCompiler.Compile(Kit.Script(
            $$"""on("custom.a", async () => { try { await {{call}}; } catch (e) { await bot.postSummary({ text: "caught", stepKey: "caught" }); } });"""));
        var (runtime, bridge, _) = Kit.Create();

        var result = await runtime.RunAsync(script, Kit.Event("custom.a", []));

        var ex = Assert.IsType<FacadeCallException>(result.Error);
        Assert.Contains(expected, ex.Message, StringComparison.Ordinal);
        Assert.Empty(bridge.Calls);
    }

    [Fact]
    public async Task Globals_AreStripped_AndFacadeIsFrozen()
    {
        const string body = """
on("custom.a", async () => {
  const probe = {};
  probe.eval = typeof eval;
  probe.Function = typeof Function;
  probe.require = typeof require;
  probe.process = typeof process;
  probe.setTimeout = typeof setTimeout;
  probe.host = typeof globalThis["__noe_" + "facade__"];
  probe.bridge = typeof globalThis["__noe_" + "host__"];
  try { (function () {}).constructor("return 1")(); probe.ctor = "allowed"; } catch (e) { probe.ctor = "blocked"; }
  try { bot.postSummary = null; probe.frozen = "mutable"; } catch (e) { probe.frozen = "frozen"; }
  try { globalThis["__noe_" + "facade__"] = {}; probe.global = "writable"; } catch (e) { probe.global = "readonly"; }
  try { ctx_mutation(); } catch (e) { }
  await bot.postSummary({ text: JSON.stringify(probe), stepKey: "probe" });
});
function ctx_mutation() {}
""";
        var (runtime, bridge, _) = Kit.Create();

        Kit.AssertCompleted(await runtime.RunAsync(EventScriptCompiler.Compile(Kit.Script(body)), Kit.Event("custom.a", [])));

        var probe = JsonNode.Parse(bridge.Single("bot.postSummary").Arguments["text"]!.GetValue<string>())!.AsObject();
        Assert.Equal("undefined", probe["eval"]!.GetValue<string>());
        Assert.Equal("undefined", probe["Function"]!.GetValue<string>());
        Assert.Equal("undefined", probe["require"]!.GetValue<string>());
        Assert.Equal("undefined", probe["process"]!.GetValue<string>());
        Assert.Equal("undefined", probe["setTimeout"]!.GetValue<string>());
        Assert.Equal("object", probe["host"]!.GetValue<string>());
        Assert.Equal("undefined", probe["bridge"]!.GetValue<string>());
        Assert.Equal("blocked", probe["ctor"]!.GetValue<string>());
        Assert.Equal("frozen", probe["frozen"]!.GetValue<string>());
        Assert.Equal("readonly", probe["global"]!.GetValue<string>());
    }

    [Fact]
    public async Task ContextIsDeeplyFrozen()
    {
        const string body = """
on("custom.a", async (ctx) => {
  let result;
  try { ctx.event.payload.n = 2; result = "mutable"; } catch (e) { result = "frozen"; }
  await bot.postSummary({ text: result + ctx.event.payload.n + ctx.run.handlerRunId + ctx.run.attempt, stepKey: "s" });
});
""";
        var (runtime, bridge, _) = Kit.Create();

        Kit.AssertCompleted(await runtime.RunAsync(EventScriptCompiler.Compile(Kit.Script(body)), Kit.Event("custom.a", new JsonObject { ["n"] = 1 })));

        Assert.Equal("frozen1run-11", bridge.Single("bot.postSummary").Arguments["text"]!.GetValue<string>());
    }

    [Fact]
    public async Task ClockAndRandom_AreDeterministicPerHandlerRunId()
    {
        const string body = """
on("custom.a", async () => {
  await bot.postSummary({ text: [Date.now(), new Date().getTime(), Math.random(), Math.random()].join(","), stepKey: "s" });
});
""";
        var script = EventScriptCompiler.Compile(Kit.Script(body));

        async Task<string> TextAsync(string runId)
        {
            var (runtime, bridge, _) = Kit.Create();
            Kit.AssertCompleted(await runtime.RunAsync(script, Kit.Event("custom.a", []), runId));
            return bridge.Single("bot.postSummary").Arguments["text"]!.GetValue<string>();
        }

        var first = await TextAsync("run-a");
        Assert.Equal(first, await TextAsync("run-a"));
        Assert.NotEqual(first, await TextAsync("run-b"));
        var parts = first.Split(',');
        Assert.Equal(Kit.Clock.ToUnixTimeMilliseconds().ToString(System.Globalization.CultureInfo.InvariantCulture), parts[0]);
        Assert.Equal(parts[0], parts[1]);
        Assert.NotEqual(parts[2], parts[3]);
    }

    [Fact]
    public async Task AggregateHostCallLimit_StopsTheRun()
    {
        const string body = """
on("custom.a", async () => {
  for (let i = 0; i < 10; i++) {
    await github.label({ prNumber: 1, label: "l" + i, stepKey: "label", itemKey: String(i) });
  }
});
""";
        var (runtime, bridge, _) = Kit.Create(limits: new EventRuntimeLimits { MaxHostCalls = 3 });

        var result = await runtime.RunAsync(EventScriptCompiler.Compile(Kit.Script(body, "\"github.label\"", "on, github")), Kit.Event("custom.a", []));

        var ex = Assert.IsType<ResourceLimitExceededException>(result.Error);
        Assert.Equal("MaxHostCalls", ex.Limit);
        Assert.Equal(3, bridge.Calls.Count);
    }

    [Fact]
    public async Task AggregateResponseBytesLimit_StopsTheRun()
    {
        const string body = """
on("custom.a", async () => {
  for (let i = 0; i < 10; i++) {
    await github.label({ prNumber: 1, label: "l" + i, stepKey: "label", itemKey: String(i) });
  }
});
""";
        var (runtime, bridge, _) = Kit.Create(limits: new EventRuntimeLimits { MaxResponseBytes = 2_500 });
        bridge.Handler = _ => Task.FromResult<JsonNode?>(new JsonObject { ["blob"] = new string('x', 1_000) });

        var result = await runtime.RunAsync(EventScriptCompiler.Compile(Kit.Script(body, "\"github.label\"", "on, github")), Kit.Event("custom.a", []));

        var ex = Assert.IsType<ResourceLimitExceededException>(result.Error);
        Assert.Equal("MaxResponseBytes", ex.Limit);
        Assert.Equal(3, bridge.Calls.Count);
    }

    [Fact]
    public async Task AggregateCpuLimit_SumsAcrossSlices()
    {
        // Each slice stays far below the per-slice statement limit; only the aggregate counter can stop the loop.
        const string body = """
on("custom.a", async () => {
  for (let i = 0; ; i++) {
    for (let j = 0; j < 20000; j++) { }
    await github.label({ prNumber: 1, label: "l", stepKey: "label", itemKey: String(i) });
  }
});
""";
        var limits = new EventRuntimeLimits { MaxCpuTime = TimeSpan.FromMilliseconds(150), MaxStatementsPerSlice = 1_000_000 };
        var (runtime, _, _) = Kit.Create(limits: limits);

        var result = await runtime.RunAsync(EventScriptCompiler.Compile(Kit.Script(body, "\"github.label\"", "on, github")), Kit.Event("custom.a", []));

        var ex = Assert.IsType<ResourceLimitExceededException>(result.Error);
        Assert.Equal("MaxCpuTime", ex.Limit);
        Assert.True(result.Usage.HostCalls > 1, "the limit must be aggregate, across several slices");
    }

    [Fact]
    public async Task AllocationAcrossAwaits_IsStoppedByTheRunMemoryCap()
    {
        // Every slice allocates ~2 MB, far below the per-slice cap; each await used to restart the meter (T15-H2).
        const string body = """
on("custom.a", async () => {
  const keep = [];
  for (;;) {
    keep.push("x".repeat(1e6));
    await null;
  }
});
""";
        const long runCap = 16L * 1024 * 1024;
        var (runtime, _, _) = Kit.Create(limits: new EventRuntimeLimits { MaxAllocatedBytes = runCap });

        var result = await runtime.RunAsync(EventScriptCompiler.Compile(Kit.Script(body)), Kit.Event("custom.a", []));

        var ex = Assert.IsType<ResourceLimitExceededException>(result.Error);
        Assert.Equal("MaxAllocatedBytes", ex.Limit);
        Assert.True(result.Usage.AllocatedBytes > runCap, $"metered {result.Usage.AllocatedBytes} bytes");
        Assert.True(result.Usage.Slices < 64, $"stopped after {result.Usage.Slices} slices");
    }

    [Fact]
    public async Task TightAwaitLoop_IsStoppedByTheSliceCap()
    {
        var (runtime, _, _) = Kit.Create();

        var result = await runtime.RunAsync(
            EventScriptCompiler.Compile(Kit.Script("on(\"custom.a\", async () => { for (let i = 0; i < 1000000; i++) { await null; } });")),
            Kit.Event("custom.a", []));

        var ex = Assert.IsType<ResourceLimitExceededException>(result.Error);
        Assert.Equal("MaxSlicesPerRun", ex.Limit);
        Assert.Equal(HandlerRunStatus.Failed, result.Status);
        Assert.InRange(result.Usage.Slices, EventRuntimeLimits.Default.MaxSlicesPerRun + 1, EventRuntimeLimits.Default.MaxSlicesPerRun + 16);
    }

    [Fact]
    public async Task SingleLongStatement_IsChargedToTheRunCpuTime()
    {
        // One regex statement backtracks for hundreds of milliseconds with no constraint check inside it; the old meter
        // skipped any gap of 5 ms or more between checks, so it charged nothing for it.
        const string body = """
on("custom.a", async () => {
  const matched = /^(a+)+$/.test("a".repeat(23) + "!");
});
""";
        var limits = new EventRuntimeLimits { MaxCpuTime = TimeSpan.FromMilliseconds(150), RegexTimeout = TimeSpan.FromSeconds(60) };
        var (runtime, _, _) = Kit.Create(limits: limits);

        var result = await runtime.RunAsync(EventScriptCompiler.Compile(Kit.Script(body)), Kit.Event("custom.a", []));

        var ex = Assert.IsType<ResourceLimitExceededException>(result.Error);
        Assert.Equal("MaxCpuTime", ex.Limit);
        Assert.True(result.Usage.CpuTime > limits.MaxCpuTime, $"metered {result.Usage.CpuTime}");
    }

    [Fact]
    public async Task OrdinaryRun_StaysFarBelowTheSliceCap()
    {
        var (runtime, bridge, _) = Kit.Create();

        var result = await runtime.RunAsync(Kit.DefaultPrFlow, Kit.Event("pr.created", Kit.PrCreatedPayload()));

        Kit.AssertCompleted(result);
        Assert.NotEmpty(bridge.Calls);
        Assert.InRange(result.Usage.Slices, 1, 100);
        Assert.True(result.Usage.CpuTime > TimeSpan.Zero);
    }

    [Fact]
    public async Task SuspendingWaitFor_LetsASiblingCallFinish_InsteadOfCancellingIt()
    {
        // RNEW4-M15: the sibling was begun before the suspend; cancelling its token stranded it as begun-but-never-
        // dispatched, which a resume then reports as an uncertain effect.
        const string body = """
on("custom.a", async () => {
  await Promise.all([
    bot.postSummary({ text: "sibling", stepKey: "sibling" }),
    events.waitFor({ type: "custom.b", timeoutSeconds: 60, stepKey: "wait" }),
  ]);
});
""";
        var store = new InMemoryCallStore();
        var (runtime, bridge, _) = Kit.Create(store);
        var tokenCancelled = false;
        bridge.TokenHandler = async (call, token) =>
        {
            await Task.WhenAny(Task.Delay(TimeSpan.FromMilliseconds(300), CancellationToken.None), Task.Delay(Timeout.Infinite, token));
            tokenCancelled = token.IsCancellationRequested;
            token.ThrowIfCancellationRequested();
            return new JsonObject { ["messageId"] = "m-1" };
        };

        var result = await runtime.RunAsync(
            EventScriptCompiler.Compile(Kit.Script(body, "\"bot.postSummary\", \"events.waitFor\"", "on, bot, events")), Kit.Event("custom.a", []));

        Assert.Equal(HandlerRunStatus.Suspended, result.Status);
        Assert.False(tokenCancelled);
        var records = await store.ListByRunAsync("run-1");
        Assert.Equal(CallState.Done, records.Single(r => r.StepKey == "sibling").State);
        Assert.Equal(CallState.Waiting, records.Single(r => r.StepKey == "wait").State);
    }

    [Fact]
    public async Task PerSliceStatementLimit_StopsBusyLoop()
    {
        var (runtime, _, _) = Kit.Create(limits: new EventRuntimeLimits { MaxStatementsPerSlice = 10_000 });

        var result = await runtime.RunAsync(EventScriptCompiler.Compile(Kit.Script("on(\"custom.a\", async () => { while (true) { } });")), Kit.Event("custom.a", []));

        var ex = Assert.IsType<ResourceLimitExceededException>(result.Error);
        Assert.Equal("MaxStatements", ex.Limit);
    }

    [Fact]
    public async Task PerSliceMemoryLimit_StopsLargeAllocation()
    {
        var (runtime, _, _) = Kit.Create(limits: new EventRuntimeLimits { MemoryBytesPerSlice = 4L * 1024 * 1024 });

        var result = await runtime.RunAsync(
            EventScriptCompiler.Compile(Kit.Script("on(\"custom.a\", async () => { const a = []; for (let i = 0; i < 5000000; i++) { a.push({ i }); } });")),
            Kit.Event("custom.a", []));

        var ex = Assert.IsType<ResourceLimitExceededException>(result.Error);
        Assert.Equal("MemoryPerSlice", ex.Limit);
    }

    [Fact]
    public async Task ScriptError_FailsTheRun()
    {
        var (runtime, _, _) = Kit.Create();

        var result = await runtime.RunAsync(EventScriptCompiler.Compile(Kit.Script("on(\"custom.a\", async () => { throw new Error(\"boom\"); });")), Kit.Event("custom.a", []));

        Assert.Equal(HandlerRunStatus.Failed, result.Status);
        Assert.Contains("boom", result.Error!.Message, StringComparison.Ordinal);
    }

    [Fact]
    public async Task HttpFetch_RequiresAllowlistCapability()
    {
        const string body = """
on("custom.a", async () => {
  await http.fetch({ allowlistId: "status-page", url: "https://status.example.com", stepKey: "ok" });
  await http.fetch({ allowlistId: "internal", url: "http://169.254.169.254/", stepKey: "denied" });
});
""";
        var (runtime, bridge, _) = Kit.Create();

        var result = await runtime.RunAsync(EventScriptCompiler.Compile(Kit.Script(body, "\"http:status-page\"", "on, http")), Kit.Event("custom.a", []));

        var denied = Assert.IsType<CapabilityDeniedException>(result.Error);
        Assert.Equal("http:internal", denied.Capability);
        Assert.Equal("status-page", bridge.Single("http.fetch").Arguments["allowlistId"]!.GetValue<string>());
    }

    [Fact]
    public async Task InFlightSiblingCalls_RecordTheirOutcome_BeforeACrashedRunReturns()
    {
        const string body = """
on("custom.a", async () => {
  await Promise.all([
    gates.run({ headSha: "a", stepKey: "slow" }),
    github.comment({ body: "x", stepKey: "crash" }),
  ]);
});
""";
        var store = new InMemoryCallStore();
        var (runtime, bridge, _) = Kit.Create(store);
        bridge.Handler = async call =>
        {
            if (call.StepKey == "crash")
            {
                throw new SimulatedCrashException("down");
            }

            await Task.Delay(100);
            return new JsonObject();
        };

        var result = await runtime.RunAsync(EventScriptCompiler.Compile(Kit.Script(body, "\"gates.run\", \"github.comment\"", "on, gates, github")), Kit.Event("custom.a", []));

        Assert.IsType<SimulatedCrashException>(result.Error);
        var records = await store.ListByRunAsync("run-1");
        Assert.Equal(CallState.Done, records.Single(r => r.StepKey == "slow").State);
        Assert.Equal(CallState.Started, records.Single(r => r.StepKey == "crash").State);
    }
}
