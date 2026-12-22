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
  const drainIterable = (items, what, max, check, method, bytesPerItem) => {
    const iterator = getIterator(items, method, what);
    const nextMethod = iterator.next;
    const values = newList();
    for (let count = 0; ; count++) {
      const step = apply(nextMethod, iterator, []);
      if (!isObject(step)) throw new TypeErr(what + ': the iterator result is not an object');
      if (step.done) return values;
      const value = step.value;
      if (count >= max) {
        closeQuietly(iterator);
        tooMany(what, max, bytesPerItem === undefined ? 0 : bytesPerItem, count + 1);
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
  const meteredArrayIteratorNext = arrayIteratorProto.next, arrayValues = arrayProto[iteratorKey];
  const arrayIterationIntact = () => {
    const next = getOwnPropertyDescriptor(arrayIteratorProto, 'next');
    return next !== undefined && next.value === meteredArrayIteratorNext;
  };

  // elementKinds(O): -1 unless O is an array whose elements the host reads directly; otherwise what they are. A native
  // that converts or compares an element in O(1) reads plain ones natively; a long string (or BigInt) converts or
  // compares in O(n), an object runs its conversion (possibly a native one), and a hole reads the prototype chain.
  const HOLE = 1, LONG = 2, OBJECT = 4, EMPTY_LIKE = 8;
  const plainElements = (O) => {
    const kinds = elementKinds(O);
    return kinds >= 0 && (kinds & (HOLE | LONG | OBJECT | EMPTY_LIKE)) === 0;
  };
  const isEmptyArrayLike = (O) => elementKinds(O) === EMPTY_LIKE;
  const nativeArraySlice = arrayProto.slice;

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

