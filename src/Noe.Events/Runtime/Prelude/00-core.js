(function (host, seed, allocLimit, maxItems, jsonBrand, jsonQuotedLength, jsonPlainLength, regExpInfo, replaceAllLength,
  scriptCallable, expandedLength, arrayFromLength, flatLength, elementKinds, regExpCount) {
  'use strict';
  for (const name of ['__noe_host__', '__noe_seed__', '__noe_alloc_limit__', '__noe_max_items__', '__noe_json_brand__',
    '__noe_json_quoted_length__', '__noe_json_plain_length__', '__noe_regexp_info__', '__noe_replace_all_length__',
    '__noe_script_callable__', '__noe_expanded_length__', '__noe_array_from_length__', '__noe_flat_length__', '__noe_element_kinds__',
    '__noe_regexp_count__', 'eval', 'Function', 'WeakRef', 'FinalizationRegistry',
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
  const bind = apply.bind, asIntN = BigInt.asIntN, nativeIsWellFormed = String.prototype.isWellFormed;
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

