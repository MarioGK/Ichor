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
  const typedTagOf = getOwnPropertyDescriptor(typedArrayProto, Symbol.toStringTag).get;
  const nativeTypedFill = typedArrayProto.fill;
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
  // ToNumber, or ToBigInt (BigInt.asIntN converts exactly like it), of one element, run as its own metered statement:
  // the native converts every element of an array, array-like or iterable in one loop, and a long numeric string (or an
  // object with a native valueOf) costs O(n) to convert (FX-EVSEC6 A-H5). A dense array of primitives that convert in
  // O(1) is read natively.
  const converterOf = (bigint) => (bigint ? (v) => apply(asIntN, undefined, [64, v]) : (v) => +v);
  const isBigIntArray = (name) => name === 'BigInt64Array' || name === 'BigUint64Array';
  const initEmptyTypedArray = (target, length) => {
    if (length > 0) {
      const tag = apply(typedTagOf, target, noArgs);
      if (tag === 'Float16Array' || tag === 'Float32Array' || tag === 'Float64Array') {
        apply(nativeTypedFill, target, [NaN, 0, length]);
      } else if (isBigIntArray(tag)) {
        target[0] = undefined;
      } else {
        apply(nativeTypedFill, target, [0, 0, length]);
      }
    }
    return target;
  };
  const guardTypedArray = (Native) => {
    const what = Native.name, bytesPerElement = Native.BYTES_PER_ELEMENT, convert = converterOf(isBigIntArray(what));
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
              if (typeof usingIterator !== 'function') throw new TypeErr('Symbol.iterator is not a function');
              if (usingIterator === arrayValues && arrayIterationIntact() && plainElements(source)
                && (new.target === Guarded || arrayFromLength(source) >= 0)) {
                // The original iterator over a dense array of plain data reads exactly its elements, in order.
                // When subclassing (new.target !== Guarded), snapshot into an unreachable null-prototype array so a
                // custom new.target.prototype getter cannot swap expensive elements into source before native copy.
                const length = toLength(source.length);
                refuse(what, length * bytesPerElement);
                if (new.target === Guarded) {
                  args[0] = pinnedArrayLike(source, length);
                } else {
                  const copy = apply(nativeArraySlice, source, noArgs);
                  setPrototypeOf(copy, null);
                  args[0] = copy;
                }
              } else {
                // Iterated once, through the method read here, one metered step at a time, refusing (before the
                // native allocates the array) more elements than the single allocation limit holds; then converted.
                const values = drainIterable(source, what, trunc(allocLimit / bytesPerElement), undefined, usingIterator, bytesPerElement);
                for (let k = 0; k < values.length; k++) values[k] = convert(values[k]);
                args[0] = values;
              }
            } else {
              const length = toLength(source.length);
              refuse(what, length * bytesPerElement);
              if (new.target === Guarded && plainElements(source)) {
                args[0] = pinnedArrayLike(source, length);
              } else {
                // Allocate the target directly (no scratch list); check isEmptyArrayLike after construction so a
                // custom new.target.prototype getter cannot populate source between check and fill.
                const target = construct(Native, [length], new.target);
                if (isEmptyArrayLike(source)) return initEmptyTypedArray(target, length);
                for (let k = 0; k < length; k++) target[k] = source[k];
                return target;
              }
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
  // guarded constructor then refuses when too large); an array-like source has its length pinned. The native converts
  // every value after it collected them: unless they are the elements of a typed array or of a dense array of plain
  // data, an identity map function makes each conversion follow a metered statement. %TypedArray%.of past two
  // values, and %TypedArray%.prototype.set from anything but a typed array or such an array, set each element here.
  const nativeTypedFrom = TypedArray.from, nativeTypedOf = TypedArray.of, nativeTypedSet = typedArrayProto.set;
  const emptyFrozenArray = freeze(newList());
  const typedValues = typedArrayProto[iteratorKey];
  const identity = function (value) { return value; };
  const typedStatics = {
    from(source, mapFn, thisArg) {
      const what = '%TypedArray%.from';
      if (typeof this !== 'function') throw new TypeErr(what + ': this is not a constructor');
      if (mapFn !== undefined && typeof mapFn !== 'function') throw new TypeErr(what + ': the map function is not a function');
      coercible(source, what);
      const usingIterator = source[iteratorKey];
      if (usingIterator !== undefined && usingIterator !== null) {
        const items = meteredIterable(source, what, allocLimit, 1, usingIterator);
        const plain = arrayIterationIntact() && (usingIterator === typedValues ? isTypedArray(source) : usingIterator === arrayValues && plainElements(source));
        return apply(nativeTypedFrom, this, [items, mapFn !== undefined ? stepped(mapFn, 2) : (plain ? undefined : identity), thisArg]);
      }

      const obj = toObjectOf(source);
      const len = toLength(obj.length);
      if (!isConstructor(this)) throw new TypeErr(what + ': this is not a constructor');
      const target = construct(this, [len]);
      // Validate non-detached / in-bounds target (including len === 0 and resized buffers) in O(1) with no user code.
      if (typeof nativeTypedSet === 'function') apply(nativeTypedSet, target, [emptyFrozenArray, 0]);
      if (apply(typedLengthOf, target, noArgs) < len) throw new TypeErr(what + ': the constructor made a typed array shorter than ' + len);
      if (mapFn !== undefined) {
        const mapping = stepped(mapFn, 2);
        for (let k = 0; k < len; k++) target[k] = apply(mapping, thisArg, [obj[k], k]);
      } else if (isEmptyArrayLike(obj)) {
        return initEmptyTypedArray(target, len);
      } else {
        for (let k = 0; k < len; k++) target[k] = obj[k];
      }
      return target;
    },
    of(...items) {
      const what = '%TypedArray%.of', len = items.length;
      if (len <= 2) return apply(nativeTypedOf, this, items);
      const C = this;
      if (!isConstructor(C)) throw new TypeErr(what + ': this is not a constructor');
      const target = construct(C, [len]);
      if (apply(typedLengthOf, target, noArgs) < len) throw new TypeErr(what + ': the constructor made a typed array shorter than ' + len);
      for (let k = 0; k < len; k++) target[k] = items[k];
      return target;
    },
  };
  replaceMethod(TypedArray, 'from', typedStatics.from, 1);
  if (typeof nativeTypedOf === 'function') replaceMethod(TypedArray, 'of', typedStatics.of, 0);
  const typedSetGuards = {
    set(source, offset) {
      const what = '%TypedArray%.prototype.set';
      apply(typedLengthOf, this, noArgs);
      const targetOffset = toIntegerOrInfinity(offset);
      if (targetOffset < 0) throw new RangeErr(what + ': offset is out of bounds');
      if (!isObject(source) || isTypedArray(source) || plainElements(source)) {
        return apply(nativeTypedSet, this, [source, targetOffset]);
      }
      apply(nativeTypedSet, this, [emptyFrozenArray, 0]);
      const targetLength = apply(typedLengthOf, this, noArgs);
      const srcLength = toLength(source.length);
      if (targetOffset === Infinity || srcLength + targetOffset > targetLength) throw new RangeErr(what + ': offset is out of bounds');
      for (let k = 0; k < srcLength; k++) this[targetOffset + k] = source[k];
      return undefined;
    },
  };
  if (typeof nativeTypedSet === 'function') replaceMethod(typedArrayProto, 'set', typedSetGuards.set, 1);

  const nativeTypedJoin = typedArrayProto.join, nativeTypedToLocaleString = typedArrayProto.toLocaleString;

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

  // Without a comparator, Array.prototype.sort/toSorted compare the elements' strings in a native sort that checks
  // nothing: two long strings (or what an object or a BigInt converts to) compare in O(n) each time (FX-EVSEC6 A-H5).
  // Unless every element is a primitive that converts to a short string, SortCompare runs here, one statement a call.
  const defaultCompare = function (x, y) {
    const a = toStr(x), b = toStr(y);
    return a < b ? -1 : (b < a ? 1 : 0);
  };
  for (const name of ['sort', 'toSorted']) {
    guardCallback(typedArrayProto, name, 0, 2);
    const native = arrayProto[name];
    if (typeof native !== 'function') continue;
    replaceMethod(arrayProto, name, { [name](comparefn) {
      if (comparefn !== undefined) return apply(native, this, [stepped(comparefn, 2)]);
      return apply(native, this, plainElements(this) ? noArgs : [defaultCompare]);
    } }[name], 1);
  }

  guardCallback(Map.prototype, 'forEach', 0, 3);
  guardCallback(setProto, 'forEach', 0, 3);
  guardCallback(Object, 'groupBy', 1, 2);
  guardCallback(Map, 'groupBy', 1, 2);

  // ---- Per-element conversions and comparisons (FX-EVSEC6 A-H5) ----------------------------------------------------
  // Each native below converts or compares every element (or argument) in one loop that checks every 10,000 items at
  // most: a long numeric string costs O(n) to convert and a long string O(n) to compare. Past a couple of items, or
  // when an element can cost more than O(1), the loop runs here, one metered statement per item, converting each value
  // once and in order, and the native gets the converted values.
  for (const name of ['max', 'min', 'hypot']) {
    const native = Math[name];
    if (typeof native !== 'function') continue;
    replaceMethod(Math, name, { [name](...args) {
      const count = args.length;
      if (count <= 2 || plainElements(args)) return apply(native, undefined, args);
      setPrototypeOf(args, null);
      for (let i = 0; i < count; i++) args[i] = +args[i];
      return apply(native, undefined, args);
    } }[name], 2);
  }

  const nativeFromCharCode = String.fromCharCode, nativeFromCodePoint = String.fromCodePoint;
  const codeUnitGuards = {
    fromCharCode(...args) {
      const count = args.length;
      if (count <= 2) return apply(nativeFromCharCode, undefined, args);
      refuse('String.fromCharCode', count * 2);
      if (plainElements(args)) return apply(nativeFromCharCode, undefined, args);
      setPrototypeOf(args, null);
      for (let i = 0; i < count; i++) args[i] = +args[i];
      return apply(nativeFromCharCode, undefined, args);
    },
    fromCodePoint(...args) {
      const what = 'String.fromCodePoint', count = args.length;
      if (count <= 2) return apply(nativeFromCodePoint, undefined, args);
      if (count * 4 <= allocLimit && plainElements(args)) return apply(nativeFromCodePoint, undefined, args);
      setPrototypeOf(args, null);
      let units = 0;
      for (let i = 0; i < count; i++) {
        const next = +args[i];
        if (next !== trunc(next) || next < 0 || next > 0x10FFFF) throw new RangeErr(what + ': invalid code point ' + next);
        units += next > 0xFFFF ? 2 : 1;
        args[i] = next;
      }

      refuse(what, units * 2);
      return apply(nativeFromCodePoint, undefined, args);
    },
  };
  replaceMethod(String, 'fromCharCode', codeUnitGuards.fromCharCode, 1);
  if (typeof nativeFromCodePoint === 'function') replaceMethod(String, 'fromCodePoint', codeUnitGuards.fromCodePoint, 1);

  // includes/indexOf/lastIndexOf compare a string in O(its length) per element of the same length, and a BigInt in
  // O(its size) per BigInt element: a long string or any BigInt is searched for here (HasProperty before Get for
  // indexOf/lastIndexOf, holes read as undefined by includes; === is SameValueZero for both).
  const nativeIncludes = arrayProto.includes, nativeArrayIndexOf = arrayProto.indexOf, nativeLastIndexOf = arrayProto.lastIndexOf;
  const longSearch = (v) => (typeof v === 'string' && v.length > 256) || typeof v === 'bigint';
  const searchGuards = {
    includes(searchElement, fromIndex) {
      if (!longSearch(searchElement)) return apply(nativeIncludes, this, arguments);
      const O = toObjectOf(coercible(this, 'Array.prototype.includes'));
      const len = toLength(O.length);
      if (len === 0) return false;
      let k = toIntegerOrInfinity(fromIndex);
      if (k === Infinity) return false;
      if (k < 0) k = len + k < 0 ? 0 : len + k;
      for (; k < len; k++) {
        if (O[k] === searchElement) return true;
      }

      return false;
    },
    indexOf(searchElement, fromIndex) {
      if (!longSearch(searchElement)) return apply(nativeArrayIndexOf, this, arguments);
      const O = toObjectOf(coercible(this, 'Array.prototype.indexOf'));
      const len = toLength(O.length);
      if (len === 0) return -1;
      let k = toIntegerOrInfinity(fromIndex);
      if (k === Infinity) return -1;
      k = k < 0 ? (len + k < 0 ? 0 : len + k) : k + 0;
      for (; k < len; k++) {
        if (k in O && O[k] === searchElement) return k;
      }

      return -1;
    },
    lastIndexOf(searchElement, fromIndex) {
      if (!longSearch(searchElement)) return apply(nativeLastIndexOf, this, arguments);
      const O = toObjectOf(coercible(this, 'Array.prototype.lastIndexOf'));
      const len = toLength(O.length);
      if (len === 0) return -1;
      let k = arguments.length > 1 ? toIntegerOrInfinity(fromIndex) : len - 1;
      if (k === -Infinity) return -1;
      k = k >= 0 ? (k < len - 1 ? k + 0 : len - 1) : len + k;
      for (; k >= 0; k--) {
        if (k in O && O[k] === searchElement) return k;
      }

      return -1;
    },
  };
  replaceMethod(arrayProto, 'includes', searchGuards.includes, 1);
  replaceMethod(arrayProto, 'indexOf', searchGuards.indexOf, 1);
  replaceMethod(arrayProto, 'lastIndexOf', searchGuards.lastIndexOf, 1);

  // ---- Map, Set, WeakMap, WeakSet (FX-EVSEC6 A-H3) -----------------------------------------------------------------
  // Their constructors call the adder (`add` or `set`, read from the new collection) once per value from a native loop
  // checked every 10,000 values: a replaced adder doing O(n) native work per call, or (Map and Set) a long string key
  // hashed per value, ran unchecked in between. The original adder on the original prototype runs natively, over a
  // string or a plain array (each stepped in O(1) or through the script array iterator next) or else a metered
  // iterator; any other adder, or a subclass, is called here once per value, one metered statement per step, with the
  // specification's order (the collection created, the adder read and checked, then the iterator stepped and closed
  // when an adder call or an entry read throws).
  const nativeStringIterator = stringProto[iteratorKey];
  const plainIterable = (items) => {
    if (typeof items === 'string') {
      const method = getOwnPropertyDescriptor(stringProto, iteratorKey);
      return method !== undefined && method.value === nativeStringIterator;
    }

    return arrayFromLength(items) >= 0 && arrayIterationIntact();
  };
  const guardCollection = (Native, adderName, entries) => {
    const what = Native.name, proto = Native.prototype, originalAdder = proto[adderName];
    const Guarded = function (iterable) {
      if (new.target === undefined) throw new TypeErr('Constructor ' + what + " requires 'new'");
      if (iterable === undefined || iterable === null) return construct(Native, noArgs, new.target);
      if (new.target === Guarded) {
        const adder = getOwnPropertyDescriptor(proto, adderName);
        if (adder !== undefined && adder.value === originalAdder) {
          return construct(Native, [!plainIterable(iterable) ? meteredIterable(iterable, what, Infinity, 0) : iterable], Guarded);
        }
      }

      const collection = construct(Native, noArgs, new.target);
      const adder = collection[adderName];
      if (typeof adder !== 'function') throw new TypeErr(what + ': ' + adderName + ' is not a function');
      const iterator = getIterator(iterable, undefined, what);
      const nextMethod = iterator.next;
      for (;;) {
        const step = apply(nextMethod, iterator, noArgs);
        if (!isObject(step)) throw new TypeErr(what + ': the iterator result is not an object');
        if (step.done) return collection;
        const value = step.value;
        try {
          if (!entries) {
            apply(adder, collection, [value]);
          } else {
            if (!isObject(value)) throw new TypeErr(what + ': an iterator value is not an entry object');
            apply(adder, collection, [value[0], value[1]]);
          }
        } catch (e) {
          closeQuietly(iterator);
          throw e;
        }
      }
    };
    replaceConstructor(Native, Guarded, 0);
  };
  guardCollection(Map, 'set', true);
  guardCollection(NativeSet, 'add', false);
  guardCollection(NativeWeakMap, 'set', true);
  if (typeof WeakSet === 'function') guardCollection(WeakSet, 'add', false);

  // Array.from: the map function is stepped. Array.from(array) of a genuine dense array of data elements, iterated by
  // the default iterator (FX-EVSEC4 made its next a script function: one statement and one result object per element),
  // is a copy of its elements: the native slice makes it in one pass, with no script to run.
  const nativeArrayFrom = NativeArray.from;
  const arrayStatics = {
    from(items, mapFn, thisArg) {
      if (this === NativeArray && mapFn === undefined) {
        const length = arrayFromLength(items);
        if (length >= 0 && arrayIterationIntact()) return apply(nativeArraySlice, items, noArgs);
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

