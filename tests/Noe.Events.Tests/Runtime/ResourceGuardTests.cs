using System.Text.Json.Nodes;
using Noe.Events.Runtime;

namespace Noe.Events.Tests.Runtime;

/// <summary>
/// FX-EVSEC3: a promise loop that runs no statement (B1), single native allocations and the last statement of a slice
/// (M1), and up-front validation of the runtime limits (L3).
/// </summary>
public sealed class ResourceGuardTests
{
    /// <summary>
    /// The R-REEVSEC B1 reproducer: a thenable whose <c>then</c> is a bound native re-queues a thenable job and a reaction
    /// job forever, and neither job runs a single script statement.
    /// </summary>
    private const string PromiseLoop = """
const obj = {};
const p2 = Promise.resolve(obj);
obj.then = Promise.prototype.then.bind(p2);
Promise.resolve(obj);
""";

    // Far above the time a stopped loop takes; a regression hangs the call instead, so it fails here, not the test host.
    private static readonly TimeSpan Prompt = TimeSpan.FromSeconds(30);

    private static readonly long AllocationCeiling = 64L * 1024 * 1024;

    private static CompiledEventScript LoopInHandler => EventScriptCompiler.Compile(Kit.Script("on(\"custom.a\", async () => {\n" + PromiseLoop + "\n});"));

    private static CompiledEventScript LoopAtTopLevel => EventScriptCompiler.Compile(Kit.Script("on(\"custom.a\", async () => {});\n" + PromiseLoop));

    /// <summary>Limits under which only the bound a test is about can stop the loop.</summary>
    private static EventRuntimeLimits OnlyWallOrCaller(TimeSpan? registration = null, TimeSpan? wall = null) => new()
    {
        MaxSlicesPerRun = int.MaxValue,
        MaxCpuTime = TimeSpan.FromHours(1),
        MaxAllocatedBytes = long.MaxValue,
        MaxWallTime = wall ?? TimeSpan.FromHours(1),
        MaxRegistrationTime = registration ?? TimeSpan.FromHours(1),
    };

    private static EventRunRequest Request() => new()
    {
        HandlerRunId = "run-1",
        HandlerIndex = 0,
        Event = Kit.Event("custom.a", []),
        Clock = Kit.Clock,
    };

    // ---- B1: statement-free promise loops ---------------------------------------------------------------------------

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task StatementFreePromiseLoop_IsStoppedByTheSliceCap_AndTheRunReturnsPromptly(bool inHandler)
    {
        var script = inHandler ? LoopInHandler : LoopAtTopLevel;
        var (runtime, bridge, _) = Kit.Create();

        // The drain runs on the calling thread: ExecuteAsync returning is proof that no job of this engine still runs.
        var result = await Task.Run(() => runtime.ExecuteAsync(script, Request())).WaitAsync(Prompt);

        var ex = Assert.IsType<ResourceLimitExceededException>(result.Error);
        Assert.Equal("MaxSlicesPerRun", ex.Limit);
        Assert.Equal(HandlerRunStatus.Failed, result.Status);
        Assert.InRange(result.Usage.Slices, EventRuntimeLimits.Default.MaxSlicesPerRun + 1, EventRuntimeLimits.Default.MaxSlicesPerRun + 16);
        Assert.Empty(bridge.Calls);
    }

    [Fact]
    public async Task StatementFreePromiseLoop_DuringRegistration_IsStoppedByTheSliceCap()
    {
        // Register is what PublishVersionAsync (FromScript) and ScheduleAsync (Match) call synchronously.
        var (runtime, bridge, _) = Kit.Create();

        var ex = await Assert.ThrowsAsync<ResourceLimitExceededException>(() => Task.Run(() => runtime.Register(LoopAtTopLevel)).WaitAsync(Prompt));

        Assert.Equal("MaxSlicesPerRun", ex.Limit);
        Assert.Empty(bridge.Calls);

        // The same runtime still registers an ordinary script afterwards.
        Assert.Single(runtime.Register(LoopInHandler).For("custom.a"));
    }

    [Fact]
    public async Task StatementFreePromiseLoop_InAHandler_StopsWhenTheCallerCancels()
    {
        var (runtime, _, _) = Kit.Create(limits: OnlyWallOrCaller());
        using var cts = new CancellationTokenSource(TimeSpan.FromMilliseconds(300));

        var result = await Task.Run(() => runtime.ExecuteAsync(LoopInHandler, Request(), cts.Token)).WaitAsync(Prompt);

        Assert.Equal(HandlerRunStatus.Cancelled, result.Status);
        Assert.IsAssignableFrom<OperationCanceledException>(result.Error);
        Assert.True(result.Usage.Slices > EventRuntimeLimits.Default.MaxSlicesPerRun, $"looped {result.Usage.Slices} slices before the cancellation");
    }

    [Fact]
    public async Task StatementFreePromiseLoop_DuringRegistration_StopsWhenTheCallerCancels()
    {
        var (runtime, _, _) = Kit.Create(limits: OnlyWallOrCaller());
        using var cts = new CancellationTokenSource(TimeSpan.FromMilliseconds(300));

        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => Task.Run(() => runtime.Register(LoopAtTopLevel, cts.Token)).WaitAsync(Prompt));
    }

    [Fact]
    public async Task StatementFreePromiseLoop_DuringRegistration_IsBoundedByMaxRegistrationTime()
    {
        var (runtime, _, _) = Kit.Create(limits: OnlyWallOrCaller(registration: TimeSpan.FromMilliseconds(300)));

        var ex = await Assert.ThrowsAsync<ResourceLimitExceededException>(() => Task.Run(() => runtime.Register(LoopAtTopLevel)).WaitAsync(Prompt));

        Assert.Equal("MaxRegistrationTime", ex.Limit);
    }

    [Fact]
    public async Task StatementFreePromiseLoop_InAHandler_IsBoundedByMaxWallTime()
    {
        var (runtime, _, _) = Kit.Create(limits: OnlyWallOrCaller(wall: TimeSpan.FromMilliseconds(300)));

        var result = await Task.Run(() => runtime.ExecuteAsync(LoopInHandler, Request())).WaitAsync(Prompt);

        var ex = Assert.IsType<ResourceLimitExceededException>(result.Error);
        Assert.Equal("MaxWallTime", ex.Limit);
        Assert.Equal(HandlerRunStatus.Failed, result.Status);
    }

    [Fact]
    public void Registration_WithAnAlreadyCancelledToken_DoesNotRunTheScript()
    {
        var (runtime, _, _) = Kit.Create();

        Assert.Throws<OperationCanceledException>(() => runtime.Register(LoopAtTopLevel, new CancellationToken(canceled: true)));
    }

    // ---- M1: single native allocations and the last statement of a slice ----------------------------------------------

    [Theory]
    [InlineData("const s = \"x\".repeat(200_000_000);", "String.prototype.repeat")]
    [InlineData("const s = \"ab\".repeat(2 ** 28);", "String.prototype.repeat")]
    [InlineData("const s = \"x\".padStart(200_000_000);", "String.prototype.padStart")]
    [InlineData("const s = \"x\".padEnd(200_000_000, \"ab\");", "String.prototype.padEnd")]
    [InlineData("const b = new ArrayBuffer(2 ** 30);", "ArrayBuffer")]
    [InlineData("const b = new ArrayBuffer(8, { maxByteLength: 2 ** 30 }); b.resize(2 ** 30);", "ArrayBuffer.prototype.resize")]
    [InlineData("const b = new ArrayBuffer(8).transfer(2 ** 30);", "ArrayBuffer.prototype.transfer")]
    [InlineData("const t = new Float64Array(2 ** 27);", "Float64Array")]
    [InlineData("const t = new Uint8Array({ length: 2 ** 30 });", "Uint8Array")]
    [InlineData("const big = \"x\".repeat(4_000_000); const s = [big, big, big, big, big].join(\"\");", "Array.prototype.join")]
    [InlineData("const big = \"x\".repeat(1_000_000); const parts = []; for (let i = 0; i < 200; i++) { parts.push(big); } const s = parts.join();", "Array.prototype.join")]
    [InlineData("const s = new Float64Array(1_000_000).join(\"--\");", "%TypedArray%.prototype.join")]
    [InlineData("const s = new Uint8Array(4_000_000).fill(255).join(\"ab\");", "%TypedArray%.prototype.join")]
    public async Task OversizedSingleAllocation_IsRefusedBeforeAnythingIsAllocated(string statement, string intrinsic)
    {
        // As the handler's last statement: no later statement check could see it.
        var (runtime, bridge, _) = Kit.Create();

        var result = await runtime.RunAsync(EventScriptCompiler.Compile(Kit.Script("on(\"custom.a\", async () => { " + statement + " });")), Kit.Event("custom.a", []));

        Assert.Equal(HandlerRunStatus.Failed, result.Status);
        var message = result.Error!.Message;
        Assert.True(message.Contains(intrinsic + ": invalid length", StringComparison.Ordinal), message);
        Assert.True(message.Contains("single allocation limit", StringComparison.Ordinal), message);
        Assert.True(result.Usage.AllocatedBytes < AllocationCeiling, $"allocated {result.Usage.AllocatedBytes} bytes");
        Assert.Empty(bridge.Calls);
    }

    [Fact]
    public async Task OversizedRepeat_MidScript_StopsTheHandlerBeforeItsNextCall()
    {
        const string body = """
on("custom.a", async () => {
  const s = "x".repeat(200_000_000);
  await bot.postSummary({ text: "length " + s.length, stepKey: "after" });
});
""";
        var (runtime, bridge, _) = Kit.Create();

        var result = await runtime.RunAsync(EventScriptCompiler.Compile(Kit.Script(body)), Kit.Event("custom.a", []));

        Assert.Equal(HandlerRunStatus.Failed, result.Status);
        Assert.Contains("String.prototype.repeat", result.Error!.Message, StringComparison.Ordinal);
        Assert.True(result.Usage.AllocatedBytes < AllocationCeiling, $"allocated {result.Usage.AllocatedBytes} bytes");
        Assert.Empty(bridge.Calls);
    }

    [Fact]
    public async Task OversizedRepeat_DuringRegistration_IsRefused()
    {
        var (runtime, _, _) = Kit.Create();
        var script = EventScriptCompiler.Compile(Kit.Script("on(\"custom.a\", async () => {});\nconst s = \"x\".repeat(200_000_000);"));

        var ex = await Assert.ThrowsAsync<EventScriptCompileException>(() => Task.Run(() => runtime.Register(script)).WaitAsync(Prompt));

        Assert.Contains("String.prototype.repeat", ex.Message, StringComparison.Ordinal);
    }

    [Fact]
    public async Task SliceBudget_IsEnforcedWhenTheSliceEnds_EvenOnTheHandlersLastStatement()
    {
        // Each 6 MB string passes the single-allocation guard (8 MiB) and the statement check before the second one sees
        // only the first; together they exceed the slice's budget, and no statement follows them in this slice.
        var (runtime, _, _) = Kit.Create(limits: new EventRuntimeLimits { MemoryBytesPerSlice = 8L * 1024 * 1024 });

        var result = await runtime.RunAsync(
            EventScriptCompiler.Compile(Kit.Script("on(\"custom.a\", async () => { const a = \"x\".repeat(3_000_000); const b = \"y\".repeat(3_000_000); });")),
            Kit.Event("custom.a", []));

        var ex = Assert.IsType<ResourceLimitExceededException>(result.Error);
        Assert.Equal("MemoryPerSlice", ex.Limit);
        Assert.Equal(HandlerRunStatus.Failed, result.Status);
    }

    [Fact]
    public async Task GuardedIntrinsics_KeepTheirStandardBehavior()
    {
        const string body = """
on("custom.a", async () => {
  const probe = {};
  try { "x".repeat(2e8); probe.repeat = "allocated"; } catch (e) { probe.repeat = e instanceof RangeError ? "RangeError" : String(e); }
  const u8 = new Uint8Array([1, 2, 3]);
  probe.instance = u8 instanceof Uint8Array && u8 instanceof Object.getPrototypeOf(Uint8Array);
  probe.ctor = u8.constructor === Uint8Array && Uint8Array.prototype.constructor === Uint8Array;
  probe.isView = ArrayBuffer.isView(u8) && !ArrayBuffer.isView(new ArrayBuffer(8));
  probe.buffer = new ArrayBuffer(8) instanceof ArrayBuffer && new ArrayBuffer(8).byteLength === 8 && u8.buffer instanceof ArrayBuffer;
  class Bytes extends Uint8Array {}
  const sub = new Bytes(4);
  probe.subclass = sub instanceof Bytes && sub instanceof Uint8Array && sub.length === 4;
  probe.from = Uint8Array.from([1, 2]).join("-") + "|" + Uint8Array.of(3, 4).join() + "|" + new Uint8Array(new Set([5, 6])).join();
  probe.map = u8.map((x) => x * 2).join() + "|" + (u8.map((x) => x) instanceof Uint8Array);
  probe.arrayLike = new Int16Array({ length: 2, 0: 7, 1: 8 }).join();
  probe.view = new Uint8Array(new ArrayBuffer(4), 1, 2).length;
  probe.copy = new Float32Array(u8).join();
  const cyclic = [1];
  cyclic.push(cyclic);
  probe.cyclic = cyclic.join();
  probe.joined = [1, null, undefined, "a", [2, 3]].join("-") + "|" + Array.prototype.join.call({ length: 2, 0: "p", 1: "q" }, "+");
  probe.locale = [1, "b"].toLocaleString();
  probe.names = [String.prototype.repeat.name, String.prototype.repeat.length, String.prototype.padStart.length,
    Array.prototype.join.name, Array.prototype.join.length, Uint8Array.name, Uint8Array.length, Uint8Array.BYTES_PER_ELEMENT,
    ArrayBuffer.name, ArrayBuffer.length].join();
  probe.pad = "5".padStart(3, "0") + "|" + "a".padEnd(3) + "|" + "ab".repeat(3) + "|" + "x".padStart(5, "");
  try { Uint8Array(2); probe.noNew = "called"; } catch (e) { probe.noNew = e instanceof TypeError ? "TypeError" : String(e); }
  probe.enumerable = Object.keys(String.prototype).length + Object.keys(Array.prototype).length;
  await bot.postSummary({ text: JSON.stringify(probe), stepKey: "probe" });
});
""";
        var (runtime, bridge, _) = Kit.Create();

        Kit.AssertCompleted(await runtime.RunAsync(EventScriptCompiler.Compile(Kit.Script(body)), Kit.Event("custom.a", [])));

        var probe = JsonNode.Parse(bridge.Single("bot.postSummary").Arguments["text"]!.GetValue<string>())!.AsObject();
        Assert.Equal("RangeError", probe["repeat"]!.GetValue<string>());
        Assert.True(probe["instance"]!.GetValue<bool>());
        Assert.True(probe["ctor"]!.GetValue<bool>());
        Assert.True(probe["isView"]!.GetValue<bool>());
        Assert.True(probe["buffer"]!.GetValue<bool>());
        Assert.True(probe["subclass"]!.GetValue<bool>());
        Assert.Equal("1-2|3,4|5,6", probe["from"]!.GetValue<string>());
        Assert.Equal("2,4,6|true", probe["map"]!.GetValue<string>());
        Assert.Equal("7,8", probe["arrayLike"]!.GetValue<string>());
        Assert.Equal(2, probe["view"]!.GetValue<int>());
        Assert.Equal("1,2,3", probe["copy"]!.GetValue<string>());
        Assert.Equal("1,", probe["cyclic"]!.GetValue<string>());
        Assert.Equal("1---a-2,3|p+q", probe["joined"]!.GetValue<string>());
        Assert.Equal("1,b", probe["locale"]!.GetValue<string>());
        Assert.Equal("repeat,1,1,join,1,Uint8Array,3,1,ArrayBuffer,1", probe["names"]!.GetValue<string>());
        Assert.Equal("005|a  |ababab|x", probe["pad"]!.GetValue<string>());
        Assert.Equal("TypeError", probe["noNew"]!.GetValue<string>());
        Assert.Equal(0, probe["enumerable"]!.GetValue<int>());
    }

    // ---- L3: limits are validated up front ----------------------------------------------------------------------------

    [Theory]
    [InlineData("statements-zero", "MaxStatementsPerSlice")]
    [InlineData("statements-max", "MaxStatementsPerSlice")]
    [InlineData("slices-zero", "MaxSlicesPerRun")]
    [InlineData("regex-zero", "RegexTimeout")]
    [InlineData("regex-infinite", "RegexTimeout")]
    [InlineData("regex-huge", "RegexTimeout")]
    [InlineData("memory-zero", "MemoryBytesPerSlice")]
    [InlineData("allocated-zero", "MaxAllocatedBytes")]
    [InlineData("registration-zero", "MaxRegistrationTime")]
    public void InvalidLimits_AreRefusedWhenTheRuntimeIsCreated(string invalid, string parameter)
    {
        var limits = invalid switch
        {
            "statements-zero" => new EventRuntimeLimits { MaxStatementsPerSlice = 0 },
            "statements-max" => new EventRuntimeLimits { MaxStatementsPerSlice = int.MaxValue },
            "slices-zero" => new EventRuntimeLimits { MaxSlicesPerRun = 0 },
            "regex-zero" => new EventRuntimeLimits { RegexTimeout = TimeSpan.Zero },
            "regex-infinite" => new EventRuntimeLimits { RegexTimeout = Timeout.InfiniteTimeSpan },
            "regex-huge" => new EventRuntimeLimits { RegexTimeout = TimeSpan.MaxValue },
            "memory-zero" => new EventRuntimeLimits { MemoryBytesPerSlice = 0 },
            "allocated-zero" => new EventRuntimeLimits { MaxAllocatedBytes = 0 },
            "registration-zero" => new EventRuntimeLimits { MaxRegistrationTime = TimeSpan.Zero },
            _ => throw new ArgumentOutOfRangeException(nameof(invalid), invalid, null),
        };

        var ex = Assert.Throws<ArgumentOutOfRangeException>(() => Kit.Create(limits: limits));

        Assert.Equal(parameter, ex.ParamName);
    }

    [Fact]
    public void BoundaryLimits_AreAccepted()
    {
        var (runtime, _, _) = Kit.Create(limits: new EventRuntimeLimits
        {
            MaxStatementsPerSlice = int.MaxValue - 1,
            MaxSlicesPerRun = 1,
            RegexTimeout = TimeSpan.FromMilliseconds(1),
            MaxRegistrationTime = TimeSpan.FromMilliseconds(1),
        });

        Assert.Equal(int.MaxValue - 1, runtime.Limits.MaxStatementsPerSlice);
    }
}
