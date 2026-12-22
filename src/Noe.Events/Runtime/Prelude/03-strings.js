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

  // Annex B CreateHTML with an attribute (FX-EVSEC6 A-M2): <tag attribute="V">S</tag>, every " of V written as &quot;
  // (six characters). Refused from the exact count of quotes whenever V's worst case could exceed the limit.
  const htmlMethods = [['anchor', 'a', 'name'], ['fontcolor', 'font', 'color'], ['fontsize', 'font', 'size'], ['link', 'a', 'href']];
  for (let i = 0; i < htmlMethods.length; i++) {
    const name = htmlMethods[i][0], native = stringProto[name];
    if (typeof native !== 'function') continue;
    const what = 'String.prototype.' + name, fixed = (2 * htmlMethods[i][1].length) + htmlMethods[i][2].length + 9;
    replaceMethod(stringProto, name, { [name](value) {
      const S = toStr(coercible(this, what));
      const V = toStr(value);
      if ((S.length + fixed + (V.length * 6)) * 2 > allocLimit) {
        refuse(what, (S.length + fixed + replaceAllLength(V, '"', 6, 0, 0, true)) * 2);
      }

      return apply(native, S, [V]);
    } }[name], 1);
  }

