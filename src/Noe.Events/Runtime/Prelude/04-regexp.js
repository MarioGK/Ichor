  // ---- RegExp (FX-EVSEC4 M1, FX-EVSEC5 H1/L3) ------------------------------------------------------------------------
  // regExpInfo(rx, S) describes a RegExp whose native methods run no script (an own lastIndex only, the original
  // prototype, exec and flag getters): PLAIN, its flags, the engine Jint picks for S (DOTNET: .NET's Regex; otherwise
  // Jint's own engine, used for u/v and as the case-folding fallback CASEFOLD) and whether it captures; SPECIES when the
  // native's Construct(SpeciesConstructor(rx), …) is the original RegExp and reads no accessor either; LOOKAROUND when
  // its source may hold a lookaround, inside which a capture can reach past its match (every match of /(?=(a)*)/g keeps
  // the rest of the subject's captures). The capture count (exact for DOTNET, an over-count otherwise) is in the bits
  // above 511. A native call that runs no script but could materialize a capture per match, or a result per match
  // before its first check, is taken over by script that runs one metered statement per match.
  const PLAIN = 1, GLOBAL = 2, STICKY = 4, UNICODE = 8, DOTNET = 16, CASEFOLD = 32, CAPTURES = 64, SPECIES = 128, LOOKAROUND = 256;
  const captureCountOf = (info) => trunc(info / 512);
  const unbounded = (info) => (info & (LOOKAROUND | CAPTURES)) === (LOOKAROUND | CAPTURES);

  // Whether .NET's matching of every match of rx in S, holding about perMatch bytes per match and `fixed` in all, fits
  // the limit: at once when even a match at every position would, else from the number of matches the host counts
  // (without allocating, stopping past the most that fit; FX-EVSEC6 A-M1).
  const matchesFit = (rx, S, perMatch, fixed) => {
    const room = allocLimit - fixed;
    if (room < perMatch) return false;
    const most = trunc(room / perMatch);
    if (S.length + 1 <= most && S.length < 1024) return true;
    const count = regExpCount(rx, S, most);
    return count >= 0 && count <= most;
  };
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
        || (literal && ((engine === DOTNET && !unbounded(info)) || ((engine & (DOTNET | STICKY)) === 0 && (info & CAPTURES) === 0))))) {
        const bound = n + ((global ? n + 1 : 1) * (literal ? template.length : template.length * (n + 1)));
        if (bound * 2 <= allocLimit) return apply(nativeRegExpReplace, rx, [S, template]);
      }

      // Any other global match on Jint's engine (sticky, Unicode, case folding) would collect every match, captures
      // included, before the first check, and a capture in a lookaround can grow with every match: script.
      if (global && (engine !== DOTNET || (!functional && unbounded(info)))) {
        return replaceInScript(rx, S, functional, functional ? replaceValue : template, true, what);
      }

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
        // One exec; a sticky .NET match steps and checks as it goes; .NET's Matches builds every match (about 288 bytes
        // each, 64 more per capture group, and the matched text) before the first check; Jint's engine materializes the
        // captures. A capture in a lookaround keeps a capture per position per match: script.
        const engine = info & (DOTNET | UNICODE | CASEFOLD | STICKY);
        if ((info & GLOBAL) === 0 || (!unbounded(info) && (engine === (DOTNET | STICKY)
          || (engine === DOTNET ? matchesFit(rx, S, 288 + (64 * captureCountOf(info)), 2 * S.length) : (info & CAPTURES) === 0)))) {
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

      // .NET's split without captures adds one substring per match and checks as it goes; with captures it allocates a
      // match and its groups per match (about 400 bytes, 160 more per group), and the pieces and captures (outside a
      // lookaround, each group's at most S). A primitive limit converts without script.
      const kind = info & (SPECIES | DOTNET | UNICODE | CASEFOLD | CAPTURES);
      if ((limit === undefined || typeof limit === 'number') && (
        (kind === (SPECIES | DOTNET) && (limit === 0 || S.length < 1024 || matchesFit(rx, S, 1, 0)))
        || (kind === (SPECIES | DOTNET | CAPTURES)
          && !unbounded(info) && matchesFit(rx, S, 400 + (160 * captureCountOf(info)), 2 * S.length * (1 + captureCountOf(info)))))) {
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

