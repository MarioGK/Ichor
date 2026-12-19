using System.Diagnostics;
using System.Text.Json.Nodes;
using Noe.Events.Runtime;
using Xunit.Abstractions;

namespace Noe.Events.Tests.Runtime;

/// <summary>
/// FX-EVSEC3: a promise loop that runs no statement (B1), single native allocations and the last statement of a slice
/// (M1), and up-front validation of the runtime limits (L3). FX-EVSEC4: native loops over an iterator (B1), the string,
/// JSON and byte encodings that build one large result (M1), and timer-sized limits (L2). FX-EVSEC5: native loops that do
/// O(n) work per element (H1), the registration list (H2), ordinary workloads under the default limits (M1), fixed-factor
/// string expansions (M2) and the unmatched tail of a RegExp replace (L3). FX-EVSEC6: generator callbacks (A-H1), the
/// JSON.parse reviver (A-H2), collection adders and long hashed keys (A-H3), Proxy traps (A-H4), per-element conversions
/// and long string or BigInt searches and sorts (A-H5), flat through Array.prototype (B-H1), counted RegExp matches
/// (A-M1), the HTML methods (A-M2), re-entrant and ill-formed registrations (B-L1, B-L3) and the frozen handler context
/// (B-L4).
/// </summary>
public sealed class ResourceGuardTests(ITestOutputHelper output)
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
    [InlineData("const big = \"x\".repeat(10_000_000); const s = big.concat(big);", "String.prototype.concat")]
    [InlineData("const big = \"x\".repeat(10_000_000); const s = \"\".concat(\"a\", big, \"b\", big);", "String.prototype.concat")]
    [InlineData("const big = \"x\".repeat(10_000_000); const s = String.raw({ raw: [big, big] });", "String.raw")]
    [InlineData("const big = \"x\".repeat(9_000_000); const s = String.raw({ raw: [\"\", \"\", \"\"] }, big, big);", "String.raw")]
    [InlineData("const s = \"x\".repeat(1_000_000).replaceAll(\"x\", \"y\".repeat(100));", "String.prototype.replaceAll")]
    [InlineData("const s = \"ab\".repeat(500_000).replaceAll(\"\", \"$`\");", "String.prototype.replaceAll")]
    [InlineData("const big = \"x\".repeat(10_000_000); const s = big.replace(\"x\", \"$'$'\");", "String.prototype.replace")]
    [InlineData("const s = \"x\".repeat(2_000).replace(/x/g, \"y\".repeat(10_000));", "RegExp.prototype[Symbol.replace]")]
    [InlineData("const y = \"y\".repeat(10_000); const s = \"x\".repeat(2_000).replaceAll(/x/g, () => y);", "RegExp.prototype[Symbol.replace]")]
    [InlineData("let a = \"x\".repeat(1_000_000); for (let i = 0; i < 10; i++) { a = [a, a]; } const s = JSON.stringify(a);", "JSON.stringify")]
    [InlineData("let a = { v: \"x\".repeat(1_000_000) }; for (let i = 0; i < 10; i++) { a = { l: a, r: a }; } const s = JSON.stringify(a, null, 2);", "JSON.stringify")]
    [InlineData("const big = \"x\".repeat(1_000_000); let a = { toJSON() { return big; } }; for (let i = 0; i < 10; i++) { a = [a, a]; } const s = JSON.stringify(a);", "JSON.stringify")]
    [InlineData("const big = \"x\".repeat(1_000_000); let a = [big]; for (let i = 0; i < 10; i++) { a = [a, a]; } const s = JSON.stringify(a, (k, v) => v);", "JSON.stringify")]
    [InlineData("const s = new Uint8Array(10_000_000).toHex();", "Uint8Array.prototype.toHex")]
    [InlineData("const s = new Uint8Array(20_000_000).toBase64();", "Uint8Array.prototype.toBase64")]
    [InlineData("const s = new Uint8Array(20_000_000).toBase64({ alphabet: \"base64url\", omitPadding: true });", "Uint8Array.prototype.toBase64")]
    [InlineData("const big = \"x\".repeat(4_000_000); const s = new Intl.ListFormat(\"en\").format([big, big, big, big, big]);", "Intl.ListFormat.prototype.format")]
    [InlineData("const s = \"\\ufdfa\".repeat(1_000_000).normalize(\"NFKD\");", "String.prototype.normalize")]
    [InlineData("const s = \"\\ufb2c\".repeat(6_000_000).normalize();", "String.prototype.normalize")]
    [InlineData("const s = \"\\u0390\".repeat(6_000_000).toUpperCase();", "String.prototype.toUpperCase")]
    [InlineData("const s = \"\\u0130\".repeat(9_000_000).toLowerCase();", "String.prototype.toLowerCase")]
    [InlineData("const s = \"\\u0390\".repeat(6_000_000).toLocaleUpperCase(\"en-US\");", "String.prototype.toLocaleUpperCase")]
    [InlineData("const s = encodeURIComponent(\"\\u20ac\".repeat(2_000_000));", "encodeURIComponent")]
    [InlineData("const s = encodeURI(\"\\u20ac\".repeat(2_000_000));", "encodeURI")]
    [InlineData("const s = escape(\"\\u20ac\".repeat(3_000_000));", "escape")]
    [InlineData("const s = \"\".anchor('\"'.repeat(5_000_000));", "String.prototype.anchor")]
    [InlineData("const s = \"x\".link('\"'.repeat(5_000_000));", "String.prototype.link")]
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
    [InlineData("wall-zero", "MaxWallTime")]
    [InlineData("wall-60-days", "MaxWallTime")]
    [InlineData("registration-60-days", "MaxRegistrationTime")]
    [InlineData("drain-negative", "DrainTimeout")]
    [InlineData("drain-60-days", "DrainTimeout")]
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

            // FX-EVSEC4 L2: a CancelAfter/WaitAsync/Task.Delay timer takes at most uint.MaxValue - 1 ms (about 49.7 days).
            "wall-zero" => new EventRuntimeLimits { MaxWallTime = TimeSpan.Zero },
            "wall-60-days" => new EventRuntimeLimits { MaxWallTime = TimeSpan.FromDays(60) },
            "registration-60-days" => new EventRuntimeLimits { MaxRegistrationTime = TimeSpan.FromDays(60) },
            "drain-negative" => new EventRuntimeLimits { DrainTimeout = TimeSpan.FromMilliseconds(-1) },
            "drain-60-days" => new EventRuntimeLimits { DrainTimeout = TimeSpan.FromDays(60) },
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

    [Fact]
    public async Task TimerLimits_UpToTheLongestTimerDelay_AreAccepted_AndARunStillCompletes()
    {
        // L2: the longest delay every timer the runtime arms takes; ExecuteAsync used to throw from CancelAfter above it.
        var longest = TimeSpan.FromMilliseconds(uint.MaxValue - 1);
        var (runtime, _, _) = Kit.Create(limits: new EventRuntimeLimits { MaxWallTime = longest, MaxRegistrationTime = longest, DrainTimeout = longest });

        Kit.AssertCompleted(await runtime.RunAsync(EventScriptCompiler.Compile(Kit.Script("on(\"custom.a\", async () => {});")), Kit.Event("custom.a", [])));
        Assert.Equal(longest, runtime.Limits.MaxWallTime);
    }

    // ---- FX-EVSEC4 B1: native loops over an iterator --------------------------------------------------------------

    /// <summary>
    /// The iterators of the R-REEVSEC4 reproducers: <c>huge()</c> is an array iterator over a 2^53 − 1 long array-like and
    /// <c>forever(v)</c> an iterator whose <c>next</c> is a bound native that never finishes. Jint steps both natively.
    /// </summary>
    private const string IteratorKit = """
const huge = (kind) => Array.prototype[kind || "keys"].call({ length: 2 ** 53 - 1 });
const forever = (value) => {
  const step = { done: false, value };
  const it = { next: Object.prototype.valueOf.bind(step) };
  it[Symbol.iterator] = Object.prototype.valueOf.bind(it);
  return it;
};
""";

    // The default per-slice memory budget and single allocation limit, a tight statement budget and a short wall clock.
    private static readonly EventRuntimeLimits IterationLimits = new()
    {
        MaxStatementsPerSlice = 1_000_000,
        MaxWallTime = TimeSpan.FromSeconds(2),
        MaxRegistrationTime = TimeSpan.FromSeconds(2),
    };

    private static readonly long IterationAllocationCeiling = 100L * 1024 * 1024;

    // Each stopped loop takes well under a second; a regression loops natively until the 30 s Prompt fails the test.
    private static readonly TimeSpan Stopped = TimeSpan.FromSeconds(10);

    public static TheoryData<string> NativeIterationLoops => new()
    {
        // The reproducers: an array iterator over 2^53 - 1 keys.
        "Promise.race(huge())",
        "Promise.all(huge())",
        "Promise.any(huge())",
        "Promise.allSettled(huge())",
        "Uint8Array.from(huge())",
        "new Uint8Array(huge())",
        "new Float64Array(huge())",
        "new AggregateError(huge(), \"x\")",
        "new Set().union({ size: 1, has: Set.prototype.has.bind(new Set()), keys: Array.prototype.keys.bind({ length: 2 ** 53 - 1 }) })",
        "new Set(huge())",
        "new Map(huge(\"entries\"))",
        "Array.from(huge())",
        "Object.fromEntries(huge(\"entries\"))",
        "[...huge()]",
        "huge().toArray()",
        "huge().reduce((a) => a, 0)",
        "huge().map((x) => x).filter(() => true).toArray()",
        "Math.sumPrecise(huge())",
        "Promise.all(\"x\".repeat(4_000_000))",

        // An iterator whose next is a native: no script runs while Jint steps it.
        "Promise.all(forever(1))",
        "Promise.race(forever(1))",
        "new Set(forever(1))",
        "Array.from(forever(1))",
        "[...forever(1)]",
        "Iterator.from(forever(1)).toArray()",
        "Iterator.from(forever(1)).forEach(Object)",
        "Iterator.from(forever(1)).every(Object)",
        "Iterator.from(forever(1)).reduce(Object.is)",
        "Iterator.from(forever(1)).drop(Infinity).next()",
        "Iterator.from(forever(1)).filter(() => false).next()",
        "Iterator.from(forever(1)).flatMap(() => []).next()",
        "Iterator.concat(forever(1)).toArray()",
        "Iterator.zip([forever(1)]).toArray()",
        "Math.sumPrecise(forever(1))",
        "new Intl.ListFormat(\"en\").format(forever(\"a\"))",
        "new Intl.ListFormat(\"en\").formatToParts(forever(\"a\"))",
        "Object.groupBy(forever(1), Object)",
        "new Uint8Array(forever(1))",
        "Int32Array.from(forever(1), (x) => x)",
        "new AggregateError(forever(1))",
        "new Set([1]).union({ size: 1, has: Object.is, keys: () => forever(2) })",
        "new Set([1]).isSupersetOf({ size: 1, has: Object.is, keys: () => forever(1) })",
        "new Set([1]).isDisjointFrom({ size: 0, has: Object.is, keys: () => forever(2) })",
        "Array.fromAsync(forever(1))",
    };

    [Theory]
    [MemberData(nameof(NativeIterationLoops))]
    public async Task NativeIterationLoop_InAHandler_StopsPromptly_WithinTheMemoryBudget(string expression)
    {
        var (runtime, bridge, _) = Kit.Create(limits: IterationLimits);
        var script = EventScriptCompiler.Compile(Kit.Script(
            "on(\"custom.a\", async () => {\n" + IteratorKit + "const result = " + expression + ";\n"
            + "if (result instanceof Promise) { await result; }\n"
            + "await bot.postSummary({ text: \"not stopped\", stepKey: \"after\" });\n});"));
        runtime.Register(script);

        var watch = Stopwatch.StartNew();
        var result = await Task.Run(() => runtime.ExecuteAsync(script, Request())).WaitAsync(Prompt);
        watch.Stop();

        output.WriteLine($"{watch.ElapsedMilliseconds} ms, {result.Usage.AllocatedBytes / 1024 / 1024} MiB, {result.Usage.Slices} slices: {result.Error?.Message}");
        Assert.Equal(HandlerRunStatus.Failed, result.Status);
        Assert.True(watch.Elapsed < Stopped, $"stopped after {watch.Elapsed}");
        Assert.True(result.Usage.AllocatedBytes < IterationAllocationCeiling, $"allocated {result.Usage.AllocatedBytes} bytes");
        Assert.Empty(bridge.Calls);
    }

    [Theory]
    [MemberData(nameof(NativeIterationLoops))]
    public async Task NativeIterationLoop_DuringRegistration_StopsPromptly_WithinTheMemoryBudget(string expression)
    {
        // Register is what PublishVersionAsync (FromScript) and ScheduleAsync (Match) call synchronously.
        var (runtime, bridge, _) = Kit.Create(limits: IterationLimits);
        var script = EventScriptCompiler.Compile(Kit.Script("on(\"custom.a\", async () => {});\n" + IteratorKit + "const result = " + expression + ";"));

        var watch = Stopwatch.StartNew();
        var (error, allocated) = await Task.Run(() =>
        {
            var before = GC.GetAllocatedBytesForCurrentThread();
            try
            {
                runtime.Register(script);
                return ((Exception?)null, GC.GetAllocatedBytesForCurrentThread() - before);
            }
            catch (Exception ex)
            {
                return (ex, GC.GetAllocatedBytesForCurrentThread() - before);
            }
        }).WaitAsync(Prompt);
        watch.Stop();

        output.WriteLine($"{watch.ElapsedMilliseconds} ms, {allocated / 1024 / 1024} MiB: {error?.GetType().Name}: {error?.Message}");
        Assert.True(error is ResourceLimitExceededException or EventScriptCompileException, $"registration ended with {error}");
        Assert.True(watch.Elapsed < Stopped, $"stopped after {watch.Elapsed}");
        Assert.True(allocated < IterationAllocationCeiling, $"allocated {allocated} bytes");
        Assert.Empty(bridge.Calls);
    }

    [Fact]
    public async Task IterationGuards_KeepTheirStandardBehavior()
    {
        const string body = """
on("custom.a", async () => {
  const probe = {};
  const rejected = async (p) => { try { await p; return "fulfilled"; } catch (e) { return e.constructor.name; } };
  const nonIterable = Promise.all(123);
  probe.allNonIterable = (nonIterable instanceof Promise) + "|" + await rejected(nonIterable) + "|" + await rejected(Promise.race(123))
    + "|" + await rejected(Promise.any(123)) + "|" + await rejected(Promise.allSettled(123));
  probe.all = (await Promise.all([1, Promise.resolve(2)])).join() + "|" + (await Promise.all(new Set([3, 4]))).join() + "|" + (await Promise.all("ab")).join();
  probe.settled = (await Promise.allSettled([Promise.reject(new Error("x")), 1])).map((r) => r.status).join();
  probe.any = await Promise.any([Promise.reject(1), Promise.resolve(2)]) + "|" + await rejected(Promise.any([]));
  probe.race = await Promise.race([new Promise(() => {}), Promise.resolve(3)]);
  class P extends Promise {}
  probe.subclass = P.all([1]) instanceof P;
  let closed = 0;
  const closing = { [Symbol.iterator]() { return { next() { return { done: false, value: 1 }; }, return() { closed++; return {}; } }; } };
  const Throwing = function (executor) { return new Promise(executor); };
  Throwing.resolve = () => { throw new Error("boom"); };
  probe.close = (await Promise.all.call(Throwing, closing).catch((e) => e.message)) + "|" + closed;

  const agg = new AggregateError([new Error("a")], "msg", { cause: 7 });
  probe.aggregate = [agg instanceof AggregateError, agg instanceof Error, Array.isArray(agg.errors), agg.errors.length,
    agg.errors[0].message, agg.message, agg.cause, Object.getPrototypeOf(agg) === AggregateError.prototype,
    AggregateError.prototype.constructor === AggregateError, Object.getPrototypeOf(AggregateError) === Error,
    AggregateError([1]).errors.join(), new AggregateError(new Set([1, 2])).errors.join(), Object.keys(agg).length].join();
  class MyAgg extends AggregateError {}
  probe.aggregateSubclass = new MyAgg([1]) instanceof MyAgg;

  const set = new Set([1, 2]);
  const like = { size: 2, has: (x) => x === 2 || x === 5, keys: () => [2, 5].values() };
  probe.sets = [[...set.union(new Set([2, 3]))].join(), [...set.intersection(new Set([2, 3]))].join(), [...set.difference(new Set([2, 3]))].join(),
    [...set.symmetricDifference(new Set([2, 3]))].join(), set.isSubsetOf(new Set([1, 2, 3])), set.isSupersetOf(new Set([1])),
    set.isDisjointFrom(new Set([3])), [...set.union(like)].join(), [...set.intersection(like)].join(), [...set.difference(like)].join(),
    [...set.symmetricDifference(like)].join(), set.isSubsetOf(like), set.isSupersetOf(like), set.isDisjointFrom(like),
    [...new Set([1]).union(new Map([[2, "x"]]))].join()].join("|");
  const failure = (f) => { try { f(); return "none"; } catch (e) { return e.constructor.name; } };
  probe.setErrors = [failure(() => new Set([1]).union([1])), failure(() => new Set().union({ size: -1, has() {}, keys() {} })),
    failure(() => Set.prototype.union.call({}, new Set())), failure(() => new Set().union({ size: 1, has: 1, keys() {} })),
    failure(() => new Set([1]).union({ size: 1, has() {}, keys: () => 1 }))].join();
  class S extends Set {}
  probe.setResult = (new S([1]).union(new Set([2])) instanceof S) + "|" + (new S([1]).union(new Set([2])) instanceof Set);

  const it = [1, 2, 3];
  probe.helpers = [it.values().map((x) => x * 2).toArray().join(), it.values().filter((x) => x > 1).toArray().join(),
    it.values().take(2).toArray().join(), it.values().drop(1).toArray().join(), it.values().flatMap((x) => [x, x]).toArray().join(),
    it.values().reduce((a, b) => a + b), it.values().some((x) => x === 2), it.values().every((x) => x > 0), it.values().find((x) => x > 1),
    Iterator.prototype.toArray.call({ next() { return { done: true }; } }).length, JSON.stringify(Iterator.zip([[1, 2], [3, 4]]).toArray()),
    Iterator.concat([1], [2]).toArray().join(), failure(() => Iterator.prototype.map.call(1, (x) => x))].join("|");
  let seen = 0;
  it.values().forEach((x) => { seen += x; });
  let returned = 0;
  const counter = { i: 0, next() { return { done: false, value: this.i++ }; }, return() { returned++; return {}; }, __proto__: Iterator.prototype };
  probe.helperClose = [seen, counter.take(2).toArray().join(), returned, counter.find((x) => x === 5), returned].join();

  probe.typed = [Uint8Array.from(new Set([1, 2]), (x) => x * 2).join(), Uint8Array.from({ length: 2, 0: 1, 1: 2 }).join(),
    Uint8Array.from([1, 2], function (x) { return x + this.k; }, { k: 1 }).join(), Int16Array.from("12").join(),
    new Uint8Array([1, 2].values()).join(), new Uint8Array([1, 2]).toLocaleString(), new Float64Array(0).toLocaleString(),
    failure(() => Uint8Array.from.call(Object, [1])), failure(() => Uint8Array.from([1], 1))].join("|");
  class B extends Uint8Array {}
  probe.typedSubclass = B.from([1]) instanceof B;
  probe.bytes = [new Uint8Array([1, 255]).toHex(), new Uint8Array([104, 105]).toBase64(),
    new Uint8Array([251, 255]).toBase64({ alphabet: "base64url", omitPadding: true }), new Uint8Array([251, 255]).toBase64()].join("|");

  probe.arrays = [JSON.stringify([...[1, 2].entries()]), [...Array.prototype.values.call({ length: 1, 0: "z" })].join(),
    failure(() => [].values().next.call({})), Object.keys(Object.getPrototypeOf([].values())).length];
  let sum = 0;
  for (const [i, v] of ["a", "b"].entries()) { sum += i; }
  probe.forOf = sum;
  probe.sumPrecise = Math.sumPrecise([1, 2, 3]) + "|" + Math.sumPrecise([1e20, 1, -1e20]) + "|" + failure(() => Math.sumPrecise(1));
  const lf = new Intl.ListFormat("en", { type: "conjunction" });
  probe.listFormat = [lf.format(["a", "b", "c"]), lf.format(new Set(["x", "y"])), lf.formatToParts(["a", "b"]).length,
    failure(() => lf.format([1])), failure(() => Intl.ListFormat.prototype.format.call({}, []))].join("|");
  probe.names = [Promise.all.name, Promise.all.length, Promise.race.length, AggregateError.name, AggregateError.length,
    Set.prototype.union.name, Set.prototype.union.length, Iterator.prototype.map.name, Iterator.prototype.map.length,
    Uint8Array.from.name, Uint8Array.from.length, [].values().next.name, [].values().next.length, Math.sumPrecise.length,
    Intl.ListFormat.prototype.format.length].join();
  probe.enumerable = Object.keys(Promise).length + Object.keys(Set.prototype).length + Object.keys(Iterator.prototype).length
    + Object.keys(Math).length + Object.keys(AggregateError).length + Object.keys(Uint8Array.prototype).length;
  await bot.postSummary({ text: JSON.stringify(probe), stepKey: "probe" });
});
""";
        var (runtime, bridge, _) = Kit.Create();

        Kit.AssertCompleted(await runtime.RunAsync(EventScriptCompiler.Compile(Kit.Script(body)), Kit.Event("custom.a", [])));

        var probe = JsonNode.Parse(bridge.Single("bot.postSummary").Arguments["text"]!.GetValue<string>())!.AsObject();
        Assert.Equal("true|TypeError|TypeError|TypeError|TypeError", probe["allNonIterable"]!.GetValue<string>());
        Assert.Equal("1,2|3,4|a,b", probe["all"]!.GetValue<string>());
        Assert.Equal("rejected,fulfilled", probe["settled"]!.GetValue<string>());
        Assert.Equal("2|AggregateError", probe["any"]!.GetValue<string>());
        Assert.Equal(3, probe["race"]!.GetValue<int>());
        Assert.True(probe["subclass"]!.GetValue<bool>());
        Assert.Equal("boom|1", probe["close"]!.GetValue<string>());
        Assert.Equal("true,true,true,1,a,msg,7,true,true,true,1,1,2,0", probe["aggregate"]!.GetValue<string>());
        Assert.True(probe["aggregateSubclass"]!.GetValue<bool>());
        Assert.Equal("1,2,3|2|1|1,3|true|true|true|1,2,5|2|1|1,5|false|false|false|1,2", probe["sets"]!.GetValue<string>());
        Assert.Equal("TypeError,RangeError,TypeError,TypeError,TypeError", probe["setErrors"]!.GetValue<string>());
        Assert.Equal("false|true", probe["setResult"]!.GetValue<string>());
        Assert.Equal("2,4,6|2,3|1,2|2,3|1,1,2,2,3,3|6|true|true|2|0|[[1,3],[2,4]]|1,2|TypeError", probe["helpers"]!.GetValue<string>());
        Assert.Equal("6,0,1,1,5,2", probe["helperClose"]!.GetValue<string>());
        Assert.Equal("2,4|1,2|2,3|1,2|1,2|1,2||TypeError|TypeError", probe["typed"]!.GetValue<string>());
        Assert.True(probe["typedSubclass"]!.GetValue<bool>());
        Assert.Equal("01ff|aGk=|-_8|+/8=", probe["bytes"]!.GetValue<string>());
        Assert.Equal("[\"[[0,1],[1,2]]\",\"z\",\"TypeError\",0]", probe["arrays"]!.ToJsonString());
        Assert.Equal(1, probe["forOf"]!.GetValue<int>());
        Assert.Equal("6|1|TypeError", probe["sumPrecise"]!.GetValue<string>());
        Assert.Equal("a, b, and c|x and y|3|TypeError|TypeError", probe["listFormat"]!.GetValue<string>());
        Assert.Equal("all,1,1,AggregateError,2,union,1,map,1,from,1,next,0,1,1", probe["names"]!.GetValue<string>());
        Assert.Equal(0, probe["enumerable"]!.GetValue<int>());
    }

    [Fact]
    public async Task StringGuards_KeepTheirStandardBehavior()
    {
        const string body = """
on("custom.a", async () => {
  const failure = (f) => { try { f(); return "none"; } catch (e) { return e.constructor.name; } };
  const probe = {
    concat: "a".concat(1, null, undefined, [2, 3]) + "|" + "".concat() + "|" + String.prototype.concat.call(5, 6),
    raw: [String.raw`a\n${1}b` === "a\\n1b", String.raw({ raw: ["x", "y", "z"] }, 1), String.raw({ raw: { length: 0 } }),
      String.raw({ raw: "abc" }, "-", "+"), failure(() => String.raw({}))].join("|"),
    stringReplace: ["aXbX".replaceAll("X", "[$&]"), "abc".replace("b", "$`|$'"), "abc".replace("b", "$$"), "abc".replace("b", "$"),
      "abc".replace("b", "$1"), "aaa".replaceAll("", "-"), "abc".replace("", "_"), "".replaceAll("", "x"),
      "abc".replaceAll("b", (m, i, s) => m.toUpperCase() + i + s.length), "xyx".replaceAll("x", "$'"), "xyx".replaceAll("x", "$`"),
      "abc".replace("d", "$&$&"), "a1b".replace(1, "$&$&"), String.prototype.replace.call(123, 2, "$&$&"),
      "x".replace({ [Symbol.replace](s, r) { return s + r; } }, "y"), failure(() => "a".replaceAll(/a/, "b")),
      failure(() => String.prototype.replace.call(null, "a", "b"))].join("|"),
    regExpReplace: ["2026-12-18".replace(/(\d+)-(\d+)-(?<d>\d+)/, "$<d>/$2/$1"), "abc".replace(/b/g, "$0"), "abc".replace(/(b)/, "$01$11"),
      "abc".replace(/(b)/, "$2"), "abc".replace(/(?<x>b)/, "[$<x>][$<y>]"), "abc".replace(/b/, "[$<x>]"), "aaa".replace(/a/g, (m, i) => i),
      "a-b-c".replaceAll(/-/g, "$`"), "aaa".replace(/(?:)/g, "-"), "\ud83d\ude00".replace(/(?:)/gu, "-"), "abc".replace(/b/, "$'$`$&$$"),
      "AbAb".replace(/a/gi, "x"), "AbAb".replace(/a/giy, "x"), "abab".replace(/a/y, "x"), "a.b".replace(/./gs, "*"),
      "aaaa".replace(/(a)(?=(a))/g, "[$2]"), "abcabc".replace(/(?<first>a)|(?<second>b)/g, "<$<first>|$<second>>"),
      "test".replace(/(?<n>t)/g, (...args) => typeof args[args.length - 1]), "test".replace(/t/g, (...args) => args.length)].join("|"),
    lastIndex: (() => { const g = /a/g, y = /a/y, n = /a/; g.lastIndex = 5; y.lastIndex = 1; n.lastIndex = 2;
      return ["aaa".replace(g, "b") + g.lastIndex, "aaa".replace(y, "b") + y.lastIndex, "aaa".replace(n, "b") + n.lastIndex].join(); })(),
    customExec: (() => { class R extends RegExp { exec() { return null; } } const own = /a/g; own.exec = () => null;
      return "aaa".replace(new R("a", "g"), "b") + "|" + "aaa".replace(own, "b"); })(),
    names: [String.raw.name, String.raw.length, "".concat.name, "".concat.length, "".replace.length, "".replaceAll.name, "".replaceAll.length,
      RegExp.prototype[Symbol.replace].name, RegExp.prototype[Symbol.replace].length].join(),
    enumerable: Object.keys(String).length + Object.keys(String.prototype).length + Object.keys(RegExp.prototype).length,
  };
  await bot.postSummary({ text: JSON.stringify(probe), stepKey: "probe" });
});
""";
        var (runtime, bridge, _) = Kit.Create();

        Kit.AssertCompleted(await runtime.RunAsync(EventScriptCompiler.Compile(Kit.Script(body)), Kit.Event("custom.a", [])));

        var probe = JsonNode.Parse(bridge.Single("bot.postSummary").Arguments["text"]!.GetValue<string>())!.AsObject();
        Assert.Equal("a1nullundefined2,3||56", probe["concat"]!.GetValue<string>());
        Assert.Equal("true|x1yz||a-b+c|TypeError", probe["raw"]!.GetValue<string>());
        Assert.Equal("a[X]b[X]|aa|cc|a$c|a$c|a$1c|-a-a-a-|_abc|x|aB13c|yxy|yxy|abc|a11b|1223|xy|TypeError|TypeError", probe["stringReplace"]!.GetValue<string>());
        Assert.Equal(
            "18/12/2026|a$0c|abb1c|a$2c|a[b][]c|a[$<x>]c|012|aaba-bc|-a-a-a-|-\U0001F600-|acab$c|xbxb|xbAb|xbab|***|[a][a][a]a|<a|><|b>c<a|><|b>c|objectesobject|3es3",
            probe["regExpReplace"]!.GetValue<string>());
        Assert.Equal("bbb0,aba2,baa2", probe["lastIndex"]!.GetValue<string>());
        Assert.Equal("aaa|aaa", probe["customExec"]!.GetValue<string>());
        Assert.Equal("raw,1,concat,1,2,replaceAll,2,[Symbol.replace],2", probe["names"]!.GetValue<string>());
        Assert.Equal(0, probe["enumerable"]!.GetValue<int>());
    }

    [Fact]
    public async Task JsonStringify_KeepsItsStandardOutput()
    {
        const string body = """
on("custom.a", async () => {
  const failure = (f) => { try { f(); return "none"; } catch (e) { return e.constructor.name; } };
  const cyclic = {};
  cyclic.self = cyclic;
  const cyclicArray = [];
  cyclicArray.push([cyclicArray]);
  let deep = [];
  for (let i = 0; i < 3000; i++) deep = [deep];
  let deeper = {};
  for (let i = 0; i < 12000; i++) deeper = { d: deeper };
  const shared = { s: "x" };
  class C { constructor() { this.x = 1; } }
  const withPrototypeToJson = (() => { Object.prototype.toJSON = function () { return "P"; }; try { return JSON.stringify({ a: [1] }); } finally { delete Object.prototype.toJSON; } })();
  const withArrayToJson = (() => { Array.prototype.toJSON = function () { return "A"; }; try { return JSON.stringify({ a: [1] }); } finally { delete Array.prototype.toJSON; } })();
  const probe = {
    indented: JSON.stringify({ a: [1, { b: 2 }], c: "x" }, null, 2),
    propertyList: JSON.stringify({ a: 1, b: 2, c: 3, 1: "one" }, ["c", "a", 1, "c"]) + JSON.stringify({ a: { a: 1, b: 2 }, b: 3 }, ["a"]),
    replacer: JSON.stringify({ a: 1, b: "x", c: [2] }, function (k, v) { return typeof v === "number" ? v * 10 : v; })
      + JSON.stringify({ a: { b: 1 } }, function (k, v) { return k === "b" ? this.b + 1 : v; })
      + JSON.stringify(5, function (k, v) { return k === "" && Object.keys(this).length === 1 ? v + 1 : "bad"; }),
    replacerIndented: JSON.stringify({ a: [1, 2] }, function (k, v) { return Array.isArray(v) ? v.length : v; }, 1),
    toJson: JSON.stringify({ d: new Date(0), t: { toJSON(key) { return "key:" + key; } } }) + withPrototypeToJson + withArrayToJson,
    // The TypeScript transpiler rewrites `new Number(…)` and friends: Object(…) makes the same wrappers.
    wrappers: JSON.stringify([Object(1), Object("s"), Object(false)]),
    skipped: JSON.stringify({ a: undefined, b() {}, c: Symbol("s"), d: 1 }) + JSON.stringify([undefined, function () {}, Symbol("s")]),
    topLevel: [JSON.stringify(undefined), JSON.stringify(() => 1), JSON.stringify(Symbol())].map((x) => typeof x).join()
      + "|" + JSON.stringify("x") + JSON.stringify(1) + JSON.stringify(null) + JSON.stringify(true),
    numbers: JSON.stringify([NaN, Infinity, -0, 1e21, null, 0.1, 1e-7, -2.5, 123456789012345680000]),
    errors: [failure(() => JSON.stringify(cyclic)), failure(() => JSON.stringify(cyclicArray)), failure(() => JSON.stringify({ n: 1n }))].join(),
    spaces: [JSON.stringify([1, [2]], null, "\t"), JSON.stringify({ a: 1 }, null, 20), JSON.stringify({ a: 1 }, null, "abcdefghijklmn"),
      JSON.stringify({ a: 1 }, null, Object(2)), JSON.stringify({ a: 1 }, null, 0), JSON.stringify({ a: 1 }, null, Object("--")),
      JSON.stringify({ a: [], b: {} }, null, 1)],
    escapes: JSON.stringify("q\"\\\n\u0001\ud800") === '"q\\"\\\\\\n\\u0001\\ud800"' && JSON.stringify("\ud83d\ude00\u2028") === '"\ud83d\ude00\u2028"',
    order: JSON.stringify({ b: 1, 2: "two", a: 2, 1: "one" }),
    exotic: JSON.stringify(new Map([[1, 2]])) + JSON.stringify(new Set([1])) + JSON.stringify([1, , 3])
      + JSON.stringify([new C(), new Error("e"), /re/g, new Uint8Array([1, 2])]),
    rawJson: JSON.stringify({ n: JSON.rawJSON("1e1000"), a: [JSON.rawJSON('"x"')] }),
    properties: JSON.stringify(Object.defineProperty({ a: 1, [Symbol("s")]: 2 }, "h", { value: 3, enumerable: false }))
      + JSON.stringify({ get g() { return 4; } }) + JSON.stringify(Object.create({ inherited: 1 }, { own: { value: 2, enumerable: true } }))
      + JSON.stringify(Object.assign(Object.create(null), { n: 1 })),
    proxies: JSON.stringify(new Proxy({ a: 1 }, { get(t, k) { return k === "a" ? 9 : t[k]; } })) + JSON.stringify(new Proxy([1, 2], {})),
    deep: JSON.stringify(deep).length + "|" + JSON.stringify(deeper).length,
    shared: JSON.stringify([shared, shared, { a: shared }]),
    names: JSON.stringify.name + "," + JSON.stringify.length + "," + Object.keys(JSON).length,
  };
  await bot.postSummary({ text: JSON.stringify(probe), stepKey: "probe" });
});
""";

        // Past the host's depth the prelude serializes the 12,000 levels itself, one metered statement per value.
        var (runtime, bridge, _) = Kit.Create(limits: new EventRuntimeLimits { MemoryBytesPerSlice = 256L * 1024 * 1024 });

        Kit.AssertCompleted(await runtime.RunAsync(EventScriptCompiler.Compile(Kit.Script(body)), Kit.Event("custom.a", [])));

        var probe = JsonNode.Parse(bridge.Single("bot.postSummary").Arguments["text"]!.GetValue<string>())!.AsObject();
        Assert.Equal("{\n  \"a\": [\n    1,\n    {\n      \"b\": 2\n    }\n  ],\n  \"c\": \"x\"\n}", probe["indented"]!.GetValue<string>());
        Assert.Equal("{\"c\":3,\"a\":1,\"1\":\"one\"}{\"a\":{\"a\":1}}", probe["propertyList"]!.GetValue<string>());
        Assert.Equal("{\"a\":10,\"b\":\"x\",\"c\":[20]}{\"a\":{\"b\":2}}6", probe["replacer"]!.GetValue<string>());
        Assert.Equal("{\n \"a\": 2\n}", probe["replacerIndented"]!.GetValue<string>());
        Assert.Equal("{\"d\":\"1970-01-01T00:00:00.000Z\",\"t\":\"key:t\"}\"P\"{\"a\":\"A\"}", probe["toJson"]!.GetValue<string>());
        Assert.Equal("[1,\"s\",false]", probe["wrappers"]!.GetValue<string>());
        Assert.Equal("{\"d\":1}[null,null,null]", probe["skipped"]!.GetValue<string>());
        Assert.Equal("undefined,undefined,undefined|\"x\"1nulltrue", probe["topLevel"]!.GetValue<string>());
        Assert.Equal("[null,null,0,1e+21,null,0.1,1e-7,-2.5,123456789012345680000]", probe["numbers"]!.GetValue<string>());
        Assert.Equal("TypeError,TypeError,TypeError", probe["errors"]!.GetValue<string>());
        Assert.Equal(
            ["[\n\t1,\n\t[\n\t\t2\n\t]\n]", "{\n          \"a\": 1\n}", "{\nabcdefghij\"a\": 1\n}", "{\n  \"a\": 1\n}", "{\"a\":1}", "{\n--\"a\": 1\n}", "{\n \"a\": [],\n \"b\": {}\n}"],
            probe["spaces"]!.AsArray().Select(node => node!.GetValue<string>()));
        Assert.True(probe["escapes"]!.GetValue<bool>());
        Assert.Equal("{\"1\":\"one\",\"2\":\"two\",\"b\":1,\"a\":2}", probe["order"]!.GetValue<string>());
        Assert.Equal("{}{}[1,null,3][{\"x\":1},{},{},{\"0\":1,\"1\":2}]", probe["exotic"]!.GetValue<string>());
        Assert.Equal("{\"n\":1e1000,\"a\":[\"x\"]}", probe["rawJson"]!.GetValue<string>());
        Assert.Equal("{\"a\":1}{\"g\":4}{\"own\":2}{\"n\":1}", probe["properties"]!.GetValue<string>());
        Assert.Equal("{\"a\":9}[1,2]", probe["proxies"]!.GetValue<string>());
        Assert.Equal("6002|72002", probe["deep"]!.GetValue<string>());
        Assert.Equal("[{\"s\":\"x\"},{\"s\":\"x\"},{\"a\":{\"s\":\"x\"}}]", probe["shared"]!.GetValue<string>());
        Assert.Equal("stringify,3,0", probe["names"]!.GetValue<string>());
    }

    // ---- FX-EVSEC5 H1: per-element native work ------------------------------------------------------------------------

    /// <summary>
    /// Every callback call does O(n) native work that runs no statement and no check of its own: <c>copyBig</c> trims
    /// <c>padded</c> (two 400 KB copies) and <c>nanOfBig</c> converts it to a number (the same copies, then a falsy NaN,
    /// so <c>some</c> and <c>find</c> go on). A native loop that calls such a callback per element allocates gigabytes
    /// between two of its 10,000-element checks. <c>digits</c> converts to 65, through the same O(n) copies.
    /// </summary>
    private const string PerElementKit = """
const padded = " " + "x".repeat(200_000) + " ";
const copyBig = String.prototype.trim.bind(padded);
const nanOfBig = Number.bind(null, padded);
const digits = " " + "0".repeat(200_000) + "65 ";
""";

    public static TheoryData<string> PerElementNativeWork => new()
    {
        // Array and %TypedArray% callback methods, Map/Set forEach and groupBy with a bound native callback. (toSorted's
        // comparer, groupBy and Array.from over an array already ran a check per element: kept to show they still do.)
        "Array(2_000).fill(0).map(copyBig)",
        "Array(2_000).fill(0).forEach(copyBig)",
        "Array(2_000).fill(0).filter(copyBig)",
        "Array(2_000).fill(0).every(copyBig)",
        "Array(2_000).fill(0).some(nanOfBig)",
        "Array(2_000).fill(0).find(nanOfBig)",
        "Array(2_000).fill(0).findLastIndex(nanOfBig)",
        "Array(2_000).fill(0).flatMap(copyBig)",
        "Array(2_000).fill(0).reduce(copyBig, 0)",
        "Array(2_000).fill(0).reduceRight(copyBig, 0)",
        "Array(2_000).fill(0).toSorted(copyBig)",
        "Array.from(Array(2_000).fill(0), copyBig)",
        "Uint8Array.from(Array(2_000).fill(0), copyBig)",
        "new Uint8Array(2_000).forEach(copyBig)",
        "new Uint8Array(2_000).every(copyBig)",
        "new Uint8Array(2_000).some(nanOfBig)",
        "new Uint8Array(2_000).map(copyBig)",
        "new Uint8Array(2_000).reduce(copyBig, 0)",
        "new Uint8Array(2_000).sort(copyBig)",
        "new Map(Array.from({ length: 2_000 }, (_, i) => [i, 0])).forEach(copyBig)",
        "new Set(Array.from({ length: 2_000 }, (_, i) => i)).forEach(copyBig)",
        "Map.groupBy(Array(2_000).fill(0), copyBig)",
        "Object.groupBy(Array(2_000).fill(0), copyBig)",

        // RegExp methods whose native loop copies an O(n) capture per match, or materializes every match first.
        "new Set(\"a\".repeat(20_000).matchAll(/(?=(a*))/g))",
        "[...\"a\".repeat(20_000).matchAll(/(?=(a*))/g)]",
        "\"a\".repeat(20_000).split(/(?=(a*))/)",
        "\"a\".repeat(20_000).split(/(?=(a*))/u)",
        "\"a\".repeat(20_000).match(/(?=(a*))/gu)",
        "\"a\".repeat(2_000_000).match(/(?:)/g)",
        "\"a\".repeat(20_000).replace(/(?=(a*))/gu, \"\")",

        // flat over a DAG of shared arrays: 2^24 visits of the same empty array.
        "(() => { let a = []; for (let i = 0; i < 24; i++) { a = [a, a]; } return a.flat(Infinity); })()",

        // FX-EVSEC6 A-H1: a generator callback binds its parameters and runs no statement; each generator object the map
        // returns is then converted by the replaced valueOf.
        "(() => { Object.prototype.valueOf = copyBig; return new Uint8Array(2_000).map(function* () {}); })()",

        // A-H2: a native JSON.parse reviver, called once per parsed value.
        "JSON.parse(\"[\" + \"0,\".repeat(2_000) + \"0]\", copyBig)",

        // A-H3: a replaced adder, called by the constructor once per value.
        "(() => { Set.prototype.add = copyBig; return new Set(\"x\".repeat(3_000)); })()",
        "(() => { const m = new Map(Array.from({ length: 3_000 }, (_, i) => [i, 0])); Map.prototype.set = copyBig; return new Map(m); })()",
        "(() => { const s = new Set(Array.from({ length: 3_000 }, () => ({}))); WeakSet.prototype.add = copyBig; return new WeakSet(s); })()",
        "(() => { const s = new Set(Array.from({ length: 3_000 }, () => [{}, 0])); WeakMap.prototype.set = copyBig; return new WeakMap(s); })()",

        // A-H4: a native Proxy trap, called by a native loop over the proxy once per element.
        "Array.prototype.indexOf.call(new Proxy(Array(3_000), { has: copyBig }), 1)",

        // A-H5: natives that convert every argument or element (a long numeric string, or an object with a native valueOf).
        "Math.max(...Array(3_000).fill(digits))",
        "Math.min(...Array(3_000).fill(digits))",
        "Math.hypot(...Array(3_000).fill(digits))",
        "String.fromCharCode(...Array(3_000).fill(digits))",
        "String.fromCodePoint(...Array(3_000).fill(digits))",
        "new Float64Array(Array(3_000).fill(digits))",
        "new Float64Array(Array(3_000).fill({ valueOf: Number.bind(null, digits) }))",
        "Float64Array.from(Array(3_000).fill(digits))",
        "Uint8Array.from(Object.assign({ length: 3_000 }, Array(3_000).fill(digits)))",
        "BigInt64Array.from(Array(3_000).fill(digits))",
        "Float64Array.of(...Array(3_000).fill(digits))",
        "new Float64Array(3_000).set(Array(3_000).fill(digits))",

        // RegExp matches stay native when the host counted that they fit (A-M1), never when a quantified capture sits in a
        // lookahead: .NET keeps one capture per iteration for every match, O(n^2) in all.
        "\"a\".repeat(20_000).match(/(?=(a)*)/g)",
        "\"a\".repeat(20_000).match(/(?=(a)*)/gy)",
        "\"a\".repeat(20_000).split(/(?=(a)*)/)",

        // B-H1: flat of a DAG that reaches Array.prototype, an array the host used to count as a leaf.
        "(() => { let d = []; for (let i = 0; i < 20; i++) { d = [d, d]; } Array.prototype.push(d); let a = Array.prototype; for (let i = 0; i < 10; i++) { a = [a, a]; } return a.flat(Infinity); })()",

        // R-REEVSEC6A H-1: WeakSet/WeakMap custom O(n) native iterator.next must be metered.
        "(() => { const big = Array(200_000).fill(0); big.value = {}; return new WeakSet({ [Symbol.iterator]() { return { next: Array.prototype.reverse.bind(big) }; } }); })()",

        // R-REEVSEC6B H1/H3: TOCTOU via set offset valueOf and slow regex match/split.
        "(() => { const arr = Array(3_000).fill(0); return new Float64Array(3_000).set(arr, { valueOf() { arr.fill(digits); return 0; } }); })()",
        "('a'.repeat(200) + 'b'.repeat(2_000_000)).match(/a(?:(?:a|b|ab)*?d)?/g)",
        "('a'.repeat(200) + 'b'.repeat(2_000_000)).split(/a(?:(?:a|b|ab)*?d)?/)",
        // R-REEVSEC7 H-1: 64 cheap matches followed by 191 slow matches must still trip the per-match deadline.
        "('x'.repeat(64) + 'a'.repeat(191) + 'b'.repeat(2_000_000)).match(/a(?:(?:a|b|ab)*?d)?|x/g)",
        "('x'.repeat(64) + 'a'.repeat(191) + 'b'.repeat(2_000_000)).split(/a(?:(?:a|b|ab)*?d)?|x/)",
    };

    [Theory]
    [MemberData(nameof(PerElementNativeWork))]
    public async Task PerElementNativeWork_InAHandler_StopsPromptly_WithinTheMemoryBudget(string expression)
    {
        var (runtime, bridge, _) = Kit.Create(limits: IterationLimits);
        var script = EventScriptCompiler.Compile(Kit.Script(
            "on(\"custom.a\", async () => {\n" + PerElementKit + "const result = " + expression + ";\n"
            + "await bot.postSummary({ text: \"not stopped\", stepKey: \"after\" });\n});"));
        runtime.Register(script);

        var watch = Stopwatch.StartNew();
        var result = await Task.Run(() => runtime.ExecuteAsync(script, Request())).WaitAsync(Prompt);
        watch.Stop();

        output.WriteLine($"{watch.ElapsedMilliseconds} ms, {result.Usage.AllocatedBytes / 1024 / 1024} MiB, {result.Usage.Slices} slices: {result.Error?.Message}");
        Assert.Equal(HandlerRunStatus.Failed, result.Status);
        Assert.True(
            result.Error is ResourceLimitExceededException || result.Error!.Message.Contains("RangeError", StringComparison.Ordinal),
            $"stopped by {result.Error}");
        Assert.True(watch.Elapsed < Stopped, $"stopped after {watch.Elapsed}");
        Assert.True(result.Usage.AllocatedBytes < IterationAllocationCeiling, $"allocated {result.Usage.AllocatedBytes} bytes");
        Assert.Empty(bridge.Calls);
    }

    [Fact]
    public async Task PerElementGuards_KeepTheirStandardBehavior()
    {
        const string body = """
on("custom.a", async () => {
const failure = (f) => { try { f(); return "none"; } catch (e) { return e.constructor.name; } };
const j = (v) => JSON.stringify(v);
const probe = {
  split: [j("a1b2c3".split(/(\d)/)), j("a1b2c3".split(/(\d)/, 3)), j("abc".split(/(?:)/u)), j("\ud83d\ude00x".split(/(?:)/u)),
    j("\ud83d\ude00x".split(/(?:)/)), j("aaa".split(/a*?/)), j("test".split(/(?=s)/)), j("a-b_c".split(/(-)|(_)/)), j("".split(/(?:)/)),
    j("xAyBz".split(/([ab])/i)), j("A\u212Ab".split(/k/i)), j("a1b2".split(/(\d)/, { valueOf() { return 2; } })),
    j((() => { class R extends RegExp {} return "a1b2".split(new R("(\\d)", "u")); })())].join("|"),
  match: [j("aaa".match(/(?=(a*))/g)), j("aaa".match(/(?=(a*))/gu)), j("\ud83d\ude00".match(/(?:)/gu)), j("aAa".match(/a/giy)),
    j("xaa".match(/a/gy)), j("A\u212A".match(/(k)/gi)), j("abc".match(/x/g))].join("|"),
  matchAll: [j([..."a1b2".matchAll(/(\d)/g)].map((m) => [m[0], m[1], m.index])), j(Array.from("aaa".matchAll(/(?=(a*))/gu), (m) => m[1])),
    (() => { const it = "ab".matchAll(/./g); return [Object.prototype.toString.call(it), it[Symbol.iterator]() === it, it.next().value[0], it.next().value[0], it.next().done].join(); })(),
    failure(() => "ab".matchAll(/./)), failure(() => Object.getPrototypeOf("a".matchAll(/a/g)).next.call({}))].join("|"),
  replace: ["aaa".replace(/a/gy, "b"), "xaa".replace(/a/gy, "b"), "aaa".replace(/(?=(a*))/gu, "|"), "a1b2".replace(/(\d)/gu, "[$1$`$']"),
    "aaa".replace(/(?=(a*))/g, (m, c, p) => c.length + ":" + p), "A\u212Ab".replace(/(k)/gi, "[$1]"), "abc".replace(/b/gu, function () { return arguments.length; }),
    "abc".replace(/(?<x>b)/gu, function () { return typeof arguments[arguments.length - 1]; }), "abc".replace(/(b)/g, function () { return this === undefined; })].join("|"),
  callbacks: [j([1, , 3].map(String)), j([1, 2, 3].map(function (x) { return this.k + x; }, { k: 10 })), j(["1", "2", "3"].map(parseInt)),
    j([1, 2].map(Array.of)), j([1, , 3].reduce((a, b) => a + b)), j([1, 2, 3].reduce(Math.max)), failure(() => [].reduce(Math.max)), j([].reduce(Math.max, 7)),
    j([0, 1, ""].filter(Boolean)), failure(() => [1].map(5)), j([[1], [2, [3]]].flatMap(Array.of)), j([3, 1, 2].sort()), j([2, 1, 3].toSorted(Math.max)),
    j(Array.from([1, , 3])), j(Array.from([1, 2], String)), j(Array.from({ length: 2 }, Math.max)), j(Array.from([1, 2], function (x) { return this.k + x; }, { k: 1 })),
    (() => { class A extends Array {} const x = A.from([1, 2]); return x instanceof A && x.length === 2; })(),
    Uint8Array.from([1, 4], Math.sqrt).join(), new Uint8Array([3, 1, 2]).sort(Math.min).join(), j(Object.groupBy([1, -2, 3], Math.sign)),
    (() => { const o = []; new Map([[1, "a"]]).forEach(Array.prototype.push.bind(o)); return j(o); })()].join("|"),
  flat: [j([1, [2, [3, [4]]]].flat()), j([1, [2, [3, [4]]]].flat(Infinity)), j([1, , [2, , 3]].flat()), j([[1]].flat(-1)),
    j(Array.prototype.flat.call({ length: 2, 0: [1], 1: 2 })), failure(() => Array.prototype.flat.call(null)),
    j(Array.prototype.flat.call([new Proxy([1, [2]], {}), 3], 2)),
    (() => { class A extends Array {} const f = A.of([1], [2]).flat(); return f instanceof A && f.length === 2; })(),
    (() => { let a = []; for (let i = 0; i < 12; i++) a = [a, a]; return a.flat(Infinity).length; })()].join("|"),
  expansions: ["\u01c4".normalize("NFKD"), failure(() => "x".normalize("bad")), String.prototype.normalize.call(12), "\u00df".toUpperCase(),
    "\u0130".toLowerCase().length, "i".toLocaleUpperCase("en-US"), encodeURIComponent("a b\u20ac"), encodeURI("/a b"), escape("a b\u20ac"),
    failure(() => encodeURIComponent("\ud800"))].join("|"),
  names: [RegExp.prototype[Symbol.split].name, RegExp.prototype[Symbol.split].length, RegExp.prototype[Symbol.match].name,
    RegExp.prototype[Symbol.matchAll].name, RegExp.prototype[Symbol.matchAll].length, Array.prototype.map.name, Array.prototype.map.length,
    Array.prototype.reduce.length, Array.prototype.sort.length, Array.prototype.flat.length, Array.from.name, Array.from.length,
    String.prototype.normalize.length, String.prototype.toLocaleUpperCase.length, encodeURIComponent.name, encodeURIComponent.length, escape.length].join(),
  enumerable: Object.keys(Array.prototype).length + Object.keys(RegExp.prototype).length + Object.keys(String.prototype).length + Object.keys(globalThis).filter((k) => /^(encode|escape)/.test(k)).length,
};
  await bot.postSummary({ text: JSON.stringify(probe), stepKey: "probe" });
});
""";
        var (runtime, bridge, _) = Kit.Create();

        Kit.AssertCompleted(await runtime.RunAsync(EventScriptCompiler.Compile(Kit.Script(body)), Kit.Event("custom.a", [])));

        // The expected values are what unguarded Jint returns for the same expressions.
        var probe = JsonNode.Parse(bridge.Single("bot.postSummary").Arguments["text"]!.GetValue<string>())!.AsObject();
        Assert.Equal("[\"a\",\"1\",\"b\",\"2\",\"c\",\"3\",\"\"]|[\"a\",\"1\",\"b\"]|[\"a\",\"b\",\"c\"]|[\"\ud83d\ude00\",\"x\"]|[\"\\ud83d\",\"\\ude00\",\"x\"]|[\"a\",\"a\",\"a\"]|[\"te\",\"st\"]|[\"a\",\"-\",null,\"b\",null,\"_\",\"c\"]|[]|[\"x\",\"A\",\"y\",\"B\",\"z\"]|[\"A\u212ab\"]|[\"a\",\"1\"]|[\"a\",\"1\",\"b\",\"2\",\"\"]", probe["split"]!.GetValue<string>());
        Assert.Equal("[\"\",\"\",\"\",\"\"]|[\"\",\"\",\"\",\"\"]|[\"\",\"\"]|[\"a\",\"A\",\"a\"]|null|null|null", probe["match"]!.GetValue<string>());
        Assert.Equal("[[\"1\",\"1\",1],[\"2\",\"2\",3]]|[\"aaa\",\"aa\",\"a\",\"\"]|[object RegExp String Iterator],true,a,b,true|TypeError|TypeError", probe["matchAll"]!.GetValue<string>());
        Assert.Equal("bbb|xaa||a|a|a||a[1ab2]b[2a1b]|3:0a2:1a1:2a0:3|A\u212ab|a3c|aobjectc|atruec", probe["replace"]!.GetValue<string>());
        Assert.Equal("[\"1\",null,\"3\"]|[11,12,13]|[1,null,null]|[[1,0,[1,2]],[2,1,[1,2]]]|4|null|TypeError|7|[1]|TypeError|[[1],0,[[1],[2,[3]]],[2,[3]],1,[[1],[2,[3]]]]|[1,2,3]|[3,1,2]|[1,null,3]|[\"1\",\"2\"]|[null,null]|[2,3]|true|1,2|2,1,3|{\"1\":[1,3],\"-1\":[-2]}|[\"a\",1,{}]", probe["callbacks"]!.GetValue<string>());
        Assert.Equal("[1,2,[3,[4]]]|[1,2,3,4]|[1,2,3]|[[1]]|[1,2]|TypeError|[1,2,3]|true|0", probe["flat"]!.GetValue<string>());
        Assert.Equal("DZ\u030c|RangeError|12|SS|2|I|a%20b%E2%82%AC|/a%20b|a%20b%u20AC|URIError", probe["expansions"]!.GetValue<string>());
        Assert.Equal("[Symbol.split],2,[Symbol.match],[Symbol.matchAll],1,map,1,1,1,0,from,1,0,0,encodeURIComponent,1,1", probe["names"]!.GetValue<string>());
        Assert.Equal(0, probe["enumerable"]!.GetValue<int>());
    }

    // ---- FX-EVSEC5 H2: the registration list --------------------------------------------------------------------------

    [Fact]
    public async Task Registrations_PastMaxArraySize_AreRefused()
    {
        var limits = new EventRuntimeLimits { MaxArraySize = 1_000 };
        var (runtime, _, _) = Kit.Create(limits: limits);
        var atLimit = EventScriptCompiler.Compile(Kit.Script("for (let i = 0; i < 1_000; i++) { on(\"custom.a\", async () => {}); }"));
        var pastLimit = EventScriptCompiler.Compile(Kit.Script("for (let i = 0; i < 1_001; i++) { on(\"custom.a\", async () => {}); }"));

        Assert.Equal(1_000, runtime.Register(atLimit).For("custom.a").Count());
        var ex = await Assert.ThrowsAsync<EventScriptCompileException>(() => Task.Run(() => runtime.Register(pastLimit)).WaitAsync(Prompt));

        Assert.Contains("on: more than 1000 registrations", ex.Message, StringComparison.Ordinal);
    }

    [Fact]
    public async Task Registrations_WhoseListWouldExceedTheSingleAllocationLimit_AreRefused()
    {
        // 300 registrations of one 4 MB type: list() used to build their 2.4 GB JSON in one native call.
        var (runtime, _, _) = Kit.Create();
        var script = EventScriptCompiler.Compile(Kit.Script("const t = \"x\".repeat(4_000_000);\nfor (let i = 0; i < 300; i++) { on(t, async () => {}); }"));

        var (error, allocated) = await Task.Run(() =>
        {
            var before = GC.GetAllocatedBytesForCurrentThread();
            try
            {
                runtime.Register(script);
                return ((Exception?)null, GC.GetAllocatedBytesForCurrentThread() - before);
            }
            catch (Exception ex)
            {
                return (ex, GC.GetAllocatedBytesForCurrentThread() - before);
            }
        }).WaitAsync(Prompt);

        var compile = Assert.IsType<EventScriptCompileException>(error);
        Assert.Contains("on: invalid length", compile.Message, StringComparison.Ordinal);
        Assert.True(allocated < AllocationCeiling, $"allocated {allocated} bytes");
    }

    [Fact]
    public async Task Registrations_AreUnaffectedByTamperedPrototypes()
    {
        const string body = """
Array.prototype.push = function () { throw new Error("push"); };
Array.prototype.map = function () { return [["custom.a", null]]; };
Array.prototype.join = function () { return "[]"; };
JSON.stringify = function () { return "tampered"; };
Object.defineProperty(Object.prototype, "callback", { set() { throw new Error("callback setter"); }, configurable: true });
Object.defineProperty(Object.prototype, "options", { set() { throw new Error("options setter"); }, configurable: true });
on("custom.b", { priority: 2, tags: ["x"] }, async () => {});
on("custom.a", async () => {
  await bot.postSummary({ text: "ran", stepKey: "ran" });
});
""";
        var (runtime, bridge, _) = Kit.Create();
        var script = EventScriptCompiler.Compile(Kit.Script(body));

        var registrations = runtime.Register(script);

        var b = Assert.Single(registrations.For("custom.b"));
        Assert.Equal(0, b.Index);
        Assert.Equal("{\"priority\":2,\"tags\":[\"x\"]}", b.Options!.ToJsonString());
        var a = Assert.Single(registrations.For("custom.a"));
        Assert.Equal(1, a.Index);
        Assert.Null(a.Options);
        Kit.AssertCompleted(await runtime.RunAsync(script, Kit.Event("custom.a", [])));
        Assert.Equal("ran", bridge.Single("bot.postSummary").Arguments["text"]!.GetValue<string>());
    }

    // ---- FX-EVSEC5 M1: ordinary workloads under the default limits ------------------------------------------------------

    public static TheoryData<string, string, string> OrdinaryWorkloads => new()
    {
        { "", "\"a\".repeat(50_000).replace(/A/gi, \"b\").length", "50000" },
        { "", "\"\\r\\n\".repeat(100_000).replace(/\\r\\n/gu, \"\\n\").length", "100000" },
        { "", "\"a \".repeat(100_000).replace(/\\s+/gu, \" \").length", "200000" },
        { "", "\"a\".repeat(100_000).replaceAll(\"a\", () => \"b\").length", "100000" },
        { "", "\"a\".repeat(20_000).replace(/a/gy, \"b\").length", "20000" },
        { "const arr = []; for (let i = 0; i < 20_000; i++) { arr.push({ id: i, at: new Date(i * 1000), name: \"n\" + i }); }", "JSON.stringify(arr).length", "1197781" },
        { "const arr = []; for (let i = 0; i < 100_000; i++) { arr.push({ id: i, v: \"x\" }); }", "JSON.stringify(arr, null, 2).length", "3888892" },
        { "const src = Array(300_000).fill(1);", "Array.from(src).length", "300000" },
        { "", "\"a\".repeat(1_000_000).normalize(\"NFKD\").length", "1000000" },
        { "", "encodeURIComponent(\"a\".repeat(2_000_000)).length", "2000000" },
        { "const s = \"a\".repeat(6_000_000);", "s.toUpperCase().length", "6000000" },

        // FX-EVSEC6 A-M1: global matches and splits with captures whose matches the host counted, run natively.
        { "", "\"a\\n\".repeat(100_000).match(/\\n/g).length", "100000" },
        { "", "\"1,\".repeat(70_000).match(/,/g).length", "70000" },
        { "", "\"a\\n\".repeat(50_000).split(/(\\n)/).length", "100001" },
        { "", "\"ab \".repeat(50_000).match(/(\\w+) /g).length", "50000" },

        // A-M2: an HTML method whose escaped attribute fits.
        { "", "\"x\".anchor(\"a\".repeat(3_000_000)).length", "3000016" },

        // R-REEVSEC6B M1 & H2: large plain-numeric apply/array-like workloads and snapshotted Reflect.construct stay under 32 MiB/slice.
        { "const b = new Uint8Array(100_000).fill(65);", "String.fromCharCode.apply(null, b).length", "100000" },
        { "const b = new Float64Array(300_000).fill(1.5);", "Math.max.apply(null, b)", "1.5" },
        { "", "new Uint8Array({ length: 300_000 }).length", "300000" },
        { "", "Uint8Array.from({ length: 900_000 }).length", "900000" },
        { "", "String(Number.isNaN(Float64Array.from({ length: 1_000 })[999]))", "true" },
        { "const arr = Array(3_000).fill(0); const digits = '1'.repeat(1_000_000); let n = 0;", "(() => { const t = Reflect.construct(Float64Array, [arr], new Proxy(function () {}, { get(tg, k) { if (k === 'prototype' && ++n === 2) arr.fill(digits); return Reflect.get(tg, k); } })); return Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Float64Array.prototype), 'length').get.call(t) + ':' + t[0]; })()", "3000:0" },
    };

    [Theory]
    [MemberData(nameof(OrdinaryWorkloads))]
    public async Task OrdinaryWorkload_CompletesUnderTheDefaultLimits(string setup, string expression, string expected)
    {
        // The setup runs in its own slice: the workload's slice holds only what the expression allocates.
        var (runtime, bridge, _) = Kit.Create();
        var script = EventScriptCompiler.Compile(Kit.Script(
            "on(\"custom.a\", async () => {\n" + setup + "\nawait null;\nconst out = " + expression + ";\n"
            + "await bot.postSummary({ text: String(out), stepKey: \"out\" });\n});"));

        var result = await Task.Run(() => runtime.RunAsync(script, Kit.Event("custom.a", []))).WaitAsync(Prompt);

        output.WriteLine($"{result.Usage.AllocatedBytes / 1024 / 1024} MiB, {result.Usage.Slices} slices: {result.Error?.Message}");
        Kit.AssertCompleted(result);
        Assert.Equal(expected, bridge.Single("bot.postSummary").Arguments["text"]!.GetValue<string>());
    }

    // ---- FX-EVSEC5 L3: the unmatched tail of a RegExp replace -----------------------------------------------------------

    [Theory]
    [InlineData("/a/g", "y")]
    [InlineData("/a/g", "() => y")]
    [InlineData("/a/gu", "y")]
    [InlineData("/a/gu", "() => y")]
    public async Task RegExpReplace_CountsTheUnmatchedTail_BeforeItIsCopied(string pattern, string replacement)
    {
        // A 4 MB replacement and a 10 MB tail: each fits the 16 MiB limit, the 18 MB result does not.
        var (runtime, bridge, _) = Kit.Create(limits: new EventRuntimeLimits { MemoryBytesPerSlice = 16L * 1024 * 1024 });
        var script = EventScriptCompiler.Compile(Kit.Script(
            "on(\"custom.a\", async () => {\nconst tail = \"x\".repeat(5_000_000);\nawait null;\nconst y = \"y\".repeat(4_000_000);\nawait null;\n"
            + "const s = (\"a\" + tail).replace(" + pattern + ", " + replacement + ");\n"
            + "await bot.postSummary({ text: String(s.length), stepKey: \"out\" });\n});"));

        var result = await Task.Run(() => runtime.RunAsync(script, Kit.Event("custom.a", []))).WaitAsync(Prompt);

        Assert.Equal(HandlerRunStatus.Failed, result.Status);
        var message = result.Error!.Message;
        Assert.True(message.Contains("RegExp.prototype[Symbol.replace]: invalid length", StringComparison.Ordinal), message);
        Assert.Empty(bridge.Calls);
    }

    // ---- FX-EVSEC6 A-H3/A-H5: native loops that hash or compare long strings or BigInts -----------------------------

    // Each setup builds its strings in slices of their own, under the default per-slice memory budget.
    private const string LongSearchSetup = """
const a = "x".repeat(5_000_000);
await null;
const b = "x".repeat(4_999_999).concat("y");
await null;
const arr = Array(50_000).fill(a);
""";

    private const string LongSortSetup = """
const base = "x".repeat(1_000_000);
await null;
const vals = [];
for (let i = 0; i < 16; i++) { vals.push(base.concat(String.fromCharCode(65 + i))); if (i % 8 === 7) { await null; } }
const arr = Array.from({ length: 50_000 }, (_, i) => vals[(i * 7) % 16]);
""";

    private const string LongBigIntSetup = """
const x = BigInt("0x".padEnd(2_000_002, "f"));
await null;
const y = BigInt("0xe".padEnd(2_000_002, "f"));
await null;
const arr = Array(400_000).fill(x);
""";

    private const string LongKeySetup = """
const big = "x".repeat(4_000_000);
await null;
const m = new Map();
for (let i = 0; i < 9_999; i++) { m.set(i, big); }
""";

    public static TheoryData<string, string> LongValueWork => new()
    {
        // A-H5: the dense-array searches compare the 10 MB search string (or a 1 MB BigInt) with each element and never
        // check; the default sort compares two 2 MB strings in a native sort that never checks.
        { LongSearchSetup, "arr.includes(b)" },
        { LongSearchSetup, "arr.indexOf(b)" },
        { LongSearchSetup, "arr.lastIndexOf(b)" },
        { LongBigIntSetup, "arr.includes(y)" },
        { LongBigIntSetup, "arr.lastIndexOf(y)" },
        { LongSortSetup, "arr.sort()" },
        { LongSortSetup, "arr.toSorted()" },

        // A-H3: Set hashes each of the Map iterator's 9,999 values, an 8 MB string, below the native loop's first check.
        { LongKeySetup, "new Set(m.values())" },
    };

    [Theory]
    [MemberData(nameof(LongValueWork))]
    public async Task LongValueWork_InAHandler_StopsPromptly(string setup, string expression)
    {
        // Each one runs tens of seconds natively when unguarded: only the 2 s wall clock, checked per item, stops it.
        var (runtime, bridge, _) = Kit.Create(limits: IterationLimits);
        var script = EventScriptCompiler.Compile(Kit.Script(
            "on(\"custom.a\", async () => {\n" + setup + "\nawait bot.postSummary({ text: \"setup\", stepKey: \"setup\" });\n"
            + "const result = " + expression + ";\n"
            + "await bot.postSummary({ text: \"not stopped\", stepKey: \"after\" });\n});"));
        runtime.Register(script);

        var watch = Stopwatch.StartNew();
        var result = await Task.Run(() => runtime.ExecuteAsync(script, Request())).WaitAsync(Prompt);
        watch.Stop();

        output.WriteLine($"{watch.ElapsedMilliseconds} ms, {result.Usage.AllocatedBytes / 1024 / 1024} MiB, {result.Usage.Slices} slices: {result.Error?.Message}");
        Assert.Equal(HandlerRunStatus.Failed, result.Status);
        Assert.IsType<ResourceLimitExceededException>(result.Error);
        Assert.True(watch.Elapsed < Stopped, $"stopped after {watch.Elapsed}");
        Assert.Equal("setup", bridge.Single("bot.postSummary").Arguments["text"]!.GetValue<string>());
    }

    [Fact]
    public async Task ProxyCollectionAndConversionGuards_KeepTheirStandardBehavior()
    {
        const string body = """
on("custom.a", async () => {
const results = [];
const t = (name, f) => { try { const v = f(); results.push(name + ' = ' + (typeof v === 'string' ? v : JSON.stringify(v, (k, x) => typeof x === 'bigint' ? x + 'n' : (Object.is(x, -0) ? '-0' : x)))); } catch (e) { results.push(name + ' ! ' + (e && e.constructor && e.constructor.name)); } };
// Proxy
t('proxy-basic', () => { const p = new Proxy({ a: 1 }, {}); return [p.a, 'a' in p, Object.keys(p), delete p.a, p.a]; });
t('proxy-get', () => { const p = new Proxy({}, { get(t, k, r) { return typeof k === 'string' ? k + '!' : 1; } }); return [p.x, p.y]; });
t('proxy-this', () => { const h = { get(t, k) { return this === h; } }; return new Proxy({}, h).z; });
t('proxy-nonfn-trap', () => new Proxy({}, { get: 5 }).x);
t('proxy-null-trap', () => new Proxy({ x: 3 }, { get: null }).x);
t('proxy-nonew', () => Proxy({}, {}));
t('proxy-bad-target', () => new Proxy(1, {}));
t('proxy-bad-handler', () => new Proxy({}, 1));
t('proxy-props', () => [Proxy.name, Proxy.length, 'prototype' in Proxy, typeof Proxy, Proxy.revocable.name, Proxy.revocable.length, Object.keys(Proxy).length]);
t('proxy-revocable', () => { const r = Proxy.revocable({ a: 1 }, {}); const a = r.proxy.a; r.revoke(); let e; try { r.proxy.a; } catch (x) { e = x.constructor.name; } return [a, e, Object.keys(r)]; });
t('proxy-fn', () => { const p = new Proxy(function (a, b) { return a + b; }, {}); return [p(1, 2), typeof p]; });
t('proxy-apply', () => new Proxy(function () { return 1; }, { apply(t, th, args) { return args.length + (th === undefined ? 100 : 0); } })(1, 2, 3));
t('proxy-construct', () => { class A { constructor(x) { this.x = x; } } const P = new Proxy(A, {}); const o = new P(5); return [o.x, o instanceof A]; });
t('proxy-construct-trap', () => { const P = new Proxy(function () {}, { construct(t, args, nt) { return { n: args.length, same: nt === P }; } }); return new P(1, 2); });
t('proxy-array', () => { const p = new Proxy([1, 2, 3], {}); return [Array.isArray(p), p.length, [...p], JSON.stringify(p), p.map((x) => x * 2)]; });
t('proxy-ownKeys', () => Object.keys(new Proxy({ b: 1, a: 2 }, {})));
t('proxy-gopd', () => Object.getOwnPropertyDescriptor(new Proxy({ a: 1 }, {}), 'a'));
t('proxy-defineProperty', () => { const o = {}; const p = new Proxy(o, {}); Object.defineProperty(p, 'x', { value: 1 }); return Object.getOwnPropertyDescriptor(o, 'x'); });
t('proxy-defineProperty-accessor', () => { const o = {}; const p = new Proxy(o, {}); Object.defineProperty(p, 'x', { get() { return 9; }, configurable: true }); return [o.x, Object.getOwnPropertyDescriptor(o, 'x').configurable]; });
t('proxy-polluted', () => { Object.prototype.get = function () { return 7; }; try { const o = {}; const p = new Proxy(o, {}); Reflect.defineProperty(p, 'x', { value: 1, writable: true }); const d = Object.getOwnPropertyDescriptor(p, 'x'); return [o.x, d.value]; } finally { delete Object.prototype.get; } });
t('proxy-invariant', () => { const o = {}; Object.defineProperty(o, 'x', { value: 1 }); return new Proxy(o, { get() { return 2; } }).x; });
t('proxy-proto', () => { const p = new Proxy({}, {}); Object.setPrototypeOf(p, Array.prototype); return [Object.getPrototypeOf(p) === Array.prototype, Object.isExtensible(p), Object.preventExtensions(p) === p, Object.isExtensible(p)]; });
t('proxy-handler-proxy', () => { const log = []; const h = new Proxy({}, { get(t, k) { log.push(k); return undefined; } }); const p = new Proxy({ a: 1 }, h); return [p.a, 'a' in p, log]; });
t('proxy-extends', () => { class X extends Proxy {} });
t('proxy-set', () => { const o = {}; const p = new Proxy(o, {}); p.a = 3; return o; });
t('proxy-has-trap', () => 'q' in new Proxy({}, { has(t, k) { return k === 'q'; } }));
t('proxy-instanceof', () => ({}) instanceof Proxy);
// JSON.parse
t('parse-reviver', () => JSON.parse('{"a":[1,2],"b":{"c":3}}', function (k, v, c) { return typeof v === 'number' ? v * 10 : v; }));
t('parse-reviver-args', () => { const seen = []; JSON.parse('[1]', function (k, v, c) { seen.push(arguments.length, typeof c, this === undefined); return v; }); return seen; });
t('parse-reviver-native', () => JSON.parse('[1, 2]', Array.of));
t('parse-plain', () => [JSON.parse('[1]'), JSON.parse('2', undefined), JSON.parse('3', 5), JSON.parse.name, JSON.parse.length]);
t('parse-bad', () => JSON.parse('{'));
// Collections
t('set-basic', () => [...new Set([1, 2, 2, 3])]);
t('set-string', () => [...new Set('abca')]);
t('set-iter', () => [...new Set(new Set([4, 5]).values())]);
t('set-null', () => [new Set(null).size, new Set(undefined).size, new Set().size]);
t('set-nonew', () => Set([1]));
t('set-noniter', () => new Set(5));
t('map-basic', () => [...new Map([[1, 'a'], [2, 'b']])]);
t('map-from-map', () => [...new Map(new Map([[1, 2]]))]);
t('map-bad-entry', () => new Map([1]));
t('map-entry-getter', () => { const e = {}; Object.defineProperty(e, 0, { get() { return 'k'; } }); e[1] = 'v'; return [...new Map([e])]; });
t('weakmap', () => { const k = {}; const w = new WeakMap([[k, 1]]); return [w.get(k), w.has({})]; });
t('weakmap-bad', () => new WeakMap([[1, 2]]));
t('weakset', () => { const k = {}; return new WeakSet([k]).has(k); });
t('weakset-bad', () => new WeakSet([1]));
t('set-subclass', () => { class S extends Set { add(v) { return super.add(v * 2); } } const s = new S([1, 2]); return [[...s], s instanceof S, s instanceof Set, s.constructor === S]; });
t('map-subclass', () => { class M extends Map {} const m = new M([[1, 2]]); return [m.get(1), m instanceof M]; });
t('set-custom-add', () => { const orig = Set.prototype.add; const seen = []; Set.prototype.add = function (v) { seen.push(v); return orig.call(this, v); }; try { const s = new Set([1, 2]); return [seen, s.size]; } finally { Set.prototype.add = orig; } });
t('set-add-nonfn', () => { const orig = Set.prototype.add; Set.prototype.add = 5; try { return new Set([1]); } finally { Set.prototype.add = orig; } });
t('set-add-nonfn-empty', () => { const orig = Set.prototype.add; Set.prototype.add = 5; try { return new Set().size; } finally { Set.prototype.add = orig; } });
t('set-close', () => { const log = []; const it = { [Symbol.iterator]() { return { next() { return { done: false, value: 1 }; }, return() { log.push('closed'); return {}; } }; } }; class S extends Set { add() { throw new Error('x'); } } try { new S(it); } catch (e) { log.push(e.message); } return log; });
t('map-close-bad-entry', () => { const log = []; const it = { [Symbol.iterator]() { return { next() { return { done: false, value: 1 }; }, return() { log.push('closed'); return {}; } }; } }; try { new Map(it); } catch (e) { log.push(e.constructor.name); } return log; });
t('coll-props', () => [Set.name, Set.length, Map.name, Map.length, WeakMap.length, WeakSet.length, Set.prototype.constructor === Set, typeof Map.groupBy, Object.keys(Map).length, Set[Symbol.species] === Set]);
t('map-groupby', () => [...Map.groupBy([1, 2, 3], (x) => x % 2)]);
// Math
t('math', () => [Math.max(), Math.min(), Math.hypot(), Math.max(1), Math.max(1, '3'), Math.max(1, 2, '7', 3), Math.min(3, 2, 1, -0), Math.max(-0, 0, -0), Math.min(0, -0, 0), Math.hypot(3, 4, 0), Math.max(1, NaN, 3), Math.max('a', 1, 2)]);
t('math-symbol', () => Math.max(1, 2, Symbol()));
t('math-bigint', () => Math.min(1, 2, 3n));
t('math-order', () => { const log = []; const v = (n) => ({ valueOf() { log.push(n); return n; } }); Math.max(v(1), v(2), v(3)); Math.hypot(v(4), v(5), v(6)); return log; });
t('math-props', () => [Math.max.name, Math.max.length, Math.min.length, Math.hypot.length, Math.hypot.name]);
// String.fromCharCode / fromCodePoint
t('fromCharCode', () => [String.fromCharCode(), String.fromCharCode(65), String.fromCharCode(72, 105, 33, 65601, '66')]);
t('fromCodePoint', () => [String.fromCodePoint(), String.fromCodePoint(0x1F600), String.fromCodePoint(65, 66, 0x1F600, '67', -0)]);
t('fromCodePoint-bad', () => String.fromCodePoint(65, 66, 1.5));
t('fromCodePoint-bad2', () => String.fromCodePoint(65, 66, 0x110000));
t('fromCodePoint-nan', () => String.fromCodePoint(65, 66, 'x'));
t('fromCodePoint-order', () => { const log = []; try { String.fromCodePoint(1, 2, -1, { valueOf() { log.push('v'); return 1; } }); } catch (e) { log.push(e.constructor.name); } return log; });
t('fromX-props', () => [String.fromCharCode.length, String.fromCodePoint.length, String.fromCharCode.name, String.fromCodePoint.name]);
// TypedArrays
t('ta-ctor', () => [new Float64Array([1, '2', '0x10', ' 3 ', 'x']).join(), new Int8Array([300, -1]).join(), new Uint8ClampedArray([300, 1.5]).join(), new Float64Array(new Set([1, 2])).join()]);
t('ta-ctor-holes', () => new Float64Array([1, , 3]).join());
t('ta-ctor-objects', () => new Int32Array([{ valueOf() { return 7; } }, 2, 3]).join());
t('ta-ctor-arraylike', () => new Int16Array({ length: 3, 0: '5', 2: 9 }).join());
t('ta-bigint', () => [new BigInt64Array([1n, '2', true]).join(), new BigUint64Array([-1n, '3']).join()]);
t('ta-bigint-num', () => new BigInt64Array([1n, 2n, 3]));
t('ta-bigint-badstr', () => new BigInt64Array([1n, 2n, 'x']));
t('ta-from', () => [Float64Array.from([1, '2', 3]).join(), Float64Array.from('123').join(), Int8Array.from({ length: 2, 0: '4' }).join(), Uint8Array.from(new Uint8Array([7, 8])).join(), Float64Array.from([1, 2], (x) => x * 2).join()]);
t('ta-from-bigint', () => BigInt64Array.from(['1', 2n]).join());
t('ta-from-thisarg', () => Float64Array.from([1], function (x) { return this.k + x; }, { k: 10 }).join());
t('ta-of', () => [Uint8Array.of().length, Uint8Array.of(1).join(), Uint8Array.of(1, 2).join(), Uint8Array.of(1, 2, '3', 300).join(), BigInt64Array.of(1n, 2n, '3').join()]);
t('ta-of-nonctor', () => Uint8Array.of.call({}, 1, 2, 3));
t('ta-of-sub', () => { class U extends Uint8Array {} const u = U.of(1, 2, 3); return [u instanceof U, u.join()]; });
t('ta-of-short', () => Uint8Array.of.call(function () { return new Uint8Array(1); }, 1, 2, 3));
t('ta-of-props', () => [Uint8Array.of.name, Uint8Array.of.length, Uint8Array.from.length, Uint8Array.prototype.set.length, Uint8Array.prototype.set.name]);
t('ta-set', () => { const a = new Float64Array(5); a.set([1, 2]); a.set(['3', 4], 2); a.set(new Float64Array([9]), 4); return a.join(); });
t('ta-set-holes', () => { const a = new Float64Array(3); a.set([1, , 3]); return a.join(); });
t('ta-set-obj', () => { const a = new Int8Array(3); a.set([{ valueOf() { return 5; } }], 1); return a.join(); });
t('ta-set-arraylike', () => { const a = new Int8Array(3); a.set({ length: 2, 0: 1, 1: '2' }); return a.join(); });
t('ta-set-oob', () => new Int8Array(2).set([1, 2, 3]));
t('ta-set-oob2', () => new Int8Array(2).set({ length: 1 }, 2));
t('ta-set-neg', () => new Int8Array(2).set({ length: 1 }, -1));
t('ta-set-inf', () => new Int8Array(2).set({ length: 0 }, Infinity));
t('ta-set-str', () => { const a = new Int8Array(3); a.set('12'); return a.join(); });
t('ta-set-bad-this', () => Int8Array.prototype.set.call({}, [1]));
t('ta-set-bad-this2', () => Int8Array.prototype.set.call({}, { length: 1, 0: {} }));
t('ta-set-overlap', () => { const a = new Uint8Array([1, 2, 3, 4]); a.set(a.subarray(0, 3), 1); return a.join(); });
// includes/indexOf/lastIndexOf with long search
t('search-short', () => [[1, 2, 'a'].includes('a'), [1, 2].indexOf(2), [2, 1, 2].lastIndexOf(2), [NaN].includes(NaN), [NaN].indexOf(NaN)]);
const L = 'q'.repeat(300), L2 = 'q'.repeat(299) + 'r';
t('search-long', () => { const a = [1, L, 3, L]; return [a.includes(L), a.includes(L2), a.indexOf(L), a.lastIndexOf(L), a.indexOf(L, 2), a.indexOf(L, -1), a.lastIndexOf(L, 2), a.lastIndexOf(L, -3), a.includes(L, 4), a.indexOf(L, -10), a.lastIndexOf(L, -10), a.indexOf(L, Infinity), a.lastIndexOf(L, -Infinity), a.includes(L, -Infinity)]; });
t('search-long-negzero', () => [Object.is([L].indexOf(L, -0), 0), Object.is([L].lastIndexOf(L, -0), 0), Object.is([L].indexOf(L), 0)]);
t('search-long-holes', () => { Array.prototype[1] = L; try { const a = [0, , 2]; return [a.includes(L), a.indexOf(L), a.lastIndexOf(L)]; } finally { delete Array.prototype[1]; } });
t('search-long-arraylike', () => [Array.prototype.indexOf.call({ length: 2, 1: L }, L), Array.prototype.includes.call('abc', L), Array.prototype.lastIndexOf.call({ length: 3, 0: L }, L)]);
t('search-long-null', () => Array.prototype.includes.call(null, L));
t('search-bigint', () => [[1n, 2n, 3n].includes(2n), [1n, 2n].indexOf(2n), [2n, 1n, 2n].lastIndexOf(2n), [0n].includes(0), [1, 2n].indexOf(2n, -1), [2n, , 2n].lastIndexOf(2n, -2), [-0n].includes(0n), Array.prototype.indexOf.call({ length: 2, 1: 5n }, 5n)]);
t('search-long-lastIndexOf-undef', () => [L, 1].lastIndexOf(L, undefined));
t('search-props', () => [Array.prototype.includes.length, Array.prototype.indexOf.length, Array.prototype.lastIndexOf.length, Array.prototype.includes.name]);
// sort
t('sort', () => [[3, 1, 2].sort(), ['b', 'a', 'c'].sort(), [10, 9, 1].sort(), [1, undefined, , 0].sort(), [3, 1, 2].toSorted(), [2, 1].sort((a, b) => a - b)]);
const LA = 'a'.repeat(300), LB = 'a'.repeat(299) + 'b';
t('sort-long', () => { const r = [LB, LA, 'z', undefined, 'a', , LA].sort(); return r.map((x) => x === undefined ? 'U' : x.length + ':' + x.slice(-1)); });
t('sort-long-toSorted', () => [LB, LA, 1, 10, 2].toSorted().map((x) => typeof x === 'string' ? x.length : x));
t('sort-objects', () => [{ toString() { return 'b'; } }, { toString() { return 'a'; } }].sort().map(String));
t('sort-symbol', () => [Symbol(), Symbol()].sort());
t('sort-bigint', () => [10n, 9n, 1n].sort());
t('sort-bad-cmp', () => [1, 2].sort(5));
t('sort-arraylike', () => { const o = { length: 3, 0: 'c', 1: 'a', 2: 'b' }; Array.prototype.sort.call(o); return [o[0], o[1], o[2]]; });
t('sort-stable', () => [{ k: 1, v: 'x' }, { k: 0, v: 'y' }, { k: 1, v: 'z' }].sort((a, b) => a.k - b.k).map((o) => o.v));
t('sort-props', () => [Array.prototype.sort.length, Array.prototype.toSorted.length, Array.prototype.sort.name]);
// HTML
t('html', () => ['x'.anchor('a"b'), 'x'.fontcolor('red'), 'x'.fontsize(7), 'x'.link('u"'), 'x'.bold(), String.prototype.anchor.call(5, 6)]);
t('html-null', () => String.prototype.anchor.call(null, 'x'));
t('html-props', () => [String.prototype.anchor.length, String.prototype.link.name, String.prototype.fontsize.length]);
// flat
t('flat-proto', () => [[Array.prototype].flat().length, [[1], [2, [3]]].flat(Infinity)]);
// Set/Map from string with tampered iterator stays as spec
t('set-tampered-str-iter', () => { const orig = String.prototype[Symbol.iterator]; String.prototype[Symbol.iterator] = function* () { yield 'z'; }; try { return [...new Set('abc')]; } finally { String.prototype[Symbol.iterator] = orig; } });
t('set-tampered-arr-iter', () => { const orig = Array.prototype[Symbol.iterator]; Array.prototype[Symbol.iterator] = function* () { yield 'y'; }; try { return Array.from(new Set([1, 2]).values()); } finally { Array.prototype[Symbol.iterator] = orig; } });
// generator callbacks
t('gen-callback', () => [1, 2].map(function* (x) { yield x; }).map((g) => g.next().value));
t('gen-bound', () => [1].map((function* (x) { yield this.k + x; }).bind({ k: 5 })).map((g) => g.next().value));
  const text = results.join("\n").replace(/[^\x00-\x7f]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
  await bot.postSummary({ text, stepKey: "probe" });
});
""";

        // The expected lines are what unguarded Jint returns for the same expressions (non-ASCII escaped as \uXXXX).
        const string expected = """
proxy-basic = [1,true,["a"],true,null]
proxy-get = ["x!","y!"]
proxy-this = true
proxy-nonfn-trap ! TypeError
proxy-null-trap = 3
proxy-nonew ! TypeError
proxy-bad-target ! TypeError
proxy-bad-handler ! TypeError
proxy-props = ["Proxy",2,false,"function","revocable",2,0]
proxy-revocable = [1,"TypeError",["revoke","proxy"]]
proxy-fn = [3,"function"]
proxy-apply = 103
proxy-construct = [5,true]
proxy-construct-trap = {"n":2,"same":true}
proxy-array = [true,3,[1,2,3],"[1,2,3]",[2,4,6]]
proxy-ownKeys = ["b","a"]
proxy-gopd = {"value":1,"writable":true,"enumerable":true,"configurable":true}
proxy-defineProperty = {"value":1,"writable":false,"enumerable":false,"configurable":false}
proxy-defineProperty-accessor = [9,true]
proxy-polluted ! TypeError
proxy-invariant ! TypeError
proxy-proto = [true,true,true,false]
proxy-handler-proxy = [1,true,["get","has"]]
proxy-extends ! TypeError
proxy-set = {"a":3}
proxy-has-trap = true
proxy-instanceof ! TypeError
parse-reviver = {"a":[10,20],"b":{"c":30}}
parse-reviver-args = [3,"object",false,3,"object",false]
parse-reviver-native = ["",[["0",1,{"source":"1"}],["1",2,{"source":"2"}]],{}]
parse-plain = [[1],2,3,"parse",2]
parse-bad ! SyntaxError
set-basic = [1,2,3]
set-string = ["a","b","c"]
set-iter = [4,5]
set-null = [0,0,0]
set-nonew ! TypeError
set-noniter ! TypeError
map-basic = [[1,"a"],[2,"b"]]
map-from-map = [[1,2]]
map-bad-entry ! TypeError
map-entry-getter = [["k","v"]]
weakmap = [1,false]
weakmap-bad ! TypeError
weakset = true
weakset-bad ! TypeError
set-subclass = [[2,4],true,true,true]
map-subclass = [2,true]
set-custom-add = [[1,2],2]
set-add-nonfn ! TypeError
set-add-nonfn-empty = 0
set-close = ["closed","x"]
map-close-bad-entry = ["closed","TypeError"]
coll-props = ["Set",0,"Map",0,0,0,true,"function",0,true]
map-groupby = [[1,[1,3]],[0,[2]]]
math = [null,null,0,1,3,7,"-0",0,"-0",5,null,null]
math-symbol ! TypeError
math-bigint ! TypeError
math-order = [1,2,3,4,5,6]
math-props = ["max",2,2,2,"hypot"]
fromCharCode = ["","A","Hi!AB"]
fromCodePoint = ["","\ud83d\ude00","AB\ud83d\ude00C\u0000"]
fromCodePoint-bad ! RangeError
fromCodePoint-bad2 ! RangeError
fromCodePoint-nan ! RangeError
fromCodePoint-order = ["RangeError"]
fromX-props = [1,1,"fromCharCode","fromCodePoint"]
ta-ctor = ["1,2,16,3,NaN","44,-1","255,2","1,2"]
ta-ctor-holes = 1,NaN,3
ta-ctor-objects = 7,2,3
ta-ctor-arraylike = 5,0,9
ta-bigint = ["1,2,1","18446744073709551615,3"]
ta-bigint-num ! TypeError
ta-bigint-badstr ! SyntaxError
ta-from = ["1,2,3","1,2,3","4,0","7,8","2,4"]
ta-from-bigint = 1,2
ta-from-thisarg = 11
ta-of = [0,"1","1,2","1,2,3,44","1,2,3"]
ta-of-nonctor ! TypeError
ta-of-sub = [true,"1,2,3"]
ta-of-short ! TypeError
ta-of-props = ["of",0,1,1,"set"]
ta-set = 1,2,3,4,9
ta-set-holes = 1,NaN,3
ta-set-obj = 0,5,0
ta-set-arraylike = 1,2,0
ta-set-oob ! RangeError
ta-set-oob2 ! RangeError
ta-set-neg ! RangeError
ta-set-inf ! RangeError
ta-set-str = 1,2,0
ta-set-bad-this ! TypeError
ta-set-bad-this2 ! TypeError
ta-set-overlap = 1,1,2,3
search-short = [true,1,2,true,-1]
search-long = [true,false,1,3,3,3,1,1,false,1,-1,-1,-1,true]
search-long-negzero = [true,true,true]
search-long-holes = [true,1,1]
search-long-arraylike = [1,false,0]
search-long-null ! TypeError
search-bigint = [true,1,2,false,1,0,true,1]
search-long-lastIndexOf-undef = 0
search-props = [1,1,1,"includes"]
sort = [[1,2,3],["a","b","c"],[1,10,9],[0,1,null,null],[1,2,3],[1,2]]
sort-long = ["1:a","300:a","300:a","300:b","1:z","U",null]
sort-long-toSorted = [1,10,2,300,300]
sort-objects = ["a","b"]
sort-symbol ! TypeError
sort-bigint = ["1n","10n","9n"]
sort-bad-cmp ! TypeError
sort-arraylike = ["a","b","c"]
sort-stable = ["y","x","z"]
sort-props = [1,1,"sort"]
html = ["<a name=\"a&quot;b\">x</a>","<font color=\"red\">x</font>","<font size=\"7\">x</font>","<a href=\"u&quot;\">x</a>","<b>x</b>","<a name=\"6\">5</a>"]
html-null ! TypeError
html-props = [1,"link",1]
flat-proto = [0,[1,2,3]]
set-tampered-str-iter = ["z"]
set-tampered-arr-iter = ["y"]
gen-callback = [1,2]
gen-bound = [6]
""";
        var (runtime, bridge, _) = Kit.Create();

        Kit.AssertCompleted(await runtime.RunAsync(EventScriptCompiler.Compile(Kit.Script(body)), Kit.Event("custom.a", [])));

        var text = bridge.Single("bot.postSummary").Arguments["text"]!.GetValue<string>();
        Assert.Equal(expected.ReplaceLineEndings("\n").Split('\n'), text.Split('\n'));
    }

    // ---- FX-EVSEC6 B-L1/B-L3/B-L4: registrations and the frozen context -------------------------------------------------

    [Fact]
    public async Task Registrations_MadeByAnOptionsGetter_CountTowardsMaxArraySize()
    {
        // on() checked the count before stringify ran the options' getters, which may call on() themselves (B-L1).
        var (runtime, _, _) = Kit.Create(limits: new EventRuntimeLimits { MaxArraySize = 1_000 });
        var script = EventScriptCompiler.Compile(Kit.Script(
            "for (let i = 0; i < 999; i++) { on(\"custom.a\", async () => {}); }\n"
            + "on(\"custom.a\", { get nested() { on(\"custom.a\", async () => {}); return 1; } }, async () => {});"));

        var ex = await Assert.ThrowsAsync<EventScriptCompileException>(() => Task.Run(() => runtime.Register(script)).WaitAsync(Prompt));

        Assert.Contains("on: more than 1000 registrations", ex.Message, StringComparison.Ordinal);
    }

    [Fact]
    public async Task Registrations_OfATypeWithALoneSurrogate_AreRefused()
    {
        // A type that is not well-formed UTF-16 has no UTF-8 form to match or store (B-L3).
        var (runtime, _, _) = Kit.Create();
        var script = EventScriptCompiler.Compile(Kit.Script("on(\"custom.\\ud800\", async () => {});"));

        var ex = await Assert.ThrowsAsync<EventScriptCompileException>(() => Task.Run(() => runtime.Register(script)).WaitAsync(Prompt));

        Assert.Contains("on: type must be a well-formed string", ex.Message, StringComparison.Ordinal);
    }

    [Fact]
    public async Task TheHandlerContext_IsDeepFrozen_WhateverTheArrayIterator()
    {
        // deepFreeze walked each object's keys with for-of, through Array.prototype[Symbol.iterator] (B-L4).
        const string body = """
Array.prototype[Symbol.iterator] = function* () {};
on("custom.a", async (ctx) => {
  const p = ctx.event.payload;
  await bot.postSummary({ text: [Object.isFrozen(p), Object.isFrozen(p.nested), Object.isFrozen(p.nested.items), Object.isFrozen(p.nested.items[0])].join(), stepKey: "frozen" });
});
""";
        var (runtime, bridge, _) = Kit.Create();
        var payload = new JsonObject { ["nested"] = new JsonObject { ["items"] = new JsonArray(new JsonObject { ["x"] = 1 }) } };

        Kit.AssertCompleted(await runtime.RunAsync(EventScriptCompiler.Compile(Kit.Script(body)), Kit.Event("custom.a", payload)));

        Assert.Equal("true,true,true,true", bridge.Single("bot.postSummary").Arguments["text"]!.GetValue<string>());
    }
}
