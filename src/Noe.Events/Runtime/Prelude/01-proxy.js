  // ---- Proxy (FX-EVSEC6 A-H4) ---------------------------------------------------------------------------------------
  // Jint calls a proxy's traps from native code, and a native loop over a proxy (indexOf's [[HasProperty]] per element,
  // a join's [[Get]]) calls a native trap (a bound native doing O(n) work) per element with no statement in between.
  // Every proxy is created over a null-prototype handler whose 13 traps are script functions: each reads the user's
  // trap from the user's handler when the operation runs (the specification's GetMethod, once per operation), calls it
  // with the handler as `this`, or performs the target's own operation through the Reflect function captured here.
  const reflectOf = create(null);
  const trapNames = ['apply', 'construct', 'defineProperty', 'deleteProperty', 'get', 'getOwnPropertyDescriptor', 'getPrototypeOf',
    'has', 'isExtensible', 'ownKeys', 'preventExtensions', 'set', 'setPrototypeOf'];
  for (let i = 0; i < trapNames.length; i++) reflectOf[trapNames[i]] = Reflect[trapNames[i]];
  const reflectDefineProperty = reflectOf.defineProperty, reflectGetOwnPropertyDescriptor = reflectOf.getOwnPropertyDescriptor;
  const descriptorFields = ['value', 'writable', 'get', 'set', 'enumerable', 'configurable'];
  const proxyHandlerOf = (handler) => {
    const forward = create(null);
    for (let i = 0; i < trapNames.length; i++) {
      const name = trapNames[i], fallback = reflectOf[name];
      forward[name] = { [name]() {
        const trap = handler[name];
        if (trap !== undefined && trap !== null) {
          if (typeof trap !== 'function') throw new TypeErr("Proxy handler's " + name + ' trap is not a function');
          return apply(trap, handler, arguments);
        }

        // The descriptors the proxy passes and expects are read field by field: kept off Object.prototype.
        if (name === 'defineProperty') {
          const given = arguments[2], descriptor = create(null);
          for (let f = 0; f < descriptorFields.length; f++) {
            const field = descriptorFields[f];
            if (getOwnPropertyDescriptor(given, field) !== undefined) descriptor[field] = given[field];
          }

          return reflectDefineProperty(arguments[0], arguments[1], descriptor);
        }

        if (name === 'getOwnPropertyDescriptor') {
          const descriptor = reflectGetOwnPropertyDescriptor(arguments[0], arguments[1]);
          if (descriptor !== undefined) setPrototypeOf(descriptor, null);
          return descriptor;
        }

        return apply(fallback, undefined, arguments);
      } }[name];
    }

    return forward;
  };
  const proxyArguments = (target, handler) => {
    if (!isObject(target) || !isObject(handler)) throw new TypeErr('Cannot create proxy with a non-object as target or handler');
    return proxyHandlerOf(handler);
  };
  const nativeRevocable = NativeProxy.revocable;
  // A constructor without a prototype property, like Proxy: a bound function of a script function.
  // Clear the wrapped function's prototype so `({}) instanceof Proxy` throws TypeError like native Proxy (L-1).
  // Note (L-2): wrapping with all 13 forwarding traps means nested proxies (a proxy wrapping another script proxy)
  // trigger the inner proxy's spec invariant-check traps (getOwnPropertyDescriptor/isExtensible) as metered calls.
  const proxyImplementation = function Proxy(target, handler) {
    if (new.target === undefined) throw new TypeErr("Constructor Proxy requires 'new'");
    return new NativeProxy(target, proxyArguments(target, handler));
  };
  defineProperty(proxyImplementation, 'prototype', { value: undefined });
  const GuardedProxy = apply(bind, proxyImplementation, [undefined]);
  defineProperty(GuardedProxy, 'name', { value: 'Proxy', writable: false, enumerable: false, configurable: true });
  defineProperty(GuardedProxy, 'length', { value: 2, writable: false, enumerable: false, configurable: true });
  if (typeof nativeRevocable === 'function') {
    replaceMethod(GuardedProxy, 'revocable', { revocable(target, handler) {
      return apply(nativeRevocable, undefined, [target, proxyArguments(target, handler)]);
    } }.revocable, 2);
  }
  defineProperty(globalThis, 'Proxy', { value: GuardedProxy, writable: true, enumerable: false, configurable: true });

