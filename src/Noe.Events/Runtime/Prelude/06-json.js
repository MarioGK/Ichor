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

  // JSON.parse calls a reviver once per parsed value (key, value and the source-text context, the holder as `this`)
  // from a native walk: a native reviver is stepped like the callbacks above (FX-EVSEC6 A-H2). The facade keeps the
  // original captured above.
  const jsonParseGuards = {
    parse(text, reviver) {
      return arguments.length >= 2 && typeof reviver === 'function'
        ? apply(parse, this, [text, stepped(reviver, 3)])
        : apply(parse, this, arguments);
    },
  };
  replaceMethod(JSON, 'parse', jsonParseGuards.parse, 2);

