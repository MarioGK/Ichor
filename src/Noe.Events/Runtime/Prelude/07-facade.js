  // ---- The facade -----------------------------------------------------------------------------------------------------
  // Counted loops: an iterator (Array.prototype[Symbol.iterator]) is the script's to replace (FX-EVSEC6 B-L4).
  const deepFreeze = (value) => {
    if (value !== null && typeof value === 'object' && !isFrozen(value)) {
      freeze(value);
      const ks = keys(value);
      for (let i = 0; i < ks.length; i++) deepFreeze(value[ks[i]]);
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
    if (nativeIsWellFormed !== undefined && !apply(nativeIsWellFormed, type, noArgs)) {
      throw new TypeError('on: type must be a well-formed string (no lone surrogate)');
    }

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

    // Checked again: stringify above ran the options' getters and toJSON, which may have called on() meanwhile.
    if (registrationCount >= maxItems) throw new RangeErr('on: more than ' + maxItems + ' registrations');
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

  const ops = __NOE_STATIC_OPS__;
  const facade = { on };
  for (let i = 0; i < ops.length; i++) {
    const module = ops[i][0], fn = ops[i][1];
    const path = module === null ? fn : module + '.' + fn;
    const bound = { [fn]: function (...args) { return call(path, args); } }[fn];
    if (module === null) { facade[fn] = bound; }
    else { (facade[module] = facade[module] || {})[fn] = bound; }
  }
  Object.defineProperty(globalThis, '__noe_facade__', { value: deepFreeze(facade), writable: false, configurable: false, enumerable: false });

  return freeze({
    typeAt: (index) => (typeof index === 'number' && index === trunc(index) && index >= 0 && index < registrationCount
      ? registrations[index].type
      : null),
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
})(__noe_host__, __noe_seed__, __noe_alloc_limit__, __noe_max_items__, __noe_json_brand__, __noe_json_quoted_length__,
  __noe_json_plain_length__, __noe_regexp_info__, __noe_replace_all_length__, __noe_script_callable__, __noe_expanded_length__,
  __noe_array_from_length__, __noe_flat_length__, __noe_element_kinds__, __noe_regexp_count__)
