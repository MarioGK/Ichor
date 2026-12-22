using Jint;
using Jint.Native;
using Jint.Native.Array;
using Jint.Native.Object;
using Jint.Native.Symbol;
using Jint.Runtime;

namespace Noe.Events.Runtime;

internal sealed partial class GuardHost
{
    // elementKinds bits; the prelude's HOLE, LONG and OBJECT mirror them. A longer string converts or compares in
    // more than O(1) as far as a native loop checked every 10,000 elements is concerned.
    private const int KindHole = 1;
    private const int KindLong = 2;
    private const int KindObject = 4;
    private const int KindEmptyLike = 8;
    private const int LongString = 256;

    // Array.prototype.flat: deeper nesting is flattened in script; more element visits than this many per allowed
    // array element (a DAG of shared arrays) too.
    private const int MaxFlatDepth = 1_000;
    private const long FlatVisitsPerItem = 4;

    // Jint's Proxy exotic object is internal; IsArray of a proxy of an array is true and reading it runs traps.
    private static readonly Type? ProxyType = typeof(Engine).Assembly.GetType("Jint.Native.JsProxy");

    /// <summary>
    /// <c>arrayFromLength(items)</c>: the length of <paramref name="arguments"/>[0] when <c>Array.from</c> would read
    /// exactly its elements, in order, without running script, and <c>slice()</c> copies the same elements into a
    /// plain array: a dense array of data elements with the original <c>Array.prototype</c>, its original
    /// <c>@@iterator</c> and species (none of its own); -1 otherwise.
    /// </summary>
    public JsValue ArrayFromLength(JsValue self, JsValue[] arguments)
    {
        if (arguments.Length == 0 || arguments[0] is not JsArray array || !HasPlainSpecies(array)
            || HasOwn(array, GlobalSymbolRegistry.Iterator) || _arrayValues is null
            || !IsData(_arrayPrototype, GlobalSymbolRegistry.Iterator, _arrayValues) || DenseElements(array) is not { } elements)
        {
            return -1;
        }

        var length = TypeConverter.ToUint32(array.Get(LengthKey));
        if (length > (uint)elements.Length)
        {
            return -1;
        }

        for (var i = 0; i < length; i++)
        {
            if (elements[i] is null)
            {
                return -1;
            }

            if ((i & CheckMask) == CheckMask)
            {
                _engine.Constraints.Check();
            }
        }

        return length;
    }

    /// <summary>
    /// <c>flatLength(O, depth)</c>: the length of <c>O.flat(depth)</c> (counting stops past MaxArraySize) when the
    /// native flattens it without running script and within a bounded number of element visits: <c>O</c> is a dense
    /// array of data elements whose species is the original <c>Array</c>, every array it flattens is dense data too,
    /// and no proxy would be flattened; -1 otherwise (deep or shared nesting included).
    /// </summary>
    public JsValue FlatLength(JsValue self, JsValue[] arguments)
    {
        if (arguments.Length < 2 || arguments[0] is not JsArray root || !HasPlainSpecies(root)
            || !TryFlatFrame(root, arguments[1].IsNumber() ? arguments[1].AsNumber() : 1, out var frame))
        {
            return -1;
        }

        var frames = new Stack<FlatFrame>();
        long count = 0, visits = 0, visitLimit = FlatVisitsPerItem * _maxItems;
        while (true)
        {
            if (frame.Index >= frame.Length)
            {
                if (!frames.TryPop(out frame))
                {
                    return count;
                }

                continue;
            }

            if (++visits > visitLimit)
            {
                return -1;
            }

            if ((visits & CheckMask) == 0)
            {
                _engine.Constraints.Check();
            }

            var element = frame.Elements[frame.Index++];
            if (element is null)
            {
                return -1;
            }

            if (frame.Depth > 0 && element is ObjectInstance obj)
            {
                if (obj is JsArray inner)
                {
                    var depth = double.IsPositiveInfinity(frame.Depth) ? frame.Depth : frame.Depth - 1;
                    if (frames.Count >= MaxFlatDepth || !TryFlatFrame(inner, depth, out var next))
                    {
                        return -1;
                    }

                    frames.Push(frame);
                    frame = next;
                    continue;
                }

                // Any other IsArray object would be flattened too: a proxy (its traps), or Array.prototype, an
                // ArrayInstance that is not a JsArray and may hold elements (FX-EVSEC6 B-H1).
                if (obj is ArrayInstance || ProxyType is null || obj.GetType() == ProxyType)
                {
                    return -1;
                }
            }

            if (++count > _maxItems)
            {
                return count;
            }
        }
    }

    /// <summary>
    /// <c>elementKinds(O)</c>: -1 unless <paramref name="arguments"/>[0] is an array whose elements the host reads
    /// directly (a <c>JsArray</c> stored densely with only default data properties); otherwise HOLE when an index
    /// below its length has no element, LONG when an element is a string of more than 256 code units or a BigInt,
    /// and OBJECT when one is an object (FX-EVSEC6 A-H5).
    /// </summary>
    public JsValue ElementKinds(JsValue self, JsValue[] arguments)
    {
        if (arguments.Length == 0)
        {
            return -1;
        }

        if (arguments[0] is not JsArray array)
        {
            return IsEmptyArrayLike(arguments[0]) ? KindEmptyLike : -1;
        }

        if (DenseElements(array) is not { } elements)
        {
            return -1;
        }

        var length = TypeConverter.ToUint32(array.Get(LengthKey));
        var end = Math.Min(length, (uint)elements.Length);
        var kinds = length > end ? KindHole : 0;
        for (uint i = 0; i < end; i++)
        {
            if ((i & CheckMask) == CheckMask)
            {
                _engine.Constraints.Check();
            }

            var element = elements[i];
            if (element is null)
            {
                kinds |= KindHole;
            }
            else if (element is ObjectInstance)
            {
                kinds |= KindObject;
            }
            else if (element is JsString text ? text.Length > LongString : element.IsBigInt())
            {
                kinds |= KindLong;
            }
        }

        return kinds;
    }

    private bool IsEmptyArrayLike(JsValue value)
    {
        if (value.GetType() != typeof(JsObject))
        {
            return false;
        }

        var obj = (JsObject)value;
        var proto = obj.Prototype;
        if (proto is not null)
        {
            if (!ReferenceEquals(proto, _objectPrototype) || _objectPrototype.Prototype is not null)
            {
                return false;
            }

            var protoCount = 0;
            foreach (var (key, _) in _objectPrototype.GetOwnProperties())
            {
                if (++protoCount > 64)
                {
                    return false;
                }

                if (key.IsString())
                {
                    var keyText = key.AsString();
                    if (keyText.Length > 0 && char.IsAsciiDigit(keyText[0]))
                    {
                        return false;
                    }
                }
            }
        }

        var ownCount = 0;
        foreach (var (key, desc) in obj.GetOwnProperties())
        {
            if (++ownCount > 1 || key != LengthKey || !desc.IsDataDescriptor())
            {
                return false;
            }
        }

        return true;
    }

    // ArraySpeciesCreate(array, n) is new Array(n), reading only data properties.
    private bool HasPlainSpecies(JsArray array) =>
        ReferenceEquals(array.Prototype, _arrayPrototype) && !HasOwn(array, ConstructorKey)
        && IsData(_arrayPrototype, ConstructorKey, _arrayConstructor)
        && IsGetter(_arrayConstructor, GlobalSymbolRegistry.Species, _arraySpecies);

    private static bool TryFlatFrame(JsArray array, double depth, out FlatFrame frame)
    {
        frame = default;
        if (DenseElements(array) is not { } elements)
        {
            return false;
        }

        var length = TypeConverter.ToUint32(array.Get(LengthKey));
        if (length > (uint)elements.Length)
        {
            return false;
        }

        frame = new FlatFrame { Elements = elements, Length = length, Depth = depth };
        return true;
    }

    private struct FlatFrame
    {
        public JsValue?[] Elements;
        public uint Index;
        public uint Length;
        public double Depth;
    }
}
