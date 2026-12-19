using System.Buffers;
using System.Runtime.CompilerServices;
using System.Text;
using Jint;
using Jint.Native;
using Jint.Native.Array;
using Jint.Native.Object;
using Jint.Native.Symbol;
using Jint.Runtime;
using Jint.Runtime.Descriptors;
using Jint.Runtime.Interop;
using BindFunction = Jint.Native.Function.BindFunction;
using Identifier = Acornima.Ast.Identifier;
using RestElement = Acornima.Ast.RestElement;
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
/// the converted values to the saved original. Where the host can prove without running script that the original runs
/// none either and how long its result is, the original runs directly: plain data for <c>JSON.stringify</c> (measured
/// exactly by the host), a plain RegExp or primitive operands for <c>replace</c>/<c>replaceAll</c> (bounded by the
/// subject's length). Otherwise <c>JSON.stringify</c> is serialized by the prelude itself, one metered statement per
/// value (plain subtrees still natively), with the escaped length of every string computed by the host, and a regex
/// replacement is expanded and metered per match. Anything smaller is metered as before: the per-slice and whole-run
/// budgets stop the run at the next statement check or when the slice ends.
/// Constructors keep their prototype, statics and <c>instanceof</c>/<c>ArrayBuffer.isView</c> behavior; <c>DataView</c>
/// only views an existing buffer and is not wrapped, and <c>SharedArrayBuffer</c> is stripped above. Template literals
/// and <c>+</c> are syntax, not intrinsics: they cannot be wrapped, and Jint charges their deferred concatenation to the
/// slice's memory budget, which <c>EndSlice</c> enforces even on a slice's last statement.
/// Fixed-factor expansions (FX-EVSEC5 M2: <c>normalize</c>, the case mappings, <c>encodeURI</c>/
/// <c>encodeURIComponent</c> and <c>escape</c>) are refused the same way, from a host bound on what the code units of
/// the string can expand to, whenever their worst-case factor could exceed the limit.
/// </para>
/// <para>
/// Isolation (FX-EVSEC5 L1): <c>NoeEventsConfig.UntrustedHandlersOutOfProcess</c> is a reserved configuration flag,
/// defined, loaded and written by <c>Noe.Host/Config</c>, that does not yet start an out-of-process worker. Every script,
/// untrusted ones included, runs in the host's process under these guards and the runtime's budgets only; callers must
/// not assume any process isolation.
/// </para>
/// <para>
/// Native iteration guards (FX-EVSEC4 B1): a native loop over an iterator (<c>Promise.all</c>/<c>race</c>/<c>any</c>/
/// <c>allSettled</c>, <c>AggregateError</c>, the typed array constructors and <c>%TypedArray%.from</c>, the
/// <c>Set.prototype</c> set methods, <c>Math.sumPrecise</c>, the <c>Iterator.prototype</c> helpers,
/// <c>Iterator.zip</c> and <c>Intl.ListFormat</c>) runs no statement and queues no promise job while it steps a native
/// iterator (<c>Array.prototype.keys.call({ length: 2 ** 53 - 1 })</c>, or any iterator whose <c>next</c> is a native
/// such as <c>Object.prototype.valueOf.bind({ done: false })</c>), so neither the statement constraint nor the job hook
/// ever saw the wall clock, a cancellation or the memory budget. Each of them is handed a metered iterator instead: its
/// <c>next</c> is a script function, so every step of the source runs a statement and the runtime's constraint checks
/// (statements, slice time and memory, run CPU, allocation, wall time and cancellation) between any two steps;
/// consumers that accumulate the values also refuse more than <c>MaxArraySize</c> of them (a typed array, more than its
/// single allocation limit) with a <c>RangeError</c>. <c>%ArrayIteratorPrototype%.next</c> is a script function too,
/// which makes Jint step every built-in array iterator through it. String, Set and Map iterators are stepped natively
/// whatever their <c>next</c> is, but each step yields one value of a string or collection already built under the
/// budgets; the guarded <c>RegExp.prototype[Symbol.matchAll]</c> hands out an ordinary object stepped through a script
/// <c>%RegExpStringIteratorPrototype%.next</c>, since each of its steps runs an exec that can materialize captures as
/// long as the subject. Loops that resume through promise jobs (<c>Array.fromAsync</c>) are left alone.
/// </para>
/// <para>
/// Per-element native work (FX-EVSEC5 H1): Jint checks some native loops only every 10,000 items, which bounds them
/// only while each item costs O(1). Where an item can cost O(n) without running a statement, the loop is metered per
/// item instead. The callback of the <c>Array.prototype</c> and <c>%TypedArray%.prototype</c> callback methods (<c>map</c>,
/// <c>filter</c>, <c>flatMap</c>, <c>forEach</c>, <c>reduce</c>/<c>reduceRight</c>, the <c>find</c> family, <c>some</c>,
/// <c>every</c>, <c>sort</c>/<c>toSorted</c>), of <c>Map</c>/<c>Set</c> <c>forEach</c>, of <c>Object</c>/<c>Map</c>
/// <c>groupBy</c> and the map function of <c>Array.from</c>/<c>%TypedArray%.from</c> is called through a script function
/// unless it is one already: a native such as <c>Object.keys</c> or <c>encodeURIComponent</c> over shared references to
/// one large string ran O(n) work per element unchecked. <c>RegExp.prototype[Symbol.split]</c>,
/// <c>[Symbol.match]</c> and <c>[Symbol.replace]</c> keep the native only on paths that cannot materialize a capture
/// or a result per match before a check (the host decides from the RegExp and the subject: see <c>regExpInfo</c>), and
/// otherwise run the specification's loop in script, one metered statement per match or position. The script paths
/// cost about what Jint's exec allocates per match (roughly 1 KB). <c>Array.prototype.flat</c> runs natively only on
/// plain data whose element visits the host has counted (a DAG of shared arrays visits each one once per path), and in
/// script on an explicit stack otherwise. <c>Array.from</c> of a genuine dense array is the native <c>slice</c>
/// (the same copy, without a metered iterator step per element). <c>join</c> was already guarded (FX-EVSEC4 M1), and
/// a <c>String.prototype.split</c> by a string makes O(1)-sized slices per piece.
/// </para>
/// <para>
/// The registrations (FX-EVSEC5 H2) live in a prototype-free list of null-prototype records that only the prelude can
/// reach; <c>on</c> refuses more than <c>MaxArraySize</c> of them or a <c>list()</c> JSON larger than the single
/// allocation limit, and <c>list()</c> writes that JSON with counted loops over primitive strings only.
/// </para>
/// </remarks>
internal static class FacadePrelude
{
    public const string Source = """
(function (host, seed, opsJson, allocLimit, maxItems, jsonBrand, jsonQuotedLength, jsonPlainLength, regExpInfo, replaceAllLength,
  scriptCallable, expandedLength, arrayFromLength, flatLength) {
  'use strict';
  for (const name of ['__noe_host__', '__noe_seed__', '__noe_ops__', '__noe_alloc_limit__', '__noe_max_items__', '__noe_json_brand__',
    '__noe_json_quoted_length__', '__noe_json_plain_length__', '__noe_regexp_info__', '__noe_replace_all_length__',
    '__noe_script_callable__', '__noe_expanded_length__', '__noe_array_from_length__', '__noe_flat_length__', 'eval', 'Function', 'WeakRef', 'FinalizationRegistry',
    'SharedArrayBuffer', 'Atomics', 'ShadowRealm', 'importNamespace', 'clrHelper', 'tools', 'alta', 'mcp', 'workflow',
    'console', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval', 'queueMicrotask', 'fetch', 'require', 'process']) {
    try { delete globalThis[name]; } catch (e) { /* non-configurable: nothing to strip */ }
  }

  const imul = Math.imul;
  let state = seed >>> 0;
  const random = function random() {
    state = (state + 0x6D2B79F5) >>> 0;
    let t = state;
    t = imul(t ^ (t >>> 15), t | 1);
    t ^= t + imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  Object.defineProperty(Math, 'random', { value: random, writable: false, configurable: false, enumerable: false });

  // ---- Shared helpers: every intrinsic a guard calls is captured here, before any script runs --------------------------
  const apply = Reflect.apply, construct = Reflect.construct, defineProperty = Object.defineProperty;
  const getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor, ownKeys = Reflect.ownKeys;
  const setPrototypeOf = Object.setPrototypeOf, getPrototypeOf = Object.getPrototypeOf, create = Object.create;
  const toObjectOf = Object, trunc = Math.trunc, isArray = Array.isArray, keys = Object.keys;
  const freeze = Object.freeze, isFrozen = Object.isFrozen, objectPrototype = Object.prototype;
  const parse = JSON.parse, nativeStringify = JSON.stringify, nativeIsRawJSON = JSON.isRawJSON;
  const RangeErr = RangeError, TypeErr = TypeError, iteratorKey = Symbol.iterator, maxSafe = 9007199254740991;
  const toIntegerOrInfinity = (v) => {
    const n = +v;
    return n !== n ? 0 : (n === Infinity || n === -Infinity ? n : trunc(n));
  };
  const toLength = (v) => {
    const n = toIntegerOrInfinity(v);
    return n <= 0 ? 0 : (n > maxSafe ? maxSafe : n);
  };
  const toIndex = (v) => {
    if (v === undefined) return 0;
    const n = toIntegerOrInfinity(v);
    if (n < 0 || n > maxSafe) throw new RangeErr('Invalid array length');
    return n;
  };
  const toStr = (v) => (typeof v === 'string' ? v : `${v}`);
  const isObject = (v) => v !== null && (typeof v === 'object' || typeof v === 'function');
  const coercible = (v, what) => {
    if (v === undefined || v === null) throw new TypeErr(what + ' called on null or undefined');
    return v;
  };

  // A list no script can observe: no prototype, so no inherited accessor runs when it is written or read.
  const newList = () => {
    const list = [];
    setPrototypeOf(list, null);
    return list;
  };
  const refuse = (what, bytes) => {
    if (bytes > allocLimit) {
      throw new RangeErr(what + ': invalid length (' + bytes + ' bytes exceed the ' + allocLimit + '-byte single allocation limit)');
    }
  };

  // A result a guard collected in a newList, refused past MaxArraySize values and handed out as an ordinary array.
  const NativeArray = Array, arrayProto = NativeArray.prototype, nativeJoin = arrayProto.join;
  const tooManyValues = (what) => { throw new RangeErr(what + ': the result would hold more than ' + maxItems + ' values'); };
  const toArray = (list) => {
    setPrototypeOf(list, arrayProto);
    return list;
  };
  const noArgs = newList();
  freeze(noArgs);

  // IsConstructor without touching C: a proxy has [[Construct]] exactly when its target does, and its construct trap
  // (the only thing new runs on it) reads nothing from C.
  const NativeProxy = Proxy, speciesKey = Symbol.species;
  const constructProbe = create(null);
  constructProbe.construct = function () { return constructProbe; };
  const isConstructor = (C) => {
    if (typeof C !== 'function') return false;
    try {
      construct(new NativeProxy(C, constructProbe), noArgs);
      return true;
    } catch (e) {
      return false;
    }
  };
  const speciesConstructor = (O, defaultConstructor, what) => {
    const C = O.constructor;
    if (C === undefined) return defaultConstructor;
    if (!isObject(C)) throw new TypeErr(what + ': the constructor is not an object');
    const S = C[speciesKey];
    if (S === undefined || S === null) return defaultConstructor;
    if (isConstructor(S)) return S;
    throw new TypeErr(what + ': the constructor[Symbol.species] is not a constructor');
  };
  const arraySpeciesCreate = (O, length, what) => {
    if (!isArray(O)) return new NativeArray(length);
    let C = O.constructor;
    if (isObject(C)) {
      C = C[speciesKey];
      if (C === null) C = undefined;
    }

    if (C === undefined) return new NativeArray(length);
    if (!isConstructor(C)) throw new TypeErr(what + ': the constructor[Symbol.species] is not a constructor');
    return construct(C, [length]);
  };

  // A callback a native loop calls once per element (FX-EVSEC5 H1): a script function runs a statement on every call,
  // so the runtime's checks run between any two; any other callable (a native, a bound native, a proxy) is called
  // through a script function that forwards `this` and exactly the `arity` arguments the native passes.
  const stepped = (fn, arity) => {
    if (typeof fn !== 'function' || scriptCallable(fn)) return fn;
    switch (arity) {
      case 2: return function (a, b) { return this === undefined ? fn(a, b) : apply(fn, this, [a, b]); };
      case 3: return function (a, b, c) { return this === undefined ? fn(a, b, c) : apply(fn, this, [a, b, c]); };
      default: return function (a, b, c, d) { return this === undefined ? fn(a, b, c, d) : apply(fn, this, [a, b, c, d]); };
    }
  };
  const replaceMethodKey = (target, key, name, fn, length) => {
    defineProperty(fn, 'name', { value: name, writable: false, enumerable: false, configurable: true });
    defineProperty(fn, 'length', { value: length, writable: false, enumerable: false, configurable: true });
    defineProperty(target, key, { value: fn, writable: true, enumerable: false, configurable: true });
  };
  const replaceMethod = (target, name, fn, length) => replaceMethodKey(target, name, name, fn, length);
  const replaceConstructor = (Native, Guarded, length) => {
    for (const key of ownKeys(Native)) {
      if (key !== 'prototype' && key !== 'length' && key !== 'name') defineProperty(Guarded, key, getOwnPropertyDescriptor(Native, key));
    }

    setPrototypeOf(Guarded, getPrototypeOf(Native));
    defineProperty(Guarded, 'prototype', { value: Native.prototype, writable: false, enumerable: false, configurable: false });
    defineProperty(Guarded, 'name', { value: Native.name, writable: false, enumerable: false, configurable: true });
    defineProperty(Guarded, 'length', { value: length, writable: false, enumerable: false, configurable: true });
    defineProperty(Native.prototype, 'constructor', { value: Guarded, writable: true, enumerable: false, configurable: true });
    defineProperty(globalThis, Native.name, { value: Guarded, writable: true, enumerable: false, configurable: true });
  };

  // ---- Metered iteration (FX-EVSEC4 B1; see the remarks in FacadePrelude.cs) ------------------------------------------
  const doneResult = () => ({ value: undefined, done: true });
  const closeQuietly = (iterator) => {
    try {
      const method = iterator.return;
      if (method !== undefined && method !== null) apply(method, iterator, []);
    } catch (e) { /* like IteratorClose after a throw completion: the refusal stays the outcome */ }
  };
  const tooMany = (what, max, bytesPerItem, count) => {
    if (bytesPerItem > 0) refuse(what, count * bytesPerItem);
    throw new RangeErr(what + ': the iterable yielded more than ' + max + ' values');
  };

  // GetIterator: the source's @@iterator (or the method already read from it) called once, its result checked.
  const getIterator = (items, method, what) => {
    if (method === undefined) {
      if (items === undefined || items === null) throw new TypeErr(what + ': ' + items + ' is not iterable');
      method = items[iteratorKey];
      if (method === undefined || method === null) throw new TypeErr(what + ': the argument is not iterable');
    }

    const iterator = apply(method, items, []);
    if (!isObject(iterator)) throw new TypeErr(what + ': the iterator is not an object');
    return iterator;
  };

  // An iterator over `iterator` whose `next` is script: every step runs a statement, so every constraint is checked
  // between two steps. It refuses more than `max` values (closing the source first) and forwards `return`.
  const meteredSteps = (iterator, nextMethod, what, max, bytesPerItem) => {
    let count = 0;
    const steps = create(null);
    steps.next = function next() {
      // A consumer asks again only after a value: past `max` calls, more than `max` values were yielded.
      if (count > max) {
        closeQuietly(iterator);
        tooMany(what, max, bytesPerItem, count);
      }

      count++;
      return apply(nextMethod, iterator, []);
    };
    steps.return = function () {
      const method = iterator.return;
      return method === undefined || method === null ? doneResult() : apply(method, iterator, []);
    };
    return steps;
  };

  // An iterable a native consumer gets instead of `items`: the consumer's own GetIterator reads the source's iterator
  // (at the moment the specification reads it) and steps it through meteredSteps.
  const meteredIterable = (items, what, max, bytesPerItem, method) => {
    const iterable = create(null);
    iterable[iteratorKey] = function () {
      const iterator = getIterator(items, method, what);
      return meteredSteps(iterator, iterator.next, what, max, bytesPerItem);
    };
    return iterable;
  };

  // Collect an iterable's values in script (one metered statement per step), at most `max` of them; `check` sees each
  // value and may refuse it (the source is closed first).
  const drainIterable = (items, what, max, check) => {
    const iterator = getIterator(items, undefined, what);
    const nextMethod = iterator.next;
    const values = newList();
    for (let count = 0; ; count++) {
      const step = apply(nextMethod, iterator, []);
      if (!isObject(step)) throw new TypeErr(what + ': the iterator result is not an object');
      if (step.done) return values;
      const value = step.value;
      if (count >= max) {
        closeQuietly(iterator);
        tooMany(what, max, 0, count + 1);
      }

      if (check !== undefined) {
        try {
          check(value);
        } catch (e) {
          closeQuietly(iterator);
          throw e;
        }
      }

      values[count] = value;
    }
  };

  // An iterable over values already collected, stepped in script.
  const listIterable = (values) => {
    const iterable = create(null);
    iterable[iteratorKey] = function () {
      let index = 0;
      const steps = create(null);
      steps.next = function next() { return index < values.length ? { value: values[index++], done: false } : doneResult(); };
      return steps;
    };
    return iterable;
  };

  // Jint steps a built-in array iterator natively while its `next` is the original: a script `next` makes every step
  // of every array iterator (Array.prototype.keys.call({ length: 2 ** 53 - 1 }) included) run a statement.
  const arrayIteratorProto = getPrototypeOf([][iteratorKey]());
  const nativeArrayIteratorNext = arrayIteratorProto.next;
  replaceMethod(arrayIteratorProto, 'next', { next() { return apply(nativeArrayIteratorNext, this, []); } }.next, 0);

  const NativePromise = Promise;
  for (const name of ['all', 'allSettled', 'any', 'race']) {
    const native = NativePromise[name];
    if (typeof native !== 'function') continue;
    const what = 'Promise.' + name;
    replaceMethod(NativePromise, name, { [name](iterable) { return apply(native, this, [meteredIterable(iterable, what, maxItems, 0)]); } }[name], 1);
  }

  if (typeof AggregateError === 'function') {
    const NativeAggregateError = AggregateError;
    const GuardedAggregateError = function AggregateError(errors, message, options) {
      const target = new.target === undefined ? GuardedAggregateError : new.target;
      return construct(NativeAggregateError, [meteredIterable(errors, 'AggregateError', maxItems, 0), message, options], target);
    };
    replaceConstructor(NativeAggregateError, GuardedAggregateError, 2);
  }

  const nativeSumPrecise = Math.sumPrecise;
  if (typeof nativeSumPrecise === 'function') {
    replaceMethod(Math, 'sumPrecise', { sumPrecise(items) { return apply(nativeSumPrecise, this, [meteredIterable(items, 'Math.sumPrecise', Infinity, 0)]); } }.sumPrecise, 1);
  }

  // Set methods: GetSetRecord in script (each of `size`, `has`, `keys` read and converted once), handing the native a
  // record whose `has` and `keys` call the originals on `other` and whose keys iterator is metered.
  const setProto = Set.prototype, setSizeOf = getOwnPropertyDescriptor(setProto, 'size').get;
  const NativeSet = Set, setHas = setProto.has, setAdd = setProto.add, setDelete = setProto.delete;
  const setRecord = (other, what) => {
    if (!isObject(other)) throw new TypeErr(what + ': the argument is not an object');
    const numSize = +other.size;
    if (numSize !== numSize) throw new TypeErr(what + ": the argument's size is not a number");
    const intSize = toIntegerOrInfinity(numSize);
    if (intSize < 0) throw new RangeErr(what + ": the argument's size is negative");
    const hasMethod = other.has;
    if (typeof hasMethod !== 'function') throw new TypeErr(what + ": the argument's has is not a function");
    const keysMethod = other.keys;
    if (typeof keysMethod !== 'function') throw new TypeErr(what + ": the argument's keys is not a function");
    const record = create(null);
    record.size = intSize;
    record.has = function has(value) { return apply(hasMethod, other, [value]); };
    record.keys = function keys() {
      const iterator = apply(keysMethod, other, []);
      if (!isObject(iterator)) throw new TypeErr(what + ": the argument's keys() is not an object");
      const nextMethod = iterator.next;
      if (typeof nextMethod !== 'function') throw new TypeErr(what + ": the argument's keys().next is not a function");
      return meteredSteps(iterator, nextMethod, what, Infinity, 0);
    };
    return record;
  };
  for (const name of ['union', 'intersection', 'difference', 'symmetricDifference', 'isSubsetOf', 'isSupersetOf', 'isDisjointFrom']) {
    const native = setProto[name];
    if (typeof native !== 'function') continue;
    const what = 'Set.prototype.' + name;
    replaceMethod(setProto, name, { [name](other) {
      apply(setSizeOf, this, []);
      return apply(native, this, [setRecord(other, what)]);
    } }[name], 1);
  }

  // Iterator helpers step `this` through a metered record (GetIteratorDirect: `next` read once).
  const iteratorProto = getPrototypeOf(arrayIteratorProto);
  for (const name of ['chunks', 'drop', 'every', 'filter', 'find', 'flatMap', 'forEach', 'includes', 'join', 'map', 'reduce',
    'some', 'take', 'toArray', 'windows']) {
    const native = iteratorProto[name];
    if (typeof native !== 'function') continue;
    const what = 'Iterator.prototype.' + name;
    replaceMethod(iteratorProto, name, { [name](...args) {
      return apply(native, isObject(this) ? meteredSteps(this, this.next, what, Infinity, 0) : this, args);
    } }[name], native.length);
  }

  if (typeof Iterator === 'function' && typeof Iterator.zip === 'function') {
    const nativeZip = Iterator.zip;
    replaceMethod(Iterator, 'zip', { zip(iterables, options) {
      return apply(nativeZip, this, [isObject(iterables) ? meteredIterable(iterables, 'Iterator.zip', maxItems, 0) : iterables, options]);
    } }.zip, nativeZip.length);
  }

  if (typeof Intl === 'object' && Intl !== null && typeof Intl.ListFormat === 'function') {
    const listFormatProto = Intl.ListFormat.prototype;
    const nativeFormat = listFormatProto.format, nativeFormatToParts = listFormatProto.formatToParts;
    const nativeResolvedOptions = listFormatProto.resolvedOptions;

    // StringListFromIterable drained in script; `format` joins the strings with separators of at most 16 characters.
    const stringList = (self, list, what, joined) => {
      apply(nativeResolvedOptions, self, []);
      if (list === undefined) return undefined;
      let chars = 0;
      return listIterable(drainIterable(list, what, maxItems, (value) => {
        if (typeof value !== 'string') throw new TypeErr(what + ': the iterable yielded a value that is not a string');
        if (joined) {
          chars += value.length + 16;
          refuse(what, chars * 2);
        }
      }));
    };
    if (typeof nativeFormat === 'function') {
      replaceMethod(listFormatProto, 'format', { format(list) {
        return apply(nativeFormat, this, [stringList(this, list, 'Intl.ListFormat.prototype.format', true)]);
      } }.format, 1);
    }

    if (typeof nativeFormatToParts === 'function') {
      replaceMethod(listFormatProto, 'formatToParts', { formatToParts(list) {
        return apply(nativeFormatToParts, this, [stringList(this, list, 'Intl.ListFormat.prototype.formatToParts', false)]);
      } }.formatToParts, 1);
    }
  }

  // ---- String results: two bytes per UTF-16 code unit ---------------------------------------------------------------
  const stringProto = String.prototype;
  const nativeRepeat = stringProto.repeat, nativePadStart = stringProto.padStart, nativePadEnd = stringProto.padEnd;
  const nativeConcat = stringProto.concat, nativeReplace = stringProto.replace, nativeReplaceAll = stringProto.replaceAll;
  const nativeIndexOf = stringProto.indexOf, nativeSlice = stringProto.slice;
  const indexOf = (s, search, from) => apply(nativeIndexOf, s, [search, from]);
  const slice = (s, start, end) => apply(nativeSlice, s, end === undefined ? [start] : [start, end]);
  const pad = (self, maxLength, fillString, native, what) => {
    const s = toStr(coercible(self, what));
    const max = toLength(maxLength);
    if (max <= s.length) return s;
    const fill = fillString === undefined ? ' ' : toStr(fillString);
    if (fill.length === 0) return s;
    refuse(what, max * 2);
    return apply(native, s, [max, fill]);
  };

  // The length of GetSubstitution(matched, str, p, «», undefined, template) for a string search of `searchLength`
  // characters is base + back * p + quote * (str.length - p - searchLength): $$ is one character, $& the match, $` and
  // $' the text before and after it, and every other $ sequence is literal (a string search has no captures).
  const substitutionShape = (template, searchLength) => {
    const shape = create(null);
    shape.base = template.length;
    shape.back = 0;
    shape.quote = 0;
    for (let d = indexOf(template, '$', 0); d !== -1 && d + 1 < template.length; d = indexOf(template, '$', d)) {
      const c = template[d + 1];
      if (c === '$') { shape.base -= 1; d += 2; }
      else if (c === '&') { shape.base += searchLength - 2; d += 2; }
      else if (c === '`') { shape.base -= 2; shape.back++; d += 2; }
      else if (c === "'") { shape.base -= 2; shape.quote++; d += 2; }
      else d += 1;
    }

    return shape;
  };

  // String.prototype.replace/replaceAll with a string search: the result length is known from the match positions,
  // counted in script only when the cheap bound could exceed the limit. A replacer function is metered per call.
  const replaceString = (self, searchValue, replaceValue, all) => {
    // Primitive operands run no script (a String.prototype[Symbol.replace] would return its own result as is) and the
    // native builds the result in one pass: when even a match at every position stays under the limit, it runs as is.
    if (typeof self === 'string' && typeof searchValue === 'string' && typeof replaceValue === 'string') {
      const n = self.length, perMatch = indexOf(replaceValue, '$', 0) === -1 ? replaceValue.length : replaceValue.length * (n + 1);
      if ((n + ((all ? n + 1 : 1) * perMatch)) * 2 <= allocLimit) return apply(all ? nativeReplaceAll : nativeReplace, self, [searchValue, replaceValue]);
    }

    const what = all ? 'String.prototype.replaceAll' : 'String.prototype.replace';
    const O = coercible(self, what);
    if (searchValue !== undefined && searchValue !== null) {
      if (all && isRegExp(searchValue)) {
        const flags = coercible(searchValue.flags, what);
        if (indexOf(toStr(flags), 'g', 0) === -1) throw new TypeErr(what + ' must be called with a global RegExp');
      }

      const replacer = searchValue[replaceKey];
      if (replacer !== undefined && replacer !== null) return apply(replacer, searchValue, [O, replaceValue]);
    }

    const string = toStr(O), searchString = toStr(searchValue);
    const functional = typeof replaceValue === 'function';
    const replacement = functional ? replaceValue : toStr(replaceValue);
    const length = string.length, searchLength = searchString.length;
    const first = indexOf(string, searchString, 0);
    if (first === -1) return string;
    const native = all ? nativeReplaceAll : nativeReplace;
    if (functional) {
      const matches = all ? replaceAllLength(string, searchString, searchLength + 1, 0, 0, true) - length : 1;

      // Called once per match: kept to plain calls and compares, so a replacer called 1e5 times costs little more than
      // the replacer itself (a direct call passes `this` undefined, like the native).
      let seen = 0, delta = 0;
      const metered = function (matched, position, str) {
        let result = replacement(matched, position, str);
        if (typeof result !== 'string') result = toStr(result);
        const end = position + delta + result.length;
        if (end * 2 > allocLimit) refuse(what, end * 2);
        delta += result.length - searchLength;
        if (++seen === matches && (length + delta) * 2 > allocLimit) refuse(what, (length + delta) * 2);
        return result;
      };
      return apply(native, string, [searchString, metered]);
    }

    const shape = substitutionShape(replacement, searchLength);
    const growth = shape.base - searchLength;
    let total;
    if (!all) {
      total = length + growth + shape.back * first + shape.quote * (length - first - searchLength);
    } else if (searchLength === 0) {
      // Every position 0..length matches: the $` and $' texts sum to length (length + 1) / 2 characters each.
      total = length + ((length + 1) * growth) + ((shape.back + shape.quote) * (length * (length + 1) / 2));
    } else {
      total = length + (trunc(length / searchLength) * (growth + ((shape.back + shape.quote) * length)));
      if (total * 2 > allocLimit) total = replaceAllLength(string, searchString, shape.base, shape.back, shape.quote, false);
    }

    refuse(what, total * 2);
    return apply(native, string, [searchString, replacement]);
  };

  const stringGuards = {
    repeat(count) {
      const s = toStr(coercible(this, 'String.prototype.repeat'));
      const n = toIntegerOrInfinity(count);
      if (n > 0 && n !== Infinity && s.length > 0) refuse('String.prototype.repeat', s.length * n * 2);
      return apply(nativeRepeat, s, [n]);
    },
    padStart(maxLength, fillString) { return pad(this, maxLength, fillString, nativePadStart, 'String.prototype.padStart'); },
    padEnd(maxLength, fillString) { return pad(this, maxLength, fillString, nativePadEnd, 'String.prototype.padEnd'); },
    concat(...args) {
      const s = toStr(coercible(this, 'String.prototype.concat'));
      const parts = newList();
      let chars = s.length;
      for (let i = 0; i < args.length; i++) {
        const part = toStr(args[i]);
        chars += part.length;
        refuse('String.prototype.concat', chars * 2);
        parts[i] = part;
      }

      return apply(nativeConcat, s, parts);
    },
    replace(searchValue, replaceValue) { return replaceString(this, searchValue, replaceValue, false); },
    replaceAll(searchValue, replaceValue) { return replaceString(this, searchValue, replaceValue, true); },
    raw(template, ...substitutions) {
      const what = 'String.raw';
      const cooked = toObjectOf(coercible(template, what));
      const literals = toObjectOf(coercible(cooked.raw, what));
      const literalCount = toLength(literals.length);
      const parts = newList();
      let count = 0, chars = 0;
      for (let index = 0; index < literalCount; index++) {
        const literal = toStr(literals[index]);
        chars += literal.length;
        if (chars * 2 > allocLimit) refuse(what, chars * 2);
        parts[count++] = literal;
        if (index + 1 < literalCount && index < substitutions.length) {
          const substitution = toStr(substitutions[index]);
          chars += substitution.length;
          if (chars * 2 > allocLimit) refuse(what, chars * 2);
          parts[count++] = substitution;
        }
      }

      // Joined once: nothing but the result is allocated.
      return count === 0 ? '' : apply(nativeJoin, parts, ['']);
    },
  };
  replaceMethod(stringProto, 'repeat', stringGuards.repeat, 1);
  replaceMethod(stringProto, 'padStart', stringGuards.padStart, 1);
  replaceMethod(stringProto, 'padEnd', stringGuards.padEnd, 1);
  replaceMethod(stringProto, 'concat', stringGuards.concat, 1);
  replaceMethod(stringProto, 'replace', stringGuards.replace, 2);
  if (typeof nativeReplaceAll === 'function') replaceMethod(stringProto, 'replaceAll', stringGuards.replaceAll, 2);
  replaceMethod(String, 'raw', stringGuards.raw, 1);

  // Fixed-factor expansions (FX-EVSEC5 M2): one native call grows a string by at most a fixed factor per code unit
  // (NFKC/NFKD 18, URI encoding 9, escape 6, NFC/NFD 4, case mapping 3). When even that stays under the limit the
  // native runs as is; otherwise the host bounds the result from the actual code units and the guard refuses before it.
  const expandable = (s, factor, kind, what) => {
    if (s.length * factor * 2 > allocLimit) refuse(what, expandedLength(s, kind) * 2);
  };
  const nativeNormalize = stringProto.normalize;
  const normalizeKinds = create(null);
  normalizeKinds.NFC = 4;
  normalizeKinds.NFD = 5;
  normalizeKinds.NFKC = 6;
  normalizeKinds.NFKD = 7;
  const expansionGuards = {
    normalize(form) {
      const what = 'String.prototype.normalize';
      const s = toStr(coercible(this, what));
      const f = form === undefined ? 'NFC' : toStr(form);
      const kind = normalizeKinds[f];
      if (kind !== undefined) expandable(s, kind < 6 ? 4 : 18, kind, what);
      return apply(nativeNormalize, s, [f]);
    },
  };
  if (typeof nativeNormalize === 'function') replaceMethod(stringProto, 'normalize', expansionGuards.normalize, 0);
  for (const name of ['toUpperCase', 'toLowerCase', 'toLocaleUpperCase', 'toLocaleLowerCase']) {
    const native = stringProto[name];
    if (typeof native !== 'function') continue;
    const what = 'String.prototype.' + name, locale = name === 'toLocaleUpperCase' || name === 'toLocaleLowerCase';
    replaceMethod(stringProto, name, { [name](locales) {
      const s = toStr(coercible(this, what));
      expandable(s, 3, 3, what);
      return apply(native, s, locale ? [locales] : noArgs);
    } }[name], native.length);
  }
  for (const name of ['encodeURI', 'encodeURIComponent', 'escape']) {
    const native = globalThis[name];
    if (typeof native !== 'function') continue;
    const escape = name === 'escape';
    replaceMethod(globalThis, name, { [name](value) {
      const s = toStr(value);
      expandable(s, escape ? 6 : 9, escape ? 2 : 1, name);
      return apply(native, undefined, [s]);
    } }[name], 1);
  }

  // ---- RegExp (FX-EVSEC4 M1, FX-EVSEC5 H1/L3) ------------------------------------------------------------------------
  // regExpInfo(rx, S) describes a RegExp whose native methods run no script (an own lastIndex only, the original
  // prototype, exec and flag getters): PLAIN, its flags, the engine Jint picks for S (DOTNET: .NET's Regex; otherwise
  // Jint's own engine, used for u/v and as the case-folding fallback CASEFOLD) and whether it captures; SPECIES when the
  // native's Construct(SpeciesConstructor(rx), …) is the original RegExp and reads no accessor either. The capture count
  // (exact for DOTNET, an over-count otherwise) is in the bits above 255. A native call that runs no script but could
  // materialize a capture per match, or a result per match before its first check, is taken over by script that runs
  // one metered statement per match.
  const PLAIN = 1, GLOBAL = 2, STICKY = 4, UNICODE = 8, DOTNET = 16, CASEFOLD = 32, CAPTURES = 64, SPECIES = 128;
  const NativeRegExp = RegExp, regExpProto = NativeRegExp.prototype, nativeExec = regExpProto.exec;
  const replaceKey = Symbol.replace, matchKey = Symbol.match, matchAllKey = Symbol.matchAll, splitKey = Symbol.split;
  const nativeCharCodeAt = stringProto.charCodeAt;
  const regExpSourceOf = getOwnPropertyDescriptor(regExpProto, 'source').get;
  const nativeRegExpReplace = regExpProto[replaceKey], nativeRegExpMatch = regExpProto[matchKey];
  const nativeRegExpMatchAll = regExpProto[matchAllKey], nativeRegExpSplit = regExpProto[splitKey];
  const isRegExp = (v) => {
    if (!isObject(v)) return false;
    const matcher = v[matchKey];
    if (matcher !== undefined) return !!matcher;
    try { apply(regExpSourceOf, v, []); } catch (e) { return false; }
    return v !== regExpProto;
  };
  const isDigit = (c) => c >= '0' && c <= '9' && c.length === 1;
  const getSubstitution = (matched, str, position, args, captureCount, groups, template, before, what) => {
    if (groups !== undefined) groups = toObjectOf(coercible(groups, what));
    const parts = newList();
    let n = 0, chars = before, last = 0;
    const templateLength = template.length;
    for (let d = indexOf(template, '$', 0); d !== -1 && d + 1 < templateLength; ) {
      const c = template[d + 1];
      let ref = 2, rep;
      if (c === '$') {
        rep = '$';
      } else if (c === '`') {
        rep = slice(str, 0, position);
      } else if (c === '&') {
        rep = matched;
      } else if (c === "'") {
        const tail = position + matched.length;
        rep = tail >= str.length ? '' : slice(str, tail);
      } else if (isDigit(c)) {
        let index = c - 0;
        if (d + 2 < templateLength && isDigit(template[d + 2])) {
          const two = (index * 10) + (template[d + 2] - 0);
          if (two <= captureCount) {
            index = two;
            ref = 3;
          }
        }

        if (index >= 1 && index <= captureCount) {
          const capture = args[index];
          rep = capture === undefined ? '' : capture;
        }
      } else if (c === '<') {
        const gt = indexOf(template, '>', d + 2);
        if (gt !== -1 && groups !== undefined) {
          ref = gt + 1 - d;
          const capture = groups[slice(template, d + 2, gt)];
          rep = capture === undefined ? '' : toStr(capture);
        }
      } else {
        ref = 1;
      }

      if (rep !== undefined) {
        chars += (d - last) + rep.length;
        refuse(what, chars * 2);
        parts[n++] = slice(template, last, d);
        parts[n++] = rep;
        last = d + ref;
      }

      d = indexOf(template, '$', d + ref);
    }

    refuse(what, (chars + templateLength - last) * 2);
    if (n === 0) return template;
    parts[n++] = slice(template, last);
    return apply(nativeJoin, parts, ['']);
  };
  // RegExpExec and AdvanceStringIndex, as the specification's RegExp methods use them.
  const regExpExec = (R, S, what) => {
    const exec = R.exec;
    if (typeof exec === 'function') {
      const result = apply(exec, R, [S]);
      if (result !== null && !isObject(result)) throw new TypeErr(what + ': exec returned neither an object nor null');
      return result;
    }

    return apply(nativeExec, R, [S]);
  };
  const advanceStringIndex = (S, index, unicode) => {
    if (!unicode || index + 1 >= S.length) return index + 1;
    const lead = apply(nativeCharCodeAt, S, [index]);
    if (lead < 0xD800 || lead > 0xDBFF) return index + 1;
    const trail = apply(nativeCharCodeAt, S, [index + 1]);
    return trail >= 0xDC00 && trail <= 0xDFFF ? index + 2 : index + 1;
  };
  const hasFlag = (flags, flag) => indexOf(flags, flag, 0) !== -1;

  // The rest of RegExp.prototype[Symbol.replace], in script, metered per match: every exec result collected first, then
  // each replacement computed and the result assembled; the result, its unmatched tail included, is refused before it
  // is joined. A plain RegExp (regExpInfo) runs no script while it matches and its exec results are ordinary arrays of
  // strings: with a template its matches are replaced as they are found (nothing could observe the difference), the
  // per-match work is kept to plain operations, and a template without $ reads no captures.
  const replaceInScript = (rx, S, functional, replaceValue, plain, what) => {
    const lengthS = S.length;
    const flags = toStr(rx.flags);
    const global = hasFlag(flags, 'g');
    let fullUnicode = false;
    if (global) {
      fullUnicode = hasFlag(flags, 'u') || hasFlag(flags, 'v');
      rx.lastIndex = 0;
    }

    const execArgs = newList(), sliceArgs = newList();
    execArgs[0] = S;
    const streaming = plain && !functional, lean = streaming && indexOf(replaceValue, '$', 0) === -1;
    const results = newList();
    let resultCount = 0;
    if (!streaming) {
      for (;;) {
        const result = plain ? apply(nativeExec, rx, execArgs) : regExpExec(rx, S, what);
        if (result === null) break;
        if (resultCount >= maxItems) tooManyValues(what);
        results[resultCount++] = result;
        if (!global) break;
        const matchStr = toStr(result[0]);
        if (matchStr === '') rx.lastIndex = advanceStringIndex(S, toLength(rx.lastIndex), fullUnicode);
      }
    }

    const parts = newList();
    let partCount = 0, written = 0, nextSource = 0, chunks, chunkCount = 0;
    for (let r = 0; ; r++) {
      let result;
      if (streaming) {
        if (r > 0 && !global) break;
        result = apply(nativeExec, rx, execArgs);
        if (result === null) break;
        if (global && result[0] === '') rx.lastIndex = advanceStringIndex(S, rx.lastIndex, fullUnicode);
      } else {
        if (r >= resultCount) break;
        result = results[r];
        results[r] = undefined;
      }

      let captureCount, matched, position;
      if (plain) {
        captureCount = result.length - 1;
        matched = result[0];
        position = result.index;
      } else {
        const resultLength = toLength(result.length);
        captureCount = resultLength > 0 ? resultLength - 1 : 0;
        matched = toStr(result[0]);
        position = toIntegerOrInfinity(result.index);
        position = position < 0 ? 0 : (position > lengthS ? lengthS : position);
      }

      const kept = position >= nextSource;
      const before = kept ? written + (position - nextSource) : written;
      let replacement;
      if (lean) {
        replacement = replaceValue;
      } else if (functional && plain && captureCount === 0) {
        replacement = replaceValue(matched, position, S);
        if (typeof replacement !== 'string') replacement = toStr(replacement);
      } else {
        const captures = newList();
        captures[0] = matched;
        for (let n = 1; n <= captureCount; n++) {
          const capture = result[n];
          captures[n] = capture === undefined || plain ? capture : toStr(capture);
        }

        const groups = result.groups;
        if (functional) {
          captures[captureCount + 1] = position;
          captures[captureCount + 2] = S;
          if (groups !== undefined) captures[captureCount + 3] = groups;
          replacement = toStr(apply(replaceValue, undefined, captures));
        } else {
          replacement = getSubstitution(matched, S, position, captures, captureCount, groups, replaceValue, before, what);
        }
      }

      if (kept) {
        written = before + replacement.length;
        if (written * 2 > allocLimit) refuse(what, written * 2);
        if (position > nextSource) {
          sliceArgs[0] = nextSource;
          sliceArgs[1] = position;
          parts[partCount++] = apply(nativeSlice, S, sliceArgs);
        }

        parts[partCount++] = replacement;
        nextSource = position + matched.length;
        if (partCount >= 4096) {
          if (chunks === undefined) chunks = newList();
          chunks[chunkCount++] = apply(nativeJoin, parts, ['']);
          parts.length = 0;
          partCount = 0;
        }
      }
    }

    if (nextSource < lengthS) {
      refuse(what, (written + (lengthS - nextSource)) * 2);
      parts[partCount++] = slice(S, nextSource);
    }

    if (chunks === undefined) return partCount === 0 ? '' : apply(nativeJoin, parts, ['']);
    if (partCount > 0) chunks[chunkCount++] = apply(nativeJoin, parts, ['']);
    return apply(nativeJoin, chunks, ['']);
  };

  // A RegExp String Iterator handed out by the guarded [Symbol.matchAll] is an ordinary object: Jint steps a genuine
  // one natively whatever its next is, and this one through the script next below, one statement per match.
  const regExpStringIteratorProto = getPrototypeOf(apply(nativeRegExpMatchAll, /(?:)/g, ['']));
  const nativeRegExpStringNext = regExpStringIteratorProto.next;
  const NativeWeakMap = WeakMap, weakMapGet = WeakMap.prototype.get, weakMapSet = WeakMap.prototype.set;
  const regExpStringIterators = new NativeWeakMap();
  replaceMethod(regExpStringIteratorProto, 'next', { next() {
    const iterator = apply(weakMapGet, regExpStringIterators, [this]);
    return apply(nativeRegExpStringNext, iterator === undefined ? this : iterator, noArgs);
  } }.next, 0);

  const regExpGuards = {
    [replaceKey](string, replaceValue) {
      const rx = this;
      if (!isObject(rx)) return apply(nativeRegExpReplace, rx, [string, replaceValue]);
      const what = 'RegExp.prototype[Symbol.replace]';
      const S = toStr(string);
      const functional = typeof replaceValue === 'function';
      const template = functional ? undefined : toStr(replaceValue);
      const literal = !functional && indexOf(template, '$', 0) === -1;
      const info = regExpInfo(rx, S);
      if ((info & PLAIN) === 0) return replaceInScript(rx, S, functional, functional ? replaceValue : template, false, what);

      // The native's one-pass paths: one match, .NET's Regex.Replace, or Jint's own engine with a literal template and
      // nothing captured. Each match adds the template, or with $ references at most S.length + 1 characters per
      // template character.
      const n = S.length, global = (info & GLOBAL) !== 0, engine = info & (DOTNET | UNICODE | CASEFOLD | STICKY);
      if (!functional && (!global
        || (literal && (engine === DOTNET || ((engine & (DOTNET | STICKY)) === 0 && (info & CAPTURES) === 0))))) {
        const bound = n + ((global ? n + 1 : 1) * (literal ? template.length : template.length * (n + 1)));
        if (bound * 2 <= allocLimit) return apply(nativeRegExpReplace, rx, [S, template]);
      }

      // Any other global match on Jint's engine (sticky, Unicode, case folding) would collect every match, captures
      // included, before the first check: script.
      if (global && engine !== DOTNET) return replaceInScript(rx, S, functional, functional ? replaceValue : template, true, what);

      // One match, or .NET's Regex.Replace calling back per match: the replacement is computed (a template expanded by
      // GetSubstitution) and metered in the callback, which refuses once the part written so far plus the unmatched
      // rest of S exceeds the limit (later matches can only replace that rest).
      let written = 0, nextSource = 0;
      const account = (matched, position, replacement) => {
        if (position >= nextSource) {
          written += (position - nextSource) + replacement.length;
          nextSource = position + matched.length;
          const prospective = written + (n > nextSource ? n - nextSource : 0);
          if (prospective * 2 > allocLimit) refuse(what, prospective * 2);
        }

        return replacement;
      };
      if ((info & (DOTNET | CAPTURES)) === DOTNET) {
        // No captures: the native passes exactly «matched, position, S».
        return apply(nativeRegExpReplace, rx, [S, function (matched, position, str) {
          if (literal) return account(matched, position, template);
          if (functional) {
            const result = replaceValue(matched, position, str);
            return account(matched, position, typeof result === 'string' ? result : toStr(result));
          }

          const before = position >= nextSource ? written + (position - nextSource) : written;
          return account(matched, position, getSubstitution(matched, S, position, undefined, 0, undefined, template, before, what));
        }]);
      }

      // Called with «matched, ...captures, position, S» and the named groups when the match has them.
      return apply(nativeRegExpReplace, rx, [S, function (...args) {
        const count = args.length;
        const positionIndex = typeof args[count - 1] === 'string' && typeof args[count - 2] === 'number' ? count - 2 : count - 3;
        const matched = args[0], position = args[positionIndex];
        if (literal) return account(matched, position, template);
        if (functional) return account(matched, position, toStr(apply(replaceValue, undefined, args)));
        const before = position >= nextSource ? written + (position - nextSource) : written;
        const groups = positionIndex === count - 3 ? args[count - 1] : undefined;
        return account(matched, position, getSubstitution(matched, S, position, args, positionIndex - 1, groups, template, before, what));
      }]);
    },

    [matchKey](string) {
      const rx = this;
      if (!isObject(rx)) return apply(nativeRegExpMatch, rx, [string]);
      const what = 'RegExp.prototype[Symbol.match]';
      const S = toStr(string);
      const info = regExpInfo(rx, S);
      if ((info & PLAIN) !== 0) {
        // One exec; a sticky .NET match steps and checks as it goes; .NET's Matches builds every match (a few hundred
        // bytes each, more per capture group) before the first check; Jint's engine materializes the captures.
        const engine = info & (DOTNET | UNICODE | CASEFOLD | STICKY);
        if ((info & GLOBAL) === 0 || engine === (DOTNET | STICKY)
          || (engine === DOTNET ? (S.length + 1) * (256 + (64 * trunc(info / 256))) <= allocLimit : (info & CAPTURES) === 0)) {
          return apply(nativeRegExpMatch, rx, [S]);
        }
      }

      const flags = toStr(rx.flags);
      if (!hasFlag(flags, 'g')) return regExpExec(rx, S, what);
      const fullUnicode = hasFlag(flags, 'u') || hasFlag(flags, 'v');
      rx.lastIndex = 0;
      const A = newList();
      for (let n = 0; ; n++) {
        const result = regExpExec(rx, S, what);
        if (result === null) return n === 0 ? null : toArray(A);
        if (n >= maxItems) tooManyValues(what);
        const matchStr = toStr(result[0]);
        A[n] = matchStr;
        if (matchStr === '') rx.lastIndex = advanceStringIndex(S, toLength(rx.lastIndex), fullUnicode);
      }
    },

    [matchAllKey](string) {
      const iterator = apply(nativeRegExpMatchAll, this, [string]);
      const stepped = create(regExpStringIteratorProto);
      apply(weakMapSet, regExpStringIterators, [stepped, iterator]);
      return stepped;
    },

    [splitKey](string, limit) {
      const rx = this;
      if (!isObject(rx)) return apply(nativeRegExpSplit, rx, [string, limit]);
      const what = 'RegExp.prototype[Symbol.split]';
      const S = toStr(string);
      const info = regExpInfo(rx, S);

      // .NET's split without captures adds one substring per match and checks as it goes; a primitive limit converts
      // without script.
      if ((info & (SPECIES | DOTNET | UNICODE | CASEFOLD | CAPTURES)) === (SPECIES | DOTNET)
        && (limit === undefined || typeof limit === 'number')) {
        return apply(nativeRegExpSplit, rx, [S, limit]);
      }

      // Otherwise the specification's loop, one metered statement per position tried or piece added. A splitter the
      // original RegExp constructs is searched forward from each position instead: its first match at or after q is
      // the one the sticky splitter would find stepping q forward one position (code point) at a time.
      const plain = (info & SPECIES) !== 0;
      const C = plain ? NativeRegExp : speciesConstructor(rx, NativeRegExp, what);
      const flags = toStr(rx.flags);
      const unicodeMatching = hasFlag(flags, 'u') || hasFlag(flags, 'v');
      let splitterFlags = hasFlag(flags, 'y') ? flags : flags + 'y';
      if (plain) {
        splitterFlags = 'g';
        for (let i = 0; i < flags.length; i++) {
          const flag = flags[i];
          if (flag !== 'g' && flag !== 'y' && flag !== 'd') splitterFlags += flag;
        }
      }

      const splitter = construct(C, [rx, splitterFlags]);
      const A = newList();
      let lengthA = 0;
      const lim = limit === undefined ? 4294967295 : limit >>> 0;
      if (lim === 0) return toArray(A);
      const size = S.length;
      if (size === 0) {
        if (regExpExec(splitter, S, what) === null) A[lengthA++] = S;
        return toArray(A);
      }

      const execArgs = newList();
      execArgs[0] = S;
      let p = 0, q = 0;
      while (q < size) {
        splitter.lastIndex = q;
        const z = plain ? apply(nativeExec, splitter, execArgs) : regExpExec(splitter, S, what);
        if (z === null) {
          if (plain) break;
          q = advanceStringIndex(S, q, unicodeMatching);
          continue;
        }

        if (plain) {
          q = z.index;
          if (q >= size) break;
        }

        const end = toLength(splitter.lastIndex), e = end < size ? end : size;
        if (e === p) {
          q = advanceStringIndex(S, q, unicodeMatching);
          continue;
        }

        if (lengthA >= maxItems) tooManyValues(what);
        A[lengthA++] = slice(S, p, q);
        if (lengthA === lim) return toArray(A);
        p = e;
        const numberOfCaptures = toLength(z.length) - 1;
        for (let i = 1; i <= numberOfCaptures; i++) {
          if (lengthA >= maxItems) tooManyValues(what);
          A[lengthA++] = z[i];
          if (lengthA === lim) return toArray(A);
        }

        q = p;
      }

      if (lengthA >= maxItems) tooManyValues(what);
      A[lengthA++] = slice(S, p, size);
      return toArray(A);
    },
  };
  replaceMethodKey(regExpProto, replaceKey, '[Symbol.replace]', regExpGuards[replaceKey], 2);
  replaceMethodKey(regExpProto, matchKey, '[Symbol.match]', regExpGuards[matchKey], 1);
  replaceMethodKey(regExpProto, matchAllKey, '[Symbol.matchAll]', regExpGuards[matchAllKey], 1);
  replaceMethodKey(regExpProto, splitKey, '[Symbol.split]', regExpGuards[splitKey], 2);

  // Array join/toLocaleString: every element is converted here once (in order, like the native), the result size is
  // summed before it is built, and the native joins the converted strings. An array already being joined joins as ''.
  const joining = newList();
  let joinDepth = 0;
  const joinElements = (O, len, sep, what, convert) => {
    if (len === 0) return '';
    for (let i = 0; i < joinDepth; i++) {
      if (joining[i] === O) return '';
    }

    const parts = newList();
    let bytes = 0;
    joining[joinDepth++] = O;
    try {
      for (let k = 0; k < len; k++) {
        const element = O[k];
        const part = element === undefined || element === null ? '' : convert(element);
        bytes += (k === 0 ? part.length : part.length + sep.length) * 2;
        refuse(what, bytes);
        parts[k] = part;
      }
    } finally {
      joining[--joinDepth] = undefined;
    }

    return apply(nativeJoin, parts, [sep]);
  };
  const toLocaleStringOf = (what, locales, options) => {
    const args = [locales, options];
    return (element) => {
      const method = element.toLocaleString;
      if (typeof method !== 'function') throw new TypeErr(what + ': toLocaleString is not a function');
      return toStr(apply(method, element, args));
    };
  };
  const arrayGuards = {
    join(separator) {
      const O = toObjectOf(coercible(this, 'Array.prototype.join'));
      const len = toLength(O.length);
      const sep = separator === undefined ? ',' : toStr(separator);
      return joinElements(O, len, sep, 'Array.prototype.join', toStr);
    },
    toLocaleString(locales, options) {
      const what = 'Array.prototype.toLocaleString';
      const O = toObjectOf(coercible(this, what));
      const len = toLength(O.length);
      return joinElements(O, len, ',', what, toLocaleStringOf(what, locales, options));
    },
  };
  replaceMethod(arrayProto, 'join', arrayGuards.join, 1);
  replaceMethod(arrayProto, 'toLocaleString', arrayGuards.toLocaleString, 0);

  // Buffers and typed arrays: the byte length is known from converted arguments before the native allocates it.
  const NativeArrayBuffer = ArrayBuffer, arrayBufferProto = NativeArrayBuffer.prototype;
  const byteLengthOf = getOwnPropertyDescriptor(arrayBufferProto, 'byteLength').get;
  const isArrayBuffer = (v) => {
    try { apply(byteLengthOf, v, []); return true; } catch (e) { return false; }
  };
  const GuardedArrayBuffer = function ArrayBuffer(length, options) {
    if (new.target === undefined) throw new TypeErr("Constructor ArrayBuffer requires 'new'");
    const byteLength = toIndex(length);
    refuse('ArrayBuffer', byteLength);
    return construct(NativeArrayBuffer, arguments.length > 1 ? [byteLength, options] : [byteLength], new.target);
  };
  replaceConstructor(NativeArrayBuffer, GuardedArrayBuffer, 1);
  const nativeResize = arrayBufferProto.resize, nativeTransfer = arrayBufferProto.transfer;
  const nativeTransferToFixedLength = arrayBufferProto.transferToFixedLength;
  const transfer = (self, newLength, native, what) => {
    const current = apply(byteLengthOf, self, []);
    const byteLength = newLength === undefined ? current : toIndex(newLength);
    refuse(what, byteLength);
    return apply(native, self, newLength === undefined ? [] : [byteLength]);
  };
  const bufferGuards = {
    resize(newLength) {
      apply(byteLengthOf, this, []);
      const byteLength = toIndex(newLength);
      refuse('ArrayBuffer.prototype.resize', byteLength);
      return apply(nativeResize, this, [byteLength]);
    },
    transfer(newLength) { return transfer(this, newLength, nativeTransfer, 'ArrayBuffer.prototype.transfer'); },
    transferToFixedLength(newLength) { return transfer(this, newLength, nativeTransferToFixedLength, 'ArrayBuffer.prototype.transferToFixedLength'); },
  };
  if (typeof nativeResize === 'function') replaceMethod(arrayBufferProto, 'resize', bufferGuards.resize, 1);
  if (typeof nativeTransfer === 'function') replaceMethod(arrayBufferProto, 'transfer', bufferGuards.transfer, 0);
  if (typeof nativeTransferToFixedLength === 'function') replaceMethod(arrayBufferProto, 'transferToFixedLength', bufferGuards.transferToFixedLength, 0);

  const TypedArray = getPrototypeOf(Int8Array), typedArrayProto = TypedArray.prototype;
  const typedLengthOf = getOwnPropertyDescriptor(typedArrayProto, 'length').get;
  const isTypedArray = (v) => {
    try { apply(typedLengthOf, v, []); return true; } catch (e) { return false; }
  };

  // An array-like read through its prototype chain with its length read once and pinned, and no @@iterator.
  const pinnedArrayLike = (source, length) => {
    const pinned = create(null);
    pinned.length = create(null);
    pinned.length.value = length;
    pinned[iteratorKey] = create(null);
    pinned[iteratorKey].value = undefined;
    return create(source, pinned);
  };
  const guardTypedArray = (Native) => {
    const what = Native.name, bytesPerElement = Native.BYTES_PER_ELEMENT;
    const Guarded = function (...args) {
      if (new.target === undefined) throw new TypeErr('Constructor ' + what + " requires 'new'");
      if (args.length > 0) {
        const source = args[0];
        if (isObject(source)) {
          if (isTypedArray(source)) {
            refuse(what, apply(typedLengthOf, source, []) * bytesPerElement);
          } else if (!isArrayBuffer(source)) {
            const usingIterator = source[iteratorKey];
            if (usingIterator !== undefined && usingIterator !== null) {
              // Iterated once, through the method read here, one metered step at a time, refusing (before the native
              // allocates the array) more elements than the single allocation limit holds.
              if (typeof usingIterator !== 'function') throw new TypeErr('Symbol.iterator is not a function');
              args[0] = meteredIterable(source, what, trunc(allocLimit / bytesPerElement), bytesPerElement, usingIterator);
            } else {
              const length = toLength(source.length);
              refuse(what, length * bytesPerElement);
              args[0] = pinnedArrayLike(source, length);
            }
          }
        } else {
          const length = toIndex(source);
          refuse(what, length * bytesPerElement);
          args[0] = length;
        }
      }

      return construct(Native, args, new.target);
    };
    replaceConstructor(Native, Guarded, 3);
  };
  for (const name of ['Int8Array', 'Uint8Array', 'Uint8ClampedArray', 'Int16Array', 'Uint16Array', 'Int32Array', 'Uint32Array',
    'Float16Array', 'Float32Array', 'Float64Array', 'BigInt64Array', 'BigUint64Array']) {
    if (typeof globalThis[name] === 'function') guardTypedArray(globalThis[name]);
  }

  // %TypedArray%.from: an iterable source is metered (its values are collected before the target is created, which the
  // guarded constructor then refuses when too large); an array-like source has its length pinned.
  const nativeTypedFrom = TypedArray.from;
  const typedStatics = {
    from(source, mapFn, thisArg) {
      const what = '%TypedArray%.from';
      if (typeof this !== 'function') throw new TypeErr(what + ': this is not a constructor');
      if (mapFn !== undefined && typeof mapFn !== 'function') throw new TypeErr(what + ': the map function is not a function');
      coercible(source, what);
      const usingIterator = source[iteratorKey];
      const items = usingIterator !== undefined && usingIterator !== null
        ? meteredIterable(source, what, allocLimit, 1, usingIterator)
        : pinnedArrayLike(toObjectOf(source), toLength(source.length));
      return apply(nativeTypedFrom, this, [items, stepped(mapFn, 2), thisArg]);
    },
  };
  replaceMethod(TypedArray, 'from', typedStatics.from, 1);

  const nativeTypedJoin = typedArrayProto.join, nativeTypedToLocaleString = typedArrayProto.toLocaleString;
  const typedTagOf = getOwnPropertyDescriptor(typedArrayProto, Symbol.toStringTag).get;

  // The longest text one element prints as: integers by their range, floating point (and anything else) at most 25.
  const elementChars = create(null);
  elementChars.Int8Array = 4;
  elementChars.Uint8Array = 3;
  elementChars.Uint8ClampedArray = 3;
  elementChars.Int16Array = 6;
  elementChars.Uint16Array = 5;
  elementChars.Int32Array = 11;
  elementChars.Uint32Array = 10;
  elementChars.BigInt64Array = 20;
  elementChars.BigUint64Array = 20;
  const typedGuards = {
    join(separator) {
      const tag = apply(typedTagOf, this, []);
      if (tag === undefined) throw new TypeErr('%TypedArray%.prototype.join called on an incompatible receiver');
      const sep = separator === undefined ? ',' : toStr(separator);
      const length = apply(typedLengthOf, this, []);
      const chars = elementChars[tag] === undefined ? 25 : elementChars[tag];
      if (length > 0) refuse('%TypedArray%.prototype.join', ((length * chars) + ((length - 1) * sep.length)) * 2);
      return apply(nativeTypedJoin, this, [sep]);
    },
    toLocaleString(locales, options) {
      // An element's locale text has no useful bound (a Float64Array element can print hundreds of digits): convert
      // and sum in script like Array.prototype.toLocaleString; a detached or empty array is the native's.
      const what = '%TypedArray%.prototype.toLocaleString';
      const length = apply(typedLengthOf, this, []);
      if (length === 0) return apply(nativeTypedToLocaleString, this, [locales, options]);
      return joinElements(this, length, ',', what, toLocaleStringOf(what, locales, options));
    },
  };
  replaceMethod(typedArrayProto, 'join', typedGuards.join, 1);
  replaceMethod(typedArrayProto, 'toLocaleString', typedGuards.toLocaleString, 0);

  // Uint8Array to text: hex is two characters per byte, base64 four per three bytes (options read once, beforehand).
  const uint8Proto = Uint8Array.prototype;
  const nativeToHex = uint8Proto.toHex, nativeToBase64 = uint8Proto.toBase64;
  const uint8Guards = {
    toHex() {
      const length = apply(typedLengthOf, this, []);
      refuse('Uint8Array.prototype.toHex', length * 2 * 2);
      return apply(nativeToHex, this, []);
    },
    toBase64(options) {
      apply(typedLengthOf, this, []);
      let opts = options;
      if (isObject(options)) {
        opts = create(null);
        opts.alphabet = options.alphabet;
        opts.omitPadding = options.omitPadding;
      }

      const length = apply(typedLengthOf, this, []);
      refuse('Uint8Array.prototype.toBase64', trunc((length + 2) / 3) * 4 * 2);
      return apply(nativeToBase64, this, [opts]);
    },
  };
  if (typeof nativeToHex === 'function') replaceMethod(uint8Proto, 'toHex', uint8Guards.toHex, 0);
  if (typeof nativeToBase64 === 'function') replaceMethod(uint8Proto, 'toBase64', uint8Guards.toBase64, 0);

  // ---- Native callback loops (FX-EVSEC5 H1) -------------------------------------------------------------------------
  // Jint checks these loops every 10,000 elements only: a native callback doing O(n) work per element (map over shared
  // references to one large string with encodeURIComponent) ran that much work unchecked. The callback is stepped.
  const guardCallback = (target, name, index, arity) => {
    const native = target[name];
    if (typeof native !== 'function') return;
    replaceMethod(target, name, { [name](...args) {
      if (args.length > index) args[index] = stepped(args[index], arity);
      return apply(native, this, args);
    } }[name], native.length);
  };
  for (const name of ['every', 'filter', 'find', 'findIndex', 'findLast', 'findLastIndex', 'flatMap', 'forEach', 'map', 'some']) {
    guardCallback(arrayProto, name, 0, 3);
    if (name !== 'flatMap') guardCallback(typedArrayProto, name, 0, 3);
  }

  for (const name of ['reduce', 'reduceRight']) {
    guardCallback(arrayProto, name, 0, 4);
    guardCallback(typedArrayProto, name, 0, 4);
  }

  for (const name of ['sort', 'toSorted']) {
    guardCallback(arrayProto, name, 0, 2);
    guardCallback(typedArrayProto, name, 0, 2);
  }

  guardCallback(Map.prototype, 'forEach', 0, 3);
  guardCallback(setProto, 'forEach', 0, 3);
  guardCallback(Object, 'groupBy', 1, 2);
  guardCallback(Map, 'groupBy', 1, 2);

  // Array.from: the map function is stepped. Array.from(array) of a genuine dense array of data elements, iterated by
  // the default iterator (FX-EVSEC4 made its next a script function: one statement and one result object per element),
  // is a copy of its elements: the native slice makes it in one pass, with no script to run.
  const nativeArrayFrom = NativeArray.from, nativeArraySlice = arrayProto.slice, meteredArrayIteratorNext = arrayIteratorProto.next;
  const arrayStatics = {
    from(items, mapFn, thisArg) {
      if (this === NativeArray && mapFn === undefined) {
        const length = arrayFromLength(items);
        if (length >= 0) {
          const next = getOwnPropertyDescriptor(arrayIteratorProto, 'next');
          if (next !== undefined && next.value === meteredArrayIteratorNext) {
            return apply(nativeArraySlice, items, noArgs);
          }
        }
      }

      return apply(nativeArrayFrom, this, [items, stepped(mapFn, 2), thisArg]);
    },
  };
  replaceMethod(NativeArray, 'from', arrayStatics.from, 1);

  // Array.prototype.flat: the native checks every 10,000 elements of one array, so a DAG of small shared arrays (each
  // level visited 2^depth times) ran unchecked. The host walks plain data (dense arrays of data elements, no proxies to
  // flatten, the original species) and counts the visits and the result; within bounds the native flattens it,
  // otherwise the specification's FlattenIntoArray runs here on an explicit stack, one metered statement per element.
  const nativeFlat = arrayProto.flat;
  const flatInScript = (O, sourceLen, depthNum, what) => {
    const A = arraySpeciesCreate(O, 0, what);
    const element = create(null);
    element.writable = true;
    element.enumerable = true;
    element.configurable = true;
    const frames = newList();
    let depth = 0, targetIndex = 0;
    let frame = create(null);
    frame.source = O;
    frame.length = sourceLen;
    frame.index = 0;
    frame.depth = depthNum;
    for (;;) {
      if (frame.index >= frame.length) {
        if (depth === 0) return A;
        frame = frames[--depth];
        frames[depth] = undefined;
        continue;
      }

      const source = frame.source, P = frame.index++;
      if (!(P in source)) continue;
      const value = source[P];
      if (frame.depth > 0 && isArray(value)) {
        frames[depth++] = frame;
        const inner = create(null);
        inner.source = value;
        inner.length = toLength(value.length);
        inner.index = 0;
        inner.depth = frame.depth === Infinity ? Infinity : frame.depth - 1;
        frame = inner;
        continue;
      }

      if (targetIndex >= maxSafe) throw new TypeErr(what + ': the result is too long');
      element.value = value;
      defineProperty(A, toStr(targetIndex), element);
      element.value = undefined;
      targetIndex++;
    }
  };
  const flatGuards = {
    flat(depth) {
      const what = 'Array.prototype.flat';
      const O = toObjectOf(coercible(this, what));
      const sourceLen = toLength(O.length);
      let depthNum = 1;
      if (depth !== undefined) {
        depthNum = toIntegerOrInfinity(depth);
        if (depthNum < 0) depthNum = 0;
      }

      const length = flatLength(O, depthNum);
      if (length > maxItems) tooManyValues(what);
      if (length >= 0) return apply(nativeFlat, O, [depthNum]);
      return flatInScript(O, sourceLen, depthNum, what);
    },
  };
  if (typeof nativeFlat === 'function') replaceMethod(arrayProto, 'flat', flatGuards.flat, 0);

  // ---- JSON.stringify (FX-EVSEC4 M1) --------------------------------------------------------------------------------
  // Serialized here, iteratively (no recursion limit), one value per few metered statements: toJSON, the replacer,
  // getters and wrapper conversions run exactly once in the specification's order, and the result length is summed as
  // it is written (the host computes each string's escaped length without allocating), so a structure that repeats one
  // large string, a DAG of shared arrays included, is refused before its text exceeds the single allocation limit.
  const booleanValueOf = Boolean.prototype.valueOf, bigIntValueOf = BigInt.prototype.valueOf;
  const unwrap = (v) => {
    switch (jsonBrand(v)) {
      case 1: return +v;
      case 2: return toStr(v);
      case 3: return apply(booleanValueOf, v, []);
      case 4: return apply(bigIntValueOf, v, []);
      default: return v;
    }
  };
  const jsonGuards = {
    stringify(value, replacer, space) {
      const what = 'JSON.stringify';
      let replacerFunction, propertyList;
      if (isObject(replacer)) {
        if (typeof replacer === 'function') {
          replacerFunction = replacer;
        } else if (isArray(replacer)) {
          propertyList = newList();
          const seen = new NativeSet();
          const length = toLength(replacer.length);
          for (let k = 0, count = 0; k < length; k++) {
            const v = replacer[k];
            let item;
            if (typeof v === 'string') item = v;
            else if (typeof v === 'number') item = toStr(v);
            else if (typeof v === 'object' && v !== null && (jsonBrand(v) === 1 || jsonBrand(v) === 2)) item = toStr(v);
            if (item !== undefined && !apply(setHas, seen, [item])) {
              apply(setAdd, seen, [item]);
              propertyList[count++] = item;
            }
          }
        }
      }

      if (typeof space === 'object' && space !== null) {
        const brand = jsonBrand(space);
        if (brand === 1) space = +space;
        else if (brand === 2) space = toStr(space);
      }

      let gap = '';
      if (typeof space === 'number') {
        const width = toIntegerOrInfinity(space);
        if (width >= 1) gap = apply(nativeRepeat, ' ', [width > 10 ? 10 : width]);
      } else if (typeof space === 'string') {
        gap = space.length > 10 ? slice(space, 0, 10) : space;
      }

      // Data whose serialization runs no script (primitives, arrays without holes, ordinary objects of data properties,
      // no toJSON anywhere) is measured exactly by the host and serialized by the native in one pass.
      let plainSubtrees = gap === '' && replacerFunction === undefined && propertyList === undefined;
      if (replacerFunction === undefined && propertyList === undefined) {
        const length = jsonPlainLength(value, gap, true);
        if (length >= 0) {
          refuse(what, length * 2);
          return apply(nativeStringify, undefined, [value, undefined, gap]);
        }

        // Too deep for the host: its subtrees would be walked again at every level.
        if (length === -2) plainSubtrees = false;
      }

      const colon = gap === '' ? ':' : ': ';
      const parts = newList();
      let total = 0, count = 0, chunkCount = 0, chunks;
      const emit = (piece) => {
        total += piece.length;
        refuse(what, total * 2);
        parts[count++] = piece;
        if (count === 4096) {
          if (chunks === undefined) chunks = newList();
          chunks[chunkCount++] = apply(nativeJoin, parts, ['']);
          parts.length = 0;
          count = 0;
        }
      };
      // The last string quoted is reused, so many references to one large string share one quoted copy.
      let lastSource, lastQuoted;
      const emitQuoted = (s) => {
        if (s !== lastSource) {
          refuse(what, (total + jsonQuotedLength(s)) * 2);
          lastQuoted = apply(nativeStringify, undefined, [s]);
          lastSource = s;
        }

        emit(lastQuoted);
      };

      // SerializeJSONProperty up to the value it writes.
      const resolve = (holder, key) => {
        let v = holder[key];
        if (isObject(v) || typeof v === 'bigint') {
          const toJSON = v.toJSON;
          if (typeof toJSON === 'function') v = apply(toJSON, v, [key]);
        }

        if (replacerFunction !== undefined) v = apply(replacerFunction, holder, [key, v]);
        return typeof v === 'object' && v !== null ? unwrap(v) : v;
      };

      // Write a resolved value, or open a frame for an object or array; false for undefined, a function or a symbol.
      const frames = newList(), open = new NativeSet();
      let depth = 0, indent = '';
      const write = (v) => {
        if (v === null) {
          emit('null');
          return true;
        }

        switch (typeof v) {
          case 'boolean': emit(v ? 'true' : 'false'); return true;
          case 'string': emitQuoted(v); return true;
          case 'number': emit(v === v && v !== Infinity && v !== -Infinity ? toStr(v) : 'null'); return true;
          case 'bigint': throw new TypeErr(what + ': a BigInt value cannot be serialized');
          case 'object': break;
          default: return false;
        }

        if (nativeIsRawJSON !== undefined && apply(nativeIsRawJSON, undefined, [v])) {
          emit(toStr(v.rawJSON));
          return true;
        }

        // Without a gap a subtree's text does not depend on where it sits: a plain one (an object or array a toJSON or a
        // holder returned, beside a Date, an instance or a getter) is measured by the host and written by the native.
        if (plainSubtrees && v !== value) {
          const length = jsonPlainLength(v, '', false);
          if (length >= 0) {
            refuse(what, (total + length) * 2);
            emit(apply(nativeStringify, undefined, [v]));
            return true;
          }

          if (length === -2) plainSubtrees = false;
        }

        if (apply(setHas, open, [v])) throw new TypeErr(what + ': the value is cyclic');
        apply(setAdd, open, [v]);

        const frame = create(null);
        frame.value = v;
        frame.stepback = indent;
        frame.index = 0;
        frame.written = 0;
        frame.array = isArray(v);
        indent = indent + gap;
        frames[depth++] = frame;
        if (frame.array) {
          frame.length = toLength(v.length);
        } else {
          frame.keys = propertyList !== undefined ? propertyList : keys(v);
          frame.length = frame.keys.length;
        }

        emit(frame.array ? '[' : '{');
        return true;
      };

      if (!write(resolve({ '': value }, ''))) return undefined;
      while (depth > 0) {
        const frame = frames[depth - 1];
        if (frame.index < frame.length) {
          const index = frame.index++;
          const key = frame.array ? toStr(index) : frame.keys[index];
          const v = resolve(frame.value, key);
          if (!frame.array && (v === undefined || typeof v === 'function' || typeof v === 'symbol')) continue;
          if (frame.written++ > 0) emit(',');
          if (gap !== '') emit('\n' + indent);
          if (!frame.array) {
            emitQuoted(key);
            emit(colon);
          }

          if (!write(v)) emit('null');
        } else {
          frames[--depth] = undefined;
          apply(setDelete, open, [frame.value]);
          indent = frame.stepback;
          if (frame.written > 0 && gap !== '') emit('\n' + indent);
          emit(frame.array ? ']' : '}');
        }
      }

      if (chunks === undefined) return apply(nativeJoin, parts, ['']);
      if (count > 0) chunks[chunkCount++] = apply(nativeJoin, parts, ['']);
      return apply(nativeJoin, chunks, ['']);
    },
  };
  replaceMethod(JSON, 'stringify', jsonGuards.stringify, 3);
  const stringify = jsonGuards.stringify;

  // ---- The facade -----------------------------------------------------------------------------------------------------
  const deepFreeze = (value) => {
    if (value !== null && typeof value === 'object' && !isFrozen(value)) {
      freeze(value);
      for (const key of keys(value)) deepFreeze(value[key]);
    }
    return value;
  };
  const isPlainObject = (v) => v !== null && typeof v === 'object' && !isArray(v)
    && (getPrototypeOf(v) === objectPrototype || getPrototypeOf(v) === null);

  // Registrations (FX-EVSEC5 H2): kept in a list no script can reach or reshape (no prototype, null-prototype records),
  // at most MaxArraySize of them, and the JSON list() returns is sized as they are added: [type, optionsJsonOrNull]
  // pairs, the options text quoted again, so the whole list stays under the single allocation limit.
  const registrations = newList();
  let registrationCount = 0, registrationChars = 2;
  const on = function on(type, a, b) {
    let options, callback;
    if (arguments.length === 2) { callback = a; }
    else if (arguments.length === 3) { options = a; callback = b; }
    else { throw new TypeError('on(type, [options], callback) takes 2 or 3 arguments'); }
    if (typeof type !== 'string' || type.length === 0) throw new TypeError('on: type must be a non-empty string');
    if (options !== undefined && !isPlainObject(options)) throw new TypeError('on: options must be a plain object');
    if (typeof callback !== 'function') throw new TypeError('on: callback must be a function');
    if (registrationCount >= maxItems) throw new RangeErr('on: more than ' + maxItems + ' registrations');
    let optionsJson = options === undefined ? null : stringify(options);
    if (optionsJson === undefined) optionsJson = null;

    // [, the quoted type, a comma, the quoted options or null, ] and the comma before the next pair.
    const chars = registrationChars + jsonQuotedLength(type) + (optionsJson === null ? 4 : jsonQuotedLength(optionsJson)) + 4;
    refuse('on', chars * 2);
    const record = create(null);
    record.type = type;
    record.options = optionsJson;
    record.callback = callback;
    registrations[registrationCount++] = record;
    registrationChars = chars;
  };

  const call = (path, args) => {
    const json = args.length === 1 && isPlainObject(args[0]) ? stringify(args[0]) : null;
    return host(path, json).then((reply) => {
      const envelope = parse(reply);
      if (!envelope.ok) throw new Error(envelope.error);
      return envelope.value === undefined ? undefined : deepFreeze(envelope.value);
    });
  };

  const facade = { on };
  for (const [module, fn] of parse(opsJson)) {
    const path = module === null ? fn : module + '.' + fn;
    const bound = { [fn]: function (...args) { return call(path, args); } }[fn];
    if (module === null) { facade[fn] = bound; }
    else { (facade[module] = facade[module] || {})[fn] = bound; }
  }
  Object.defineProperty(globalThis, '__noe_facade__', { value: deepFreeze(facade), writable: false, configurable: false, enumerable: false });

  return freeze({
    list: () => {
      const pairs = newList();
      for (let i = 0; i < registrationCount; i++) {
        const record = registrations[i];
        pairs[i] = '[' + nativeStringify(record.type) + ',' + (record.options === null ? 'null' : nativeStringify(record.options)) + ']';
      }

      return '[' + apply(nativeJoin, pairs, [',']) + ']';
    },
    invoke: (index, ctxJson) => {
      if (typeof index !== 'number' || index !== trunc(index) || index < 0 || index >= registrationCount) {
        throw new RangeErr('invoke: no registration ' + index);
      }

      const callback = registrations[index].callback;
      const ctx = deepFreeze(parse(ctxJson));
      return (async () => { await apply(callback, undefined, [ctx]); })();
    },
  });
})(__noe_host__, __noe_seed__, __noe_ops__, __noe_alloc_limit__, __noe_max_items__, __noe_json_brand__, __noe_json_quoted_length__,
  __noe_json_plain_length__, __noe_regexp_info__, __noe_replace_all_length__, __noe_script_callable__, __noe_expanded_length__,
  __noe_array_from_length__, __noe_flat_length__)
""";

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
    /// script function but a generator whose parameters could run code before it returns without running its body.
    /// Natives, proxies and host functions are false: the prelude calls them through a script function instead.
    /// </summary>
    private static JsValue ScriptCallable(JsValue self, JsValue[] arguments)
    {
        var value = arguments.Length > 0 ? arguments[0] : JsValue.Undefined;
        for (var i = 0; i < 32 && value is BindFunction bound; i++)
        {
            value = bound.BoundTargetFunction;
        }

        if (value is not ScriptFunction { FunctionDeclaration: { } declaration })
        {
            return JsBoolean.False;
        }

        if (declaration.Generator)
        {
            foreach (var parameter in declaration.Params)
            {
                if (parameter is not (Identifier or RestElement { Argument: Identifier }))
                {
                    return JsBoolean.False;
                }
            }
        }

        return JsBoolean.True;
    }

    /// <summary>The length of QuoteJSONString(<c>s</c>), or -1 when the argument is not a string.</summary>
    private static JsValue JsonQuotedLength(JsValue self, JsValue[] arguments) =>
        arguments.Length > 0 && arguments[0].IsString() ? QuotedLength(arguments[0].AsString()) : -1;

    /// <summary>
    /// The length of QuoteJSONString(<paramref name="text"/>): the quotes, two characters for <c>\b \t \n \f \r " \\</c>,
    /// six for any other control character or lone surrogate, the code units themselves otherwise. Counted without
    /// allocating.
    /// </summary>
    private static long QuotedLength(string text)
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

    /// <summary>
    /// The host halves of the guards' fast paths (FX-EVSEC4 M1, FX-EVSEC5): each one proves, without running any script,
    /// that a native call cannot run script either and how large its result or its work is, or measures a value the
    /// guard then refuses or hands to the native. None calls into script, none recurses on the thread's stack without
    /// checking it, and every loop over script-sized data checks the runtime's constraints as it goes. The originals it
    /// compares against are captured when the engine is created, before any script runs.
    /// </summary>
    private sealed class GuardHost
    {
        // regExpInfo bits; the prelude's PLAIN, GLOBAL, … constants mirror them. The capture count sits above them.
        private const int RegExpPlainBit = 1;
        private const int RegExpGlobal = 2;
        private const int RegExpSticky = 4;
        private const int RegExpUnicode = 8;
        private const int RegExpDotNet = 16;
        private const int RegExpCaseFold = 32;
        private const int RegExpCaptures = 64;
        private const int RegExpSpecies = 128;
        private const int RegExpCaptureUnit = 256;

        // Array.prototype.flat: deeper nesting is flattened in script; more element visits than this many per allowed
        // array element (a DAG of shared arrays) too.
        private const int MaxFlatDepth = 1_000;
        private const long FlatVisitsPerItem = 4;
        private const int CheckMask = 0xFFFF;

        private static readonly JsString ToJsonKey = new("toJSON");
        private static readonly JsString LengthKey = new("length");
        private static readonly JsString ExecKey = new("exec");
        private static readonly JsString ConstructorKey = new("constructor");
        private static readonly JsString PrototypeKey = new("prototype");

        // RegExp.prototype[Symbol.replace] reads "flags", whose getter reads every flag getter.
        private static readonly JsString[] FlagKeys =
        [
            new("flags"), new("hasIndices"), new("global"), new("ignoreCase"), new("multiline"), new("dotAll"),
            new("unicode"), new("unicodeSets"), new("sticky"),
        ];

        // What Date.prototype.toJSON reaches: itself, ToPrimitive (number) and valueOf, then toISOString.
        private static readonly JsValue[] DateKeys = [ToJsonKey, GlobalSymbolRegistry.ToPrimitive, new JsString("valueOf"), new JsString("toISOString")];

        // The characters that make Jint match a case-insensitive, non-Unicode pattern on its own engine (see
        // JsRegExp.NeedsCaseFoldingFallback; the pattern-side analysis is skipped, which only says "fallback" more often).
        private static readonly SearchValues<char> CaseFoldingTriggers = SearchValues.Create("\u0130\u0131\u017F\u212A");

        // Jint's Proxy exotic object is internal; IsArray of a proxy of an array is true and reading it runs traps.
        private static readonly Type? ProxyType = typeof(Engine).Assembly.GetType("Jint.Native.JsProxy");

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
        private readonly bool _denseReadable;
        private readonly bool _shapeKeysReadable;

        // Containers found to hold something that is not plain, during the current JSON.stringify: asked about again
        // for a subtree, they are answered without another walk. Only "not plain" is remembered, since script that runs
        // later can make a plain value anything else, which would only make the prelude serialize more of it itself.
        private readonly HashSet<ObjectInstance> _notPlain = new(ReferenceEqualityComparer.Instance);

        // Whether Date.prototype still has the methods JSON.stringify calls on a Date, for the current JSON.stringify.
        private bool _datesPlain;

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
            _flagGetters = [.. FlagKeys.Select(key => _regExpPrototype.GetOwnProperty(key).Get)];
            _dateMethods = [.. DateKeys.Select(key => DataValue(_datePrototype, key))];
            _arrayValues = DataValue(_arrayPrototype, GlobalSymbolRegistry.Iterator);
            _arraySpecies = _arrayConstructor.GetOwnProperty(GlobalSymbolRegistry.Species).Get;
            _regExpSpecies = _regExpConstructor.GetOwnProperty(GlobalSymbolRegistry.Species).Get;
            _denseReadable = CanReadDense(engine);
            _shapeKeysReadable = CanReadShapeKeys(engine);
        }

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

        /// <summary>
        /// <c>regExpInfo(rx, S)</c>: 0 unless <paramref name="arguments"/>[0] is a RegExp whose native methods run no
        /// script (an own <c>lastIndex</c> only, the original prototype, its <c>exec</c> and flag getters untouched);
        /// then PLAIN, GLOBAL, STICKY, UNICODE (u or v), DOTNET when Jint matches it with .NET's engine (otherwise with
        /// its own), CASEFOLD when a case-insensitive non-Unicode match of S may fall back to Jint's own engine,
        /// CAPTURES, and SPECIES when SpeciesConstructor(rx, %RegExp%) and the RegExp constructor's IsRegExp read only
        /// original data properties; plus 256 times the capture count (exact on .NET's engine, an over-count otherwise).
        /// </summary>
        public JsValue RegExpInfo(JsValue self, JsValue[] arguments)
        {
            if (arguments.Length == 0 || arguments[0] is not JsRegExp regex || !IsPlainRegExp(regex))
            {
                return 0;
            }

            var subject = arguments.Length > 1 && arguments[1].IsString() ? arguments[1].AsString() : string.Empty;
            var parse = regex.ParseResult;
            var dotNet = parse.Regex is not null;
            long captures = dotNet
                ? parse.AdditionalData is Array groups ? groups.Length : Math.Max(regex.Value.GetGroupNumbers().Length - 1, 1)
                : CaptureCandidates(regex.Source);
            var info = RegExpPlainBit;
            info |= regex.Global ? RegExpGlobal : 0;
            info |= regex.Sticky ? RegExpSticky : 0;
            info |= regex.FullUnicode ? RegExpUnicode : 0;
            info |= dotNet ? RegExpDotNet : 0;
            info |= regex.IgnoreCase && !regex.FullUnicode && subject.AsSpan().ContainsAny(CaseFoldingTriggers) ? RegExpCaseFold : 0;
            info |= captures > 0 ? RegExpCaptures : 0;
            info |= IsData(_regExpPrototype, ConstructorKey, _regExpConstructor)
                && IsGetter(_regExpConstructor, GlobalSymbolRegistry.Species, _regExpSpecies)
                && _regExpPrototype.GetOwnProperty(GlobalSymbolRegistry.Match).IsDataDescriptor() ? RegExpSpecies : 0;
            return info + ((double)captures * RegExpCaptureUnit);
        }

        private bool IsPlainRegExp(JsRegExp regex)
        {
            if (!ReferenceEquals(regex.Prototype, _regExpPrototype) || regex.GetOwnPropertyKeys().Count != 1
                || !IsData(_regExpPrototype, ExecKey, _exec))
            {
                return false;
            }

            for (var i = 0; i < FlagKeys.Length; i++)
            {
                if (_flagGetters[i] is null || !IsGetter(_regExpPrototype, FlagKeys[i], _flagGetters[i]))
                {
                    return false;
                }
            }

            return true;
        }

        // Every "(" that is not "(?" or is "(?<" not followed by "=" or "!": escaped and class parentheses count too.
        private static long CaptureCandidates(string source)
        {
            long count = 0;
            for (var i = source.IndexOf('('); i >= 0; i = source.IndexOf('(', i + 1))
            {
                if (i + 1 >= source.Length || source[i + 1] != '?'
                    || (i + 3 < source.Length && source[i + 2] == '<' && source[i + 3] is not ('=' or '!')))
                {
                    count++;
                }
            }

            return count;
        }

        /// <summary>
        /// <c>expandedLength(s, kind)</c>: an upper bound on the length of what one native call makes of the string
        /// <paramref name="arguments"/>[0]: <c>kind</c> 1 URI encoding, 2 <c>escape</c>, 3 case mapping, 4 to 7
        /// normalization to NFC, NFD, NFKC, NFKD (an already normalized string is returned as is).
        /// </summary>
        public JsValue ExpandedLength(JsValue self, JsValue[] arguments)
        {
            var text = arguments.Length > 0 && arguments[0].IsString() ? arguments[0].AsString() : string.Empty;
            var kind = arguments.Length > 1 ? (int)TypeConverter.ToInteger(arguments[1]) : 0;
            if (kind is >= 4 and <= 7)
            {
                var form = kind switch
                {
                    4 => NormalizationForm.FormC,
                    5 => NormalizationForm.FormD,
                    6 => NormalizationForm.FormKC,
                    _ => NormalizationForm.FormKD,
                };
                try
                {
                    if (text.IsNormalized(form))
                    {
                        return text.Length;
                    }
                }
                catch (ArgumentException)
                {
                    // A lone surrogate: bounded below like any other non-ASCII code unit.
                }
            }

            long length = 0;
            for (var i = 0; i < text.Length; i++)
            {
                if ((i & CheckMask) == CheckMask)
                {
                    _engine.Constraints.Check();
                }

                var c = text[i];
                length += kind switch
                {
                    1 => c < 0x80 ? 3 : c < 0x800 ? 6 : 9,
                    2 => c < 0x100 ? 3 : 6,
                    3 => c < 0x80 ? 1 : 3,
                    4 or 5 => c < 0x80 ? 1 : 4,
                    _ => c < 0x80 ? 1 : 18,
                };
            }

            return length;
        }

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

                    if (ProxyType is null || obj.GetType() == ProxyType)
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

        // ArraySpeciesCreate(array, n) is new Array(n), reading only data properties.
        private bool HasPlainSpecies(JsArray array) =>
            ReferenceEquals(array.Prototype, _arrayPrototype) && !HasOwn(array, ConstructorKey)
            && IsData(_arrayPrototype, ConstructorKey, _arrayConstructor)
            && IsGetter(_arrayConstructor, GlobalSymbolRegistry.Species, _arraySpecies);

        private bool TryFlatFrame(JsArray array, double depth, out FlatFrame frame)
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

        /// <summary>
        /// <c>replaceAllLength(s, search, base, back, quote, exact)</c>: the length of <c>s.replaceAll(search, template)</c>
        /// for a template whose substitution at match position p is <c>base + back * p + quote * (s.length - p -
        /// search.length)</c> characters (<c>back</c> and <c>quote</c> count its <c>$`</c> and <c>$'</c>). Unless
        /// <c>exact</c>, counting stops once a length that only grows exceeds the single allocation limit.
        /// </summary>
        public JsValue ReplaceAllLength(JsValue self, JsValue[] arguments)
        {
            var text = arguments[0].AsString();
            var search = arguments[1].AsString();
            double @base = arguments[2].AsNumber(), back = arguments[3].AsNumber(), quote = arguments[4].AsNumber();
            var stopEarly = !arguments[5].AsBoolean() && @base >= search.Length;
            var advance = Math.Max(search.Length, 1);
            double total = text.Length;
            var matches = 0;
            for (var p = text.IndexOf(search, StringComparison.Ordinal); p >= 0 && !(stopEarly && total > _maxChars);
                 p = p + advance > text.Length ? -1 : text.IndexOf(search, p + advance, StringComparison.Ordinal))
            {
                total += @base - search.Length + (back * p) + (quote * (text.Length - p - search.Length));
                if (++matches % 65536 == 0)
                {
                    _engine.Constraints.Check();
                }
            }

            return total;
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

        private static bool CanReadShapeKeys(Engine engine)
        {
            try
            {
                var probe = new JsObject(engine);
                probe.FastSetDataProperty("a", JsValue.Null);
                return ForInStringKeys(probe) is { Count: 1 } keys && keys[0].ToString() == "a";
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
        private JsValue?[]? DenseElements(ArrayInstance array) =>
            _denseReadable && SparseField(array) is null or { Count: 0 } ? DenseField(array) : null;

        private struct FlatFrame
        {
            public JsValue?[] Elements;
            public uint Index;
            public uint Length;
            public double Depth;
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
                        Length += QuotedLength(value.AsString());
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
                    var dense = host.DenseElements(array);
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
                var keys = host._shapeKeysReadable ? ForInStringKeys(obj) : obj.GetOwnPropertyKeys(Types.String);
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
                        Length += QuotedLength(key.ToString()) + (gap > 0 ? 2 : 1);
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
}
