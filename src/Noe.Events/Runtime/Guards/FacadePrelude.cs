using System.Text;
using System.Text.Json;
using Jint;
using Jint.Native;
using Jint.Native.Object;
using Jint.Runtime;
using Jint.Runtime.Interop;
using Noe.Events.Catalog;
using BindFunction = Jint.Native.Function.BindFunction;
using ScriptFunction = Jint.Native.Function.ScriptFunction;

namespace Noe.Events.Runtime;

/// <summary>
/// The JavaScript prelude evaluated before every handler script. It strips unneeded globals, binds the seeded
/// <c>Math.random</c>, guards the intrinsics that build one large result or loop over an iterator in a single native
/// call, builds the frozen <c>__noe_facade__</c> and returns the runtime's private internals. Host functions and the
/// original intrinsics are captured in its closure and deleted from (or replaced on) the global object, so scripts can
/// only reach the host through the facade and only allocate or iterate natively through the guards.
/// </summary>
/// <remarks>
/// <para>
/// Allocation guards (FX-EVSEC3 M1, FX-EVSEC4 M1): Jint checks the runtime's constraints between statements (and every
/// 10,000 items inside a few native loops), so one native call such as <c>'x'.repeat(2e8)</c>,
/// <c>new ArrayBuffer(2 ** 30)</c>, a join, <c>concat</c>, <c>replaceAll</c> or <c>JSON.stringify</c> of many
/// references to one large string allocated hundreds of MiB before any check. Each guarded intrinsic converts its
/// arguments once (user <c>valueOf</c>/<c>toString</c>/getters/<c>toJSON</c>/replacers run exactly once), computes the
/// size its result would take, refuses with a catchable <c>RangeError</c> before allocating anything when no slice of
/// the run could ever hold it (more than <c>min(MemoryBytesPerSlice, MaxAllocatedBytes)</c> bytes), and otherwise hands
/// the converted values to the saved original. Fixed-factor expansions (FX-EVSEC5 M2) and Annex B HTML attribute methods
/// (FX-EVSEC6 A-M2) are refused the same way from host bounds.
/// </para>
/// <para>
/// Isolation (FX-EVSEC5 L1): <c>NoeEventsConfig.UntrustedHandlersOutOfProcess</c> is a reserved configuration flag,
/// defined, loaded and written by <c>Noe.Host/Config</c>, that does not yet start an out-of-process worker. Every script,
/// untrusted ones included, runs in the host's process under these guards and the runtime's budgets only; callers must
/// not assume any process isolation.
/// </para>
/// <para>
/// Native iteration and per-element guards (FX-EVSEC4 B1, FX-EVSEC5 H1/H2, FX-EVSEC6): native iterator consumers,
/// callback loops, Proxy traps, collection constructors, RegExp exec/match/replace/split, <c>Array.prototype.flat</c>,
/// <c>JSON.parse</c> revivers, and per-element conversions/comparisons are metered via embedded prelude modules
/// <c>Runtime/Prelude/00-core.js</c> .. <c>07-facade.js</c> concatenated into a single strict IIFE closure with static
/// facade operations baked in.
/// </para>
/// </remarks>
internal static class FacadePrelude
{
    private const string StaticOpsPlaceholder = "__NOE_STATIC_OPS__";

    private static readonly string[] PreludeResourceNames =
    [
        "Noe.Events.Runtime.Prelude.00-core.js",
        "Noe.Events.Runtime.Prelude.01-proxy.js",
        "Noe.Events.Runtime.Prelude.02-iteration.js",
        "Noe.Events.Runtime.Prelude.03-strings.js",
        "Noe.Events.Runtime.Prelude.04-regexp.js",
        "Noe.Events.Runtime.Prelude.05-arrays.js",
        "Noe.Events.Runtime.Prelude.06-json.js",
        "Noe.Events.Runtime.Prelude.07-facade.js",
    ];

    public static string Source { get; } = BuildSource();

    /// <summary>
    /// Set the prelude's host inputs on a fresh engine before <see cref="Source"/> runs (it deletes these globals): the
    /// single allocation limit in bytes, the most values a metered native iteration may collect, and the host halves of
    /// the guards, which inspect values without running any script.
    /// </summary>
    public static void Install(Engine engine, long allocLimit, uint maxItems)
    {
        ArgumentNullException.ThrowIfNull(engine);
        var host = new GuardHost(engine, allocLimit / 2, maxItems);
        engine.SetValue("__noe_alloc_limit__", (double)allocLimit);
        engine.SetValue("__noe_max_items__", (double)maxItems);
        engine.SetValue("__noe_json_brand__", new ClrFunction(engine, "brand", JsonBrand, 1));
        engine.SetValue("__noe_json_quoted_length__", new ClrFunction(engine, "quotedLength", JsonQuotedLength, 1));
        engine.SetValue("__noe_json_plain_length__", new ClrFunction(engine, "plainLength", host.JsonPlainLength, 3));
        engine.SetValue("__noe_regexp_info__", new ClrFunction(engine, "regExpInfo", host.RegExpInfo, 2));
        engine.SetValue("__noe_replace_all_length__", new ClrFunction(engine, "replaceAllLength", host.ReplaceAllLength, 6));
        engine.SetValue("__noe_script_callable__", new ClrFunction(engine, "scriptCallable", ScriptCallable, 1));
        engine.SetValue("__noe_expanded_length__", new ClrFunction(engine, "expandedLength", host.ExpandedLength, 2));
        engine.SetValue("__noe_array_from_length__", new ClrFunction(engine, "arrayFromLength", host.ArrayFromLength, 1));
        engine.SetValue("__noe_flat_length__", new ClrFunction(engine, "flatLength", host.FlatLength, 2));
        engine.SetValue("__noe_element_kinds__", new ClrFunction(engine, "elementKinds", host.ElementKinds, 1));
        engine.SetValue("__noe_regexp_count__", new ClrFunction(engine, "regExpCount", host.RegExpCount, 3));
    }

    private static string BuildSource()
    {
        var assembly = typeof(FacadePrelude).Assembly;
        var builder = new StringBuilder(112 * 1024);
        for (var i = 0; i < PreludeResourceNames.Length; i++)
        {
            var resourceName = PreludeResourceNames[i];
            using var stream = assembly.GetManifestResourceStream(resourceName)
                ?? throw new InvalidOperationException($"Missing embedded prelude resource '{resourceName}'.");
            using var reader = new StreamReader(stream, Encoding.UTF8);
            builder.Append(reader.ReadToEnd());
        }

        var ops = new string?[NoeEventsFacade.Operations.Count][];
        for (var i = 0; i < ops.Length; i++)
        {
            var op = NoeEventsFacade.Operations[i];
            ops[i] = [op.Module, op.Function];
        }

        var opsLiteral = JsonSerializer.Serialize(ops, NoeEventsJsonContext.Default.StringArrayArray);
        var assembled = builder.ToString();
        if (!assembled.Contains(StaticOpsPlaceholder, StringComparison.Ordinal))
        {
            throw new InvalidOperationException($"Prelude resource is missing the '{StaticOpsPlaceholder}' placeholder.");
        }

        return assembled.Replace(StaticOpsPlaceholder, opsLiteral, StringComparison.Ordinal);
    }

    /// <summary>
    /// The primitive wrapper an object is (JSON.stringify unwraps them): 1 Number, 2 String, 3 Boolean, 4 BigInt, 0 none.
    /// An internal-slot check that runs no script, not even a proxy trap.
    /// </summary>
    private static JsValue JsonBrand(JsValue self, JsValue[] arguments) =>
        arguments.Length > 0 && arguments[0] is ObjectInstance and IJsPrimitive primitive
            ? primitive.Type switch
            {
                Types.Number => 1,
                Types.String => 2,
                Types.Boolean => 3,
                Types.BigInt => 4,
                _ => 0,
            }
            : 0;

    /// <summary>
    /// <c>scriptCallable(fn)</c>: true when calling <paramref name="arguments"/>[0] (through at most 32 bound functions)
    /// runs a script function's body, which runs a statement and so the runtime's constraint checks on every call: any
    /// script function but a generator (sync or async), which binds its parameters (defaults, destructuring) and returns
    /// without running its body (FX-EVSEC6 A-H1). Natives, proxies, host functions and generators are false: the prelude
    /// calls them through a script function instead.
    /// </summary>
    private static JsValue ScriptCallable(JsValue self, JsValue[] arguments)
    {
        var value = arguments.Length > 0 ? arguments[0] : JsValue.Undefined;
        for (var i = 0; i < 32 && value is BindFunction bound; i++)
        {
            value = bound.BoundTargetFunction;
        }

        return value is ScriptFunction { FunctionDeclaration: { Generator: false } } ? JsBoolean.True : JsBoolean.False;
    }

    /// <summary>The length of QuoteJSONString(<c>s</c>), or -1 when the argument is not a string.</summary>
    private static JsValue JsonQuotedLength(JsValue self, JsValue[] arguments) =>
        arguments.Length > 0 && arguments[0].IsString() ? QuotedLength(arguments[0].AsString()) : -1;

    /// <summary>
    /// The length of QuoteJSONString(<paramref name="text"/>): the quotes, two characters for <c>\b \t \n \f \r " \\</c>,
    /// six for any other control character or lone surrogate, the code units themselves otherwise. Counted without
    /// allocating.
    /// </summary>
    internal static long QuotedLength(string text)
    {
        long length = 2;
        for (var i = 0; i < text.Length; i++)
        {
            var c = text[i];
            if (c is '\b' or '\t' or '\n' or '\f' or '\r' or '"' or '\\')
            {
                length += 2;
            }
            else if (c < 0x20)
            {
                length += 6;
            }
            else if (char.IsHighSurrogate(c) && i + 1 < text.Length && char.IsLowSurrogate(text[i + 1]))
            {
                length += 2;
                i++;
            }
            else
            {
                length += char.IsSurrogate(c) ? 6 : 1;
            }
        }

        return length;
    }
}
