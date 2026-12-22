using System.Runtime.CompilerServices;
using Jint;
using Jint.Native;
using Jint.Native.Object;
using Jint.Native.Symbol;
using Jint.Runtime;
using Jint.Runtime.Descriptors;

namespace Noe.Events.Runtime;

internal sealed partial class GuardHost
{
    private static readonly JsString ToJsonKey = new("toJSON");

    // What Date.prototype.toJSON reaches: itself, ToPrimitive (number) and valueOf, then toISOString.
    private static readonly JsValue[] DateKeys = [ToJsonKey, GlobalSymbolRegistry.ToPrimitive, new JsString("valueOf"), new JsString("toISOString")];

    // Containers found to hold something that is not plain, during the current JSON.stringify: asked about again
    // for a subtree, they are answered without another walk. Only "not plain" is remembered, since script that runs
    // later can make a plain value anything else, which would only make the prelude serialize more of it itself.
    private readonly HashSet<ObjectInstance> _notPlain = new(ReferenceEqualityComparer.Instance);

    // Whether Date.prototype still has the methods JSON.stringify calls on a Date, for the current JSON.stringify.
    private bool _datesPlain;

    /// <summary>
    /// <c>plainLength(value, gap, fresh)</c>: the exact length of <c>JSON.stringify(value, undefined, gap)</c> when serializing
    /// <paramref name="arguments"/>[0] can run no script (primitives other than BigInt, arrays without holes and
    /// ordinary objects with <c>Object.prototype</c> or no prototype, all of whose enumerable properties are data
    /// properties, and no <c>toJSON</c> on any of them or their prototypes); -1 when it could or the value is cyclic,
    /// and -2 when it is deeper than the host walks, so the prelude's guarded serializer takes over. Counting stops
    /// once the length exceeds the single allocation limit, and the runtime's constraints are checked as it goes.
    /// <c>fresh</c> starts a JSON.stringify call; the subtrees it then asks about may be answered from what it found.
    /// </summary>
    public JsValue JsonPlainLength(JsValue self, JsValue[] arguments)
    {
        if (arguments.Length > 2 && arguments[2].AsBoolean())
        {
            _notPlain.Clear();
        }

        if (HasOwn(_objectPrototype, ToJsonKey) || HasOwn(_arrayPrototype, ToJsonKey)
            || !ReferenceEquals(_arrayPrototype.Prototype, _objectPrototype))
        {
            return -1;
        }

        _datesPlain = true;
        for (var i = 0; i < DateKeys.Length; i++)
        {
            _datesPlain &= _dateMethods[i] is not null && IsData(_datePrototype, DateKeys[i], _dateMethods[i]);
        }

        var value = arguments.Length > 0 ? arguments[0] : JsValue.Undefined;
        if (value is ObjectInstance known && _notPlain.Contains(known))
        {
            return -1;
        }

        var gap = arguments.Length > 1 && arguments[1].IsString() ? arguments[1].AsString().Length : 0;
        var sizer = new JsonSizer(this, gap);
        if (sizer.Value(value, 0) != JsonKind.NotPlain)
        {
            return sizer.Length;
        }

        if (sizer.TooDeep)
        {
            return -2;
        }

        // The containers still open lead from the value to what is not plain.
        _notPlain.UnionWith(sizer.Open);
        return -1;
    }

    private enum JsonKind
    {
        Written,
        Undefined,
        NotPlain,
    }

    /// <summary>Counts what the native serializer would write for plain data, in the same order.</summary>
    private sealed class JsonSizer(GuardHost host, int gap)
    {
        // Deeper data is left to the prelude's serializer, which keeps its own stack: the native serializer recurses
        // per level and overflows the thread's stack (a process crash, not an exception) a few thousand levels down.
        private const int MaxDepth = 1_000;
        private const int CheckInterval = 4096;

        // 0000-01-01T00:00:00.000Z and 9999-12-31T23:59:59.999Z.
        private const double FirstFourDigitYear = -62_167_219_200_000d;
        private const double LastFourDigitYear = 253_402_300_799_999d;
        private readonly HashSet<ObjectInstance> _open = new(ReferenceEqualityComparer.Instance);
        private int _visits;

        public IEnumerable<ObjectInstance> Open => _open;

        public long Length { get; private set; }

        public bool TooDeep { get; private set; }

        public JsonKind Value(JsValue value, int depth)
        {
            if (++_visits % CheckInterval == 0)
            {
                host._engine.Constraints.Check();
            }

            switch (value.Type)
            {
                case Types.Null:
                    Length += 4;
                    return JsonKind.Written;
                case Types.Boolean:
                    Length += value.AsBoolean() ? 4 : 5;
                    return JsonKind.Written;
                case Types.String:
                    Length += FacadePrelude.QuotedLength(value.AsString());
                    return JsonKind.Written;
                case Types.Number:
                    Length += NumberLength(value);
                    return JsonKind.Written;
                case Types.Undefined:
                case Types.Symbol:
                    return JsonKind.Undefined;
                case Types.Object:
                    return value switch
                    {
                        JsArray array => Array(array, depth),
                        JsDate date => Date(date),
                        JsObject obj => Object(obj, depth),

                        // Functions, wrappers, errors, proxies, raw JSON, class instances, …
                        _ => JsonKind.NotPlain,
                    };
                default:
                    // BigInt: a TypeError, or a BigInt.prototype.toJSON.
                    return JsonKind.NotPlain;
            }
        }

        private JsonKind Array(JsArray array, int depth)
        {
            if (!ReferenceEquals(array.Prototype, host._arrayPrototype) || HasOwn(array, ToJsonKey) || !Enter(array, depth))
            {
                return JsonKind.NotPlain;
            }

            var length = TypeConverter.ToUint32(array.Get(LengthKey));
            if (length == 0)
            {
                Length += 2;
            }
            else
            {
                // The brackets and the commas, and with a gap a newline and an indent before every element and the ].
                Length += 1L + length + Indentation(length, depth);
                var dense = DenseElements(array);
                for (uint i = 0; i < length && Length <= host._maxChars; i++)
                {
                    // A hole reads the prototype chain and a getter runs script.
                    JsValue? element;
                    if (dense is not null)
                    {
                        element = i < (uint)dense.Length ? dense[i] : null;
                    }
                    else
                    {
                        var descriptor = array.GetOwnProperty(i);
                        element = descriptor == PropertyDescriptor.Undefined || descriptor.IsAccessorDescriptor() ? null : descriptor.Value;
                    }

                    if (element is null)
                    {
                        return JsonKind.NotPlain;
                    }

                    var kind = Value(element, depth + 1);
                    if (kind == JsonKind.NotPlain)
                    {
                        return JsonKind.NotPlain;
                    }

                    if (kind == JsonKind.Undefined)
                    {
                        Length += 4;
                    }
                }
            }

            _open.Remove(array);
            return JsonKind.Written;
        }

        private JsonKind Object(JsObject obj, int depth)
        {
            var prototype = obj.Prototype;
            if ((prototype is not null && !ReferenceEquals(prototype, host._objectPrototype)) || HasOwn(obj, ToJsonKey)
                || !Enter(obj, depth))
            {
                return JsonKind.NotPlain;
            }

            // A shape-mode object's keys come from its shape and its values from its slots, without a key list or a
            // descriptor per property; any other object's are read through its descriptors.
            long members = 0;
            var keys = LayoutProbes.ShapeKeysReadable ? ForInStringKeys(obj) : obj.GetOwnPropertyKeys(Types.String);
            var shaped = keys is JsValue[];
            for (var k = 0; k < keys.Count; k++)
            {
                if (Length > host._maxChars)
                {
                    break;
                }

                var key = keys[k];
                JsValue value;
                if (shaped)
                {
                    value = obj.Get(key);
                }
                else
                {
                    var descriptor = obj.GetOwnProperty(key);
                    if (descriptor == PropertyDescriptor.Undefined || !descriptor.Enumerable)
                    {
                        continue;
                    }

                    if (descriptor.IsAccessorDescriptor())
                    {
                        return JsonKind.NotPlain;
                    }

                    value = descriptor.Value;
                }

                var kind = Value(value, depth + 1);
                if (kind == JsonKind.NotPlain)
                {
                    return JsonKind.NotPlain;
                }

                if (kind == JsonKind.Written)
                {
                    // "key": with a space after the colon when there is a gap.
                    members++;
                    Length += FacadePrelude.QuotedLength(key.ToString()) + (gap > 0 ? 2 : 1);
                }
            }

            Length += members == 0 ? 2 : 1 + members + Indentation(members, depth);
            _open.Remove(obj);
            return JsonKind.Written;
        }

        // A Date whose toJSON, ToPrimitive, valueOf and toISOString are the originals (none of its own): its ISO text,
        // "YYYY-MM-DDTHH:mm:ss.sssZ" quoted, with a signed six-digit year outside 0000-9999, or null when invalid.
        private JsonKind Date(JsDate date)
        {
            if (!host._datesPlain || !ReferenceEquals(date.Prototype, host._datePrototype))
            {
                return JsonKind.NotPlain;
            }

            foreach (var key in DateKeys)
            {
                if (HasOwn(date, key))
                {
                    return JsonKind.NotPlain;
                }
            }

            var time = date.DateValue;
            Length += double.IsNaN(time) ? 4 : time is >= FirstFourDigitYear and <= LastFourDigitYear ? 26 : 29;
            return JsonKind.Written;
        }

        // A cycle is the prelude serializer's TypeError; deep data is its explicit stack's.
        private bool Enter(ObjectInstance value, int depth)
        {
            if (depth >= MaxDepth || !RuntimeHelpers.TryEnsureSufficientExecutionStack())
            {
                TooDeep = true;
                return false;
            }

            return _open.Add(value);
        }

        private long Indentation(long members, int depth) =>
            gap == 0 ? 0 : (members * (1 + ((depth + 1L) * gap))) + 1 + ((long)depth * gap);

        private static long NumberLength(JsValue value)
        {
            var number = value.AsNumber();
            if (!double.IsFinite(number))
            {
                return 4;
            }

            if (number == Math.Floor(number) && Math.Abs(number) < 1e15)
            {
                var integer = (long)number;
                long length = integer < 0 ? 2 : 1;
                for (var rest = Math.Abs(integer); rest >= 10; rest /= 10)
                {
                    length++;
                }

                return length;
            }

            return TypeConverter.ToString(value).Length;
        }
    }
}
