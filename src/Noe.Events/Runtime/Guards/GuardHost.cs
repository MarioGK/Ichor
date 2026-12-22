using System.Runtime.CompilerServices;
using Jint;
using Jint.Native;
using Jint.Native.Array;
using Jint.Native.Object;
using Jint.Native.Symbol;
using Jint.Runtime.Descriptors;
using Jint.Runtime.Interop;

namespace Noe.Events.Runtime;

/// <summary>
/// The host halves of the guards' fast paths (FX-EVSEC4 M1, FX-EVSEC5): each one proves, without running any script,
/// that a native call cannot run script either and how large its result or its work is, or measures a value the
/// guard then refuses or hands to the native. None calls into script, none recurses on the thread's stack without
/// checking it, and every loop over script-sized data checks the runtime's constraints as it goes. The originals it
/// compares against are captured when the engine is created, before any script runs.
/// </summary>
internal sealed partial class GuardHost
{
    private const int CheckMask = 0xFFFF;

    private static readonly JsString LengthKey = new("length");
    private static readonly JsString ConstructorKey = new("constructor");
    private static readonly JsString PrototypeKey = new("prototype");

    // Probe Jint's internal array/shape layout once per process instead of allocating probe objects on every engine startup.
    private static readonly (bool DenseReadable, bool ShapeKeysReadable) LayoutProbes = ProbeLayout();

    private readonly Engine _engine;
    private readonly long _maxChars;
    private readonly long _maxItems;
    private readonly ObjectInstance _objectPrototype;
    private readonly ObjectInstance _arrayPrototype;
    private readonly ObjectInstance _regExpPrototype;
    private readonly ObjectInstance _datePrototype;
    private readonly ObjectInstance _arrayConstructor;
    private readonly ObjectInstance _regExpConstructor;
    private readonly JsValue? _exec;
    private readonly JsValue?[] _flagGetters;
    private readonly JsValue?[] _dateMethods;
    private readonly JsValue? _arrayValues;
    private readonly JsValue? _arraySpecies;
    private readonly JsValue? _regExpSpecies;

    public GuardHost(Engine engine, long maxChars, long maxItems)
    {
        _engine = engine;
        _maxChars = maxChars;
        _maxItems = maxItems;
        _objectPrototype = engine.Intrinsics.Object.PrototypeObject;
        _arrayConstructor = engine.Intrinsics.Array;
        _regExpConstructor = engine.Intrinsics.RegExp;
        _arrayPrototype = (ObjectInstance)_arrayConstructor.Get(PrototypeKey);
        _regExpPrototype = (ObjectInstance)_regExpConstructor.Get(PrototypeKey);
        _datePrototype = (ObjectInstance)((ObjectInstance)engine.GetValue("Date")).Get(PrototypeKey);
        _exec = DataValue(_regExpPrototype, ExecKey);

        var flagGetters = new JsValue?[FlagKeys.Length];
        for (var i = 0; i < FlagKeys.Length; i++)
        {
            flagGetters[i] = _regExpPrototype.GetOwnProperty(FlagKeys[i]).Get;
        }

        _flagGetters = flagGetters;

        var dateMethods = new JsValue?[DateKeys.Length];
        for (var i = 0; i < DateKeys.Length; i++)
        {
            dateMethods[i] = DataValue(_datePrototype, DateKeys[i]);
        }

        _dateMethods = dateMethods;

        _arrayValues = DataValue(_arrayPrototype, GlobalSymbolRegistry.Iterator);
        _arraySpecies = _arrayConstructor.GetOwnProperty(GlobalSymbolRegistry.Species).Get;
        _regExpSpecies = _regExpConstructor.GetOwnProperty(GlobalSymbolRegistry.Species).Get;
    }

    private static bool HasOwn(ObjectInstance value, JsValue key) => value.GetOwnProperty(key) != PropertyDescriptor.Undefined;

    private static JsValue? DataValue(ObjectInstance target, JsValue key)
    {
        var descriptor = target.GetOwnProperty(key);
        return descriptor != PropertyDescriptor.Undefined && descriptor.IsDataDescriptor() ? descriptor.Value : null;
    }

    private static bool IsData(ObjectInstance target, JsValue key, JsValue? original) =>
        original is not null && ReferenceEquals(DataValue(target, key), original);

    private static bool IsGetter(ObjectInstance target, JsValue key, JsValue? original)
    {
        var descriptor = target.GetOwnProperty(key);
        return original is not null && descriptor.IsAccessorDescriptor() && ReferenceEquals(descriptor.Get, original);
    }

    // Jint keeps an array's elements in a dense JsValue?[] while every element is a default (writable, enumerable,
    // configurable) data property; any other descriptor lives in a per-index dictionary. Reading the dense store
    // directly avoids GetOwnProperty, which materializes and keeps a descriptor (and a dictionary entry) per element.
    [UnsafeAccessor(UnsafeAccessorKind.Field, Name = "_dense")]
    private static extern ref JsValue?[]? DenseField(ArrayInstance array);

    [UnsafeAccessor(UnsafeAccessorKind.Field, Name = "_sparse")]
    private static extern ref Dictionary<uint, PropertyDescriptor?>? SparseField(ArrayInstance array);

    // The own string keys of an object for for-in: for a shape-mode JsObject the shape's shared key array (every
    // shape property is an enumerable data property), otherwise a fresh list from GetOwnPropertyKeys.
    [UnsafeAccessor(UnsafeAccessorKind.Method, Name = "GetForInStringKeys")]
    private static extern IReadOnlyList<JsValue> ForInStringKeys(ObjectInstance value);

    private static (bool DenseReadable, bool ShapeKeysReadable) ProbeLayout()
    {
        using var probeEngine = new Engine();
        return (CanReadDense(probeEngine), CanReadShapeKeys(probeEngine));
    }

    // The shape's shared key array must only ever describe enumerable data properties: an object with an accessor
    // (whose value is a getter the host must never call) must still answer through GetOwnPropertyKeys (FX-EVSEC6 B-L6).
    private static bool CanReadShapeKeys(Engine engine)
    {
        try
        {
            var probe = new JsObject(engine);
            probe.FastSetDataProperty("a", JsValue.Null);
            var accessorProbe = new JsObject(engine);
            accessorProbe.FastSetDataProperty("a", JsValue.Null);
            var getter = new ClrFunction(engine, "get", static (_, _) => JsValue.Undefined, 0);
            accessorProbe.DefineOwnProperty("b", new GetSetPropertyDescriptor(getter, JsValue.Undefined, enumerable: true, configurable: true));
            return ForInStringKeys(probe) is { Count: 1 } keys && keys[0].ToString() == "a"
                && ForInStringKeys(accessorProbe) is not JsValue[];
        }
        catch (MissingMethodException)
        {
            return false;
        }
    }

    private static bool CanReadDense(Engine engine)
    {
        try
        {
            var probe = new JsArray(engine, [JsValue.Null]);
            return DenseField(probe) is { Length: > 0 } dense && dense[0] == JsValue.Null && SparseField(probe) is null or { Count: 0 };
        }
        catch (MissingFieldException)
        {
            return false;
        }
    }

    /// <summary>
    /// The elements of an array stored densely with only default data properties (a null entry is a hole), or null
    /// when it is stored otherwise (or Jint's layout is not the one this was written against).
    /// </summary>
    private static JsValue?[]? DenseElements(ArrayInstance array) =>
        LayoutProbes.DenseReadable && SparseField(array) is null or { Count: 0 } ? DenseField(array) : null;
}
