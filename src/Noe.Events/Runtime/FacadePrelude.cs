using System.Runtime.CompilerServices;
using Jint;
using Jint.Native;
using Jint.Native.Object;
using Jint.Runtime;
using Jint.Runtime.Descriptors;
using Jint.Runtime.Interop;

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
/// slice's memory budget, which <c>EndSlice</c> enforces even on a slice's last statement; untrusted scripts also run out
/// of process (<c>NoeEventsConfig.UntrustedHandlersOutOfProcess</c>).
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
/// which makes Jint step every built-in array iterator through it; String, RegExp String, Set and Map iterators are
/// stepped natively whatever their <c>next</c> is, so they are bounded by a string or a collection already built under
/// the budgets. Native loops that Jint already checks every 10,000 items (<c>Array.from</c>, spread, the
/// <c>Set</c>/<c>Map</c>/<c>WeakSet</c>/<c>WeakMap</c> constructors, <c>Object.fromEntries</c>, <c>groupBy</c>, array-like
/// loops) and loops that resume through promise jobs (<c>Array.fromAsync</c>) are left alone.
/// </para>
/// </remarks>
internal static class FacadePrelude
{
    public const string Source = """
(function (host, seed, opsJson, allocLimit, maxItems, jsonBrand, jsonQuotedLength, jsonPlainLength, regExpPlain, replaceAllLength) {
  'use strict';
  for (const name of ['__noe_host__', '__noe_seed__', '__noe_ops__', '__noe_alloc_limit__', '__noe_max_items__', '__noe_json_brand__',
    '__noe_json_quoted_length__', '__noe_json_plain_length__', '__noe_regexp_plain__', '__noe_replace_all_length__', 'eval', 'Function', 'WeakRef', 'FinalizationRegistry',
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

      let seen = 0, delta = 0;
      const metered = function (matched, position, str) {
        const result = toStr(apply(replacement, undefined, [matched, position, str]));
        refuse(what, (position + delta + result.length) * 2);
        delta += result.length - searchLength;
        if (++seen === matches) refuse(what, (length + delta) * 2);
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

  // RegExp.prototype[Symbol.replace]: a replacement template is expanded in script (GetSubstitution) and every
  // replacement is metered as the native builds the result, refusing once the written part exceeds the limit (the
  // unmatched tail can add at most the subject's own length after the last match).
  const regExpProto = RegExp.prototype, replaceKey = Symbol.replace, matchKey = Symbol.match;
  const regExpSourceOf = getOwnPropertyDescriptor(regExpProto, 'source').get;
  const nativeRegExpReplace = regExpProto[replaceKey];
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
  const regExpGuards = {
    [replaceKey](string, replaceValue) {
      const rx = this;
      if (!isObject(rx)) return apply(nativeRegExpReplace, rx, [string, replaceValue]);
      const what = 'RegExp.prototype[Symbol.replace]';
      const S = toStr(string);
      const functional = typeof replaceValue === 'function';
      const template = functional ? undefined : toStr(replaceValue);
      const literal = !functional && indexOf(template, '$', 0) === -1;

      // A plain RegExp (see regExpPlain) runs no script inside the native and matches at most once per position of S;
      // each match adds the template, or with $ references at most S.length + 1 characters per template character.
      // A global match with $ takes the native's loop that rebuilds the result per match: that copying is bounded too.
      if (!functional) {
        const kind = regExpPlain(rx);
        if (kind === 1 || kind === 2) {
          const n = S.length, matches = kind === 2 ? n + 1 : 1;
          const bound = n + (matches * (literal ? template.length : template.length * (n + 1)));
          if ((literal || kind === 1 ? bound : bound * matches) * 2 <= allocLimit) return apply(nativeRegExpReplace, rx, [S, template]);
        }
      }

      let written = 0, nextSource = 0;

      // Called with «matched, ...captures, position, S» and the named groups when the match has them.
      const metered = function (...args) {
        const n = args.length;
        const positionIndex = typeof args[n - 1] === 'string' && typeof args[n - 2] === 'number' ? n - 2 : n - 3;
        const matched = args[0], position = args[positionIndex];
        const kept = position >= nextSource;
        const before = kept ? written + (position - nextSource) : written;
        const replacement = literal ? template : functional
          ? toStr(apply(replaceValue, undefined, args))
          : getSubstitution(matched, S, position, args, positionIndex - 1, positionIndex === n - 3 ? args[n - 1] : undefined, template, before, what);
        if (kept) {
          written = before + replacement.length;
          if (written * 2 > allocLimit) refuse(what, written * 2);
          nextSource = position + matched.length;
        }

        return replacement;
      };
      return apply(nativeRegExpReplace, rx, [S, metered]);
    },
  };
  replaceMethodKey(regExpProto, replaceKey, '[Symbol.replace]', regExpGuards[replaceKey], 2);

  // Array join/toLocaleString: every element is converted here once (in order, like the native), the result size is
  // summed before it is built, and the native joins the converted strings. An array already being joined joins as ''.
  const arrayProto = Array.prototype, nativeJoin = arrayProto.join;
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
      return apply(nativeTypedFrom, this, [items, mapFn, thisArg]);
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

  const registrations = [];
  const on = function on(type, a, b) {
    let options, callback;
    if (arguments.length === 2) { callback = a; }
    else if (arguments.length === 3) { options = a; callback = b; }
    else { throw new TypeError('on(type, [options], callback) takes 2 or 3 arguments'); }
    if (typeof type !== 'string' || type.length === 0) throw new TypeError('on: type must be a non-empty string');
    if (options !== undefined && !isPlainObject(options)) throw new TypeError('on: options must be a plain object');
    if (typeof callback !== 'function') throw new TypeError('on: callback must be a function');
    registrations.push({ type, options: options === undefined ? null : stringify(options), callback });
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
    list: () => nativeStringify(registrations.map((r) => [r.type, r.options])),
    invoke: (index, ctxJson) => {
      const registration = registrations[index];
      const ctx = deepFreeze(parse(ctxJson));
      return (async () => { await registration.callback(ctx); })();
    },
  });
})(__noe_host__, __noe_seed__, __noe_ops__, __noe_alloc_limit__, __noe_max_items__, __noe_json_brand__, __noe_json_quoted_length__,
  __noe_json_plain_length__, __noe_regexp_plain__, __noe_replace_all_length__)
""";

    /// <summary>
    /// Set the prelude's host inputs on a fresh engine before <see cref="Source"/> runs (it deletes these globals): the
    /// single allocation limit in bytes, the most values a metered native iteration may collect, and the host halves of
    /// the guards, which inspect values without running any script.
    /// </summary>
    public static void Install(Engine engine, long allocLimit, uint maxItems)
    {
        ArgumentNullException.ThrowIfNull(engine);
        var host = new GuardHost(engine, allocLimit / 2);
        engine.SetValue("__noe_alloc_limit__", (double)allocLimit);
        engine.SetValue("__noe_max_items__", (double)maxItems);
        engine.SetValue("__noe_json_brand__", new ClrFunction(engine, "brand", JsonBrand, 1));
        engine.SetValue("__noe_json_quoted_length__", new ClrFunction(engine, "quotedLength", JsonQuotedLength, 1));
        engine.SetValue("__noe_json_plain_length__", new ClrFunction(engine, "plainLength", host.JsonPlainLength, 3));
        engine.SetValue("__noe_regexp_plain__", new ClrFunction(engine, "regExpPlain", host.RegExpPlain, 1));
        engine.SetValue("__noe_replace_all_length__", new ClrFunction(engine, "replaceAllLength", host.ReplaceAllLength, 6));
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
    /// The host halves of the fast paths that let the guarded <c>JSON.stringify</c> and
    /// <c>RegExp.prototype[Symbol.replace]</c> hand ordinary values straight to the native (FX-EVSEC4 M1): each one
    /// proves, without running any script, that the native call cannot run script either and how large its result is.
    /// The originals it compares against are captured when the engine is created, before any script runs.
    /// </summary>
    private sealed class GuardHost
    {
        private static readonly JsString ToJsonKey = new("toJSON");
        private static readonly JsString LengthKey = new("length");
        private static readonly JsString ExecKey = new("exec");

        // RegExp.prototype[Symbol.replace] reads "flags", whose getter reads every flag getter.
        private static readonly JsString[] FlagKeys =
        [
            new("flags"), new("hasIndices"), new("global"), new("ignoreCase"), new("multiline"), new("dotAll"),
            new("unicode"), new("unicodeSets"), new("sticky"),
        ];

        private readonly Engine _engine;
        private readonly long _maxChars;
        private readonly ObjectInstance _objectPrototype;
        private readonly ObjectInstance _arrayPrototype;
        private readonly ObjectInstance _regExpPrototype;
        private readonly JsValue _exec;
        private readonly JsValue?[] _flagGetters;

        // Containers found to hold something that is not plain, during the current JSON.stringify: asked about again
        // for a subtree, they are answered without another walk. Only "not plain" is remembered, since script that runs
        // later can make a plain value anything else, which would only make the prelude serialize more of it itself.
        private readonly HashSet<ObjectInstance> _notPlain = new(ReferenceEqualityComparer.Instance);

        public GuardHost(Engine engine, long maxChars)
        {
            _engine = engine;
            _maxChars = maxChars;
            _objectPrototype = engine.Intrinsics.Object.PrototypeObject;
            _arrayPrototype = (ObjectInstance)engine.Intrinsics.Array.Get("prototype");
            _regExpPrototype = (ObjectInstance)engine.Intrinsics.RegExp.Get("prototype");
            _exec = _regExpPrototype.GetOwnProperty(ExecKey).Value;
            _flagGetters = [.. FlagKeys.Select(key => _regExpPrototype.GetOwnProperty(key).Get)];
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
        /// <c>regExpPlain(rx)</c>: 0 unless <paramref name="arguments"/>[0] is a RegExp the native replace runs no script
        /// for (an own <c>lastIndex</c> only, the original prototype, its <c>exec</c> and flag getters untouched); then 1
        /// when it is not global (one match), 2 when it is global and the native builds the result in one pass (at most
        /// one match per position of the subject), and 3 when a global match takes the native's loop that rebuilds the
        /// result per match (sticky, Unicode or case-insensitive).
        /// </summary>
        public JsValue RegExpPlain(JsValue self, JsValue[] arguments)
        {
            if (arguments.Length == 0 || arguments[0] is not JsRegExp regex
                || !ReferenceEquals(regex.Prototype, _regExpPrototype) || regex.GetOwnPropertyKeys().Count != 1)
            {
                return 0;
            }

            var exec = _regExpPrototype.GetOwnProperty(ExecKey);
            if (exec.IsAccessorDescriptor() || !ReferenceEquals(exec.Value, _exec))
            {
                return 0;
            }

            for (var i = 0; i < FlagKeys.Length; i++)
            {
                if (_flagGetters[i] is null || !ReferenceEquals(_regExpPrototype.GetOwnProperty(FlagKeys[i]).Get, _flagGetters[i]))
                {
                    return 0;
                }
            }

            if (!regex.Global)
            {
                return 1;
            }

            return regex.Sticky || regex.Unicode || regex.UnicodeSets || regex.IgnoreCase ? 3 : 2;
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
                            JsObject obj => Object(obj, depth),

                            // Functions, wrappers, dates, errors, proxies, raw JSON, class instances, …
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
                    for (uint i = 0; i < length && Length <= host._maxChars; i++)
                    {
                        // A hole reads the prototype chain and a getter runs script.
                        var descriptor = array.GetOwnProperty(i);
                        if (descriptor == PropertyDescriptor.Undefined || descriptor.IsAccessorDescriptor())
                        {
                            return JsonKind.NotPlain;
                        }

                        var kind = Value(descriptor.Value, depth + 1);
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

                long members = 0;
                foreach (var key in obj.GetOwnPropertyKeys(Types.String))
                {
                    if (Length > host._maxChars)
                    {
                        break;
                    }

                    var descriptor = obj.GetOwnProperty(key);
                    if (descriptor == PropertyDescriptor.Undefined || !descriptor.Enumerable)
                    {
                        continue;
                    }

                    if (descriptor.IsAccessorDescriptor())
                    {
                        return JsonKind.NotPlain;
                    }

                    var kind = Value(descriptor.Value, depth + 1);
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
