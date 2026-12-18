namespace Noe.Events.Runtime;

/// <summary>
/// The JavaScript prelude evaluated before every handler script. It strips unneeded globals, binds the seeded
/// <c>Math.random</c>, guards the intrinsics that build one large result in a single native call, builds the frozen
/// <c>__noe_facade__</c> and returns the runtime's private internals. Host functions and the original intrinsics are
/// captured in its closure and deleted from (or replaced on) the global object, so scripts can only reach the host
/// through the facade and only allocate through the guards.
/// </summary>
/// <remarks>
/// Allocation guards (FX-EVSEC3 M1): Jint checks the runtime's constraints between statements (and every 10,000 items
/// inside a few native loops), so one native call such as <c>'x'.repeat(2e8)</c>, <c>new ArrayBuffer(2 ** 30)</c> or a
/// join of many references to one large string allocated hundreds of MiB before any check. Each guarded intrinsic
/// converts its arguments once (user <c>valueOf</c>/<c>toString</c>/getters run exactly once), computes the size its
/// result would take, refuses with a catchable <c>RangeError</c> before allocating anything when no slice of the run
/// could ever hold it (more than <c>min(MemoryBytesPerSlice, MaxAllocatedBytes)</c> bytes), and otherwise hands the
/// converted values to the saved original. Anything smaller is metered as before: the per-slice and whole-run budgets
/// stop the run at the next statement check or when the slice ends. Constructors keep their prototype, statics and
/// <c>instanceof</c>/<c>ArrayBuffer.isView</c> behavior; <c>DataView</c> only views an existing buffer and is not
/// wrapped, and <c>SharedArrayBuffer</c> is stripped above.
/// </remarks>
internal static class FacadePrelude
{
    public const string Source = """
(function (host, seed, opsJson, allocLimit) {
  'use strict';
  for (const name of ['__noe_host__', '__noe_seed__', '__noe_ops__', '__noe_alloc_limit__', 'eval', 'Function', 'WeakRef', 'FinalizationRegistry',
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

  // ---- Allocation guards (FX-EVSEC3 M1; see the remarks in FacadePrelude.cs) ----------------------------------------
  const apply = Reflect.apply, construct = Reflect.construct, defineProperty = Object.defineProperty;
  const getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor, ownKeys = Reflect.ownKeys;
  const setPrototypeOf = Object.setPrototypeOf, create = Object.create, toObjectOf = Object, trunc = Math.trunc;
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
  const coercible = (v, what) => {
    if (v === undefined || v === null) throw new TypeErr(what + ' called on null or undefined');
    return v;
  };
  const refuse = (what, bytes) => {
    if (bytes > allocLimit) {
      throw new RangeErr(what + ': invalid length (' + bytes + ' bytes exceed the ' + allocLimit + '-byte single allocation limit)');
    }
  };
  const replaceMethod = (target, name, fn, length) => {
    defineProperty(fn, 'name', { value: name, writable: false, enumerable: false, configurable: true });
    defineProperty(fn, 'length', { value: length, writable: false, enumerable: false, configurable: true });
    defineProperty(target, name, { value: fn, writable: true, enumerable: false, configurable: true });
  };
  const replaceConstructor = (Native, Guarded, length) => {
    for (const key of ownKeys(Native)) {
      if (key !== 'prototype' && key !== 'length' && key !== 'name') defineProperty(Guarded, key, getOwnPropertyDescriptor(Native, key));
    }

    setPrototypeOf(Guarded, Object.getPrototypeOf(Native));
    defineProperty(Guarded, 'prototype', { value: Native.prototype, writable: false, enumerable: false, configurable: false });
    defineProperty(Guarded, 'name', { value: Native.name, writable: false, enumerable: false, configurable: true });
    defineProperty(Guarded, 'length', { value: length, writable: false, enumerable: false, configurable: true });
    defineProperty(Native.prototype, 'constructor', { value: Guarded, writable: true, enumerable: false, configurable: true });
    defineProperty(globalThis, Native.name, { value: Guarded, writable: true, enumerable: false, configurable: true });
  };

  // String results: two bytes per UTF-16 code unit.
  const stringProto = String.prototype;
  const nativeRepeat = stringProto.repeat, nativePadStart = stringProto.padStart, nativePadEnd = stringProto.padEnd;
  const pad = (self, maxLength, fillString, native, what) => {
    const s = toStr(coercible(self, what));
    const max = toLength(maxLength);
    if (max <= s.length) return s;
    const fill = fillString === undefined ? ' ' : toStr(fillString);
    if (fill.length === 0) return s;
    refuse(what, max * 2);
    return apply(native, s, [max, fill]);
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
  };
  replaceMethod(stringProto, 'repeat', stringGuards.repeat, 1);
  replaceMethod(stringProto, 'padStart', stringGuards.padStart, 1);
  replaceMethod(stringProto, 'padEnd', stringGuards.padEnd, 1);

  // Array join/toLocaleString: every element is converted here once (in order, like the native), the result size is
  // summed before it is built, and the native joins the converted strings. An array already being joined joins as ''.
  const arrayProto = Array.prototype, nativeJoin = arrayProto.join;
  const joining = [];
  setPrototypeOf(joining, null);
  let joinDepth = 0;
  const joinElements = (O, len, sep, what, convert) => {
    if (len === 0) return '';
    for (let i = 0; i < joinDepth; i++) {
      if (joining[i] === O) return '';
    }

    const parts = [];
    setPrototypeOf(parts, null);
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
  const arrayGuards = {
    join(separator) {
      const O = toObjectOf(coercible(this, 'Array.prototype.join'));
      const len = toLength(O.length);
      const sep = separator === undefined ? ',' : toStr(separator);
      return joinElements(O, len, sep, 'Array.prototype.join', toStr);
    },
    toLocaleString(locales, options) {
      const O = toObjectOf(coercible(this, 'Array.prototype.toLocaleString'));
      const len = toLength(O.length);
      const args = [locales, options];
      return joinElements(O, len, ',', 'Array.prototype.toLocaleString', (element) => {
        const method = element.toLocaleString;
        if (typeof method !== 'function') throw new TypeErr('toLocaleString is not a function');
        return toStr(apply(method, element, args));
      });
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

  const typedArrayProto = Object.getPrototypeOf(Int8Array.prototype);
  const typedLengthOf = getOwnPropertyDescriptor(typedArrayProto, 'length').get;
  const isTypedArray = (v) => {
    try { apply(typedLengthOf, v, []); return true; } catch (e) { return false; }
  };
  const guardTypedArray = (Native) => {
    const what = Native.name, bytesPerElement = Native.BYTES_PER_ELEMENT;
    const Guarded = function (...args) {
      if (new.target === undefined) throw new TypeErr('Constructor ' + what + " requires 'new'");
      if (args.length > 0) {
        const source = args[0];
        if (source !== null && (typeof source === 'object' || typeof source === 'function')) {
          if (isTypedArray(source)) {
            refuse(what, apply(typedLengthOf, source, []) * bytesPerElement);
          } else if (!isArrayBuffer(source)) {
            const usingIterator = source[iteratorKey];
            if (usingIterator !== undefined && usingIterator !== null) {
              // Iterated once, through the method read here; each step is metered as it runs.
              if (typeof usingIterator !== 'function') throw new TypeErr('Symbol.iterator is not a function');
              args[0] = { [iteratorKey]() { return apply(usingIterator, source, []); } };
            } else {
              // An array-like: its length is read once and pinned, its elements are read through the prototype chain.
              const length = toLength(source.length);
              refuse(what, length * bytesPerElement);
              const pinned = create(null);
              pinned.length = create(null);
              pinned.length.value = length;
              args[0] = create(source, pinned);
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

  const nativeTypedJoin = typedArrayProto.join;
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
  };
  replaceMethod(typedArrayProto, 'join', typedGuards.join, 1);

  const freeze = Object.freeze, getPrototypeOf = Object.getPrototypeOf, isArray = Array.isArray;
  const isFrozen = Object.isFrozen, keys = Object.keys, objectPrototype = Object.prototype;
  const parse = JSON.parse, stringify = JSON.stringify;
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
    list: () => stringify(registrations.map((r) => [r.type, r.options])),
    invoke: (index, ctxJson) => {
      const registration = registrations[index];
      const ctx = deepFreeze(parse(ctxJson));
      return (async () => { await registration.callback(ctx); })();
    },
  });
})(__noe_host__, __noe_seed__, __noe_ops__, __noe_alloc_limit__)
""";
}
