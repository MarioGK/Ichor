/** Static, quote-aware detection of shell commands that assign, append to, unset, or clear HOME. */

const MAX_DEPTH = 8
const MAX_NEST = 32
const MAX_INSPECTS = 256

const WORD_STOP = new Set([" ", "\t", "\r", "\f", "\v", "\n", ";", "|", "&", "(", ")", "<", ">"])
const SHELLS = new Set(["sh", "bash", "dash", "zsh", "ksh", "ash", "mksh"])
const PREFIX_KEYWORDS = new Set(["!", "{", "if", "then", "elif", "else", "while", "until", "do", "coproc", "}", "fi", "done"])
const TIMEOUT_VAL_OPTS = new Set(["--kill-after", "--signal"])
const NICE_VAL_OPTS = new Set(["--adjustment"])
const XARGS_VAL_OPTS = new Set(["--arg-file", "--delimiter", "--max-args", "--max-procs", "--max-chars", "--process-slot-var"])
const IONICE_VAL_OPTS = new Set(["--class", "--classdata", "--pgid", "--pid", "--uid"])
const STDBUF_VAL_OPTS = new Set(["--input", "--output", "--error"])

type WordToken = { kind: "word"; value: string; quoted: boolean; assignName?: string; subs: string[] }
type OpToken = { kind: "op"; value: string }
type RedirToken = { kind: "redir"; value: string; heredoc?: { body: string; quoted: boolean } }
type Token = WordToken | OpToken | RedirToken
type Budget = { left: number }

const isSpace = (ch: string) => ch === " " || ch === "\t" || ch === "\r" || ch === "\f" || ch === "\v"
const isHomeAssignText = (text: string) => /^HOME(?:\[[^\]]*\])?\+?=/.test(text)
const externalCommandName = (cmd: string) =>
  !cmd.includes("/") ? cmd : cmd.startsWith("/") ? cmd.slice(cmd.lastIndexOf("/") + 1) : undefined
const skipLineCont = (src: string, i: number) =>
  src.charAt(i) !== "\\" ? 0 : src.charAt(i + 1) === "\n" ? 2 : src.charAt(i + 1) === "\r" && src.charAt(i + 2) === "\n" ? 3 : 0

function extractAssignName(prefix: string): string | undefined {
  let base = prefix.endsWith("+") ? prefix.slice(0, -1) : prefix
  const br = base.indexOf("[")
  if (br > 0 && base.endsWith("]")) base = base.slice(0, br)
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(base) ? base : undefined
}

function readSingleQuote(src: string, start: number): { text: string; end: number } {
  const close = src.indexOf("'", start + 1)
  return close < 0 ? { text: src.slice(start + 1), end: src.length } : { text: src.slice(start + 1, close), end: close + 1 }
}

function readAnsiC(src: string, start: number): { text: string; end: number } {
  let i = start + 2, text = ""
  while (i < src.length) {
    const ch = src.charAt(i)
    if (ch === "'") return { text, end: i + 1 }
    if (ch === "\\" && i + 1 < src.length) {
      const next = src.charAt(i + 1), hex = next === "x" ? /^[0-9a-fA-F]{1,2}/.exec(src.slice(i + 2))?.[0] : undefined
      if (hex) { text += String.fromCharCode(parseInt(hex, 16)); i += 2 + hex.length; continue }
      text += next === "n" ? "\n" : next === "t" ? "\t" : next === "r" ? "\r" : next
      i += 2; continue
    }
    text += ch; i++
  }
  return { text, end: i }
}

function readBacktick(src: string, start: number, inDouble: boolean): { sub: string; raw: string; end: number } {
  let i = start + 1, sub = ""
  while (i < src.length) {
    const ch = src.charAt(i)
    if (ch === "`") return { sub, raw: src.slice(start, i + 1), end: i + 1 }
    const cont = skipLineCont(src, i)
    if (cont) { i += cont; continue }
    if (ch === "\\" && i + 1 < src.length) {
      const next = src.charAt(i + 1)
      if (next === "$" || next === "`" || next === "\\" || (inDouble && next === '"')) { sub += next; i += 2; continue }
    }
    sub += ch; i++
  }
  return { sub, raw: src.slice(start, i), end: i }
}

function readArith(src: string, start: number): number {
  let i = start + 3, depth = 0
  while (i < src.length) {
    const ch = src.charAt(i)
    if (ch === "\\") { i += i + 1 < src.length ? 2 : 1; continue }
    if (ch === "(") depth++
    else if (ch === ")") { if (depth === 0 && src.charAt(i + 1) === ")") return i + 2; if (depth > 0) depth-- }
    i++
  }
  return i
}

function readDollarParen(src: string, start: number, subs: string[] | null, nest: number): number {
  if (src.charAt(start + 2) === "(") return readArith(src, start)
  if (nest >= MAX_NEST) return start + 2
  const sub = readBalancedParen(src, start, 2, nest + 1)
  subs?.push(sub.inner)
  return sub.end
}

function readBalancedParen(src: string, start: number, openLen: number, nest: number): { inner: string; end: number } {
  let i = start + openLen, depth = 1, wordStart = true
  while (i < src.length && depth > 0) {
    const ch = src.charAt(i)
    if (wordStart && ch === "#") { while (i < src.length && src.charAt(i) !== "\n") i++; continue }
    if (ch === "\\") { i += i + 1 < src.length ? 2 : 1; wordStart = false; continue }
    if (ch === "'") { i = readSingleQuote(src, i).end; wordStart = false; continue }
    if (ch === '"') { i = readDoubleQuote(src, i, null, nest + 1).end; wordStart = false; continue }
    if (ch === "$" && src.charAt(i + 1) === "'") { i = readAnsiC(src, i).end; wordStart = false; continue }
    if (ch === "`") { i = readBacktick(src, i, false).end; wordStart = false; continue }
    if (ch === "(") { depth++; i++; wordStart = true; continue }
    if (ch === ")") {
      depth--
      if (depth === 0) return { inner: src.slice(start + openLen, i), end: i + 1 }
      i++; wordStart = true; continue
    }
    wordStart = isSpace(ch) || ch === "\n" || ch === ";" || ch === "|" || ch === "&"
    i++
  }
  return { inner: src.slice(start + openLen, i), end: i }
}

function readParamExpansion(src: string, start: number, subs: string[] | null, nest: number): number {
  let i = start + 2, braces = 1
  while (i < src.length && braces > 0) {
    const ch = src.charAt(i)
    if (ch === "\\") { i += i + 1 < src.length ? 2 : 1; continue }
    if (ch === "'") { i = readSingleQuote(src, i).end; continue }
    if (ch === '"' && nest < MAX_NEST) { i = readDoubleQuote(src, i, subs, nest + 1).end; continue }
    if (ch === "`") { const bt = readBacktick(src, i, false); subs?.push(bt.sub); i = bt.end; continue }
    if (ch === "$" && src.charAt(i + 1) === "(") { i = readDollarParen(src, i, subs, nest); continue }
    if (ch === "{") braces++; else if (ch === "}") braces--
    i++
  }
  return i
}

function readDoubleQuote(src: string, start: number, subs: string[] | null, nest: number): { text: string; end: number } {
  let i = start + 1, text = ""
  while (i < src.length) {
    const ch = src.charAt(i)
    if (ch === '"') return { text, end: i + 1 }
    const cont = skipLineCont(src, i)
    if (cont) { i += cont; continue }
    if (ch === "\\" && i + 1 < src.length) {
      const next = src.charAt(i + 1)
      text += next === '"' || next === "\\" || next === "$" || next === "`" ? next : "\\" + next
      i += 2; continue
    }
    if (ch === "`") { const bt = readBacktick(src, i, true); subs?.push(bt.sub); text += bt.raw; i = bt.end; continue }
    if (ch === "$" && src.charAt(i + 1) === "(") { const end = readDollarParen(src, i, subs, nest); text += src.slice(i, end); i = end; continue }
    if (ch === "$" && src.charAt(i + 1) === "{" && nest < MAX_NEST) { const end = readParamExpansion(src, i, subs, nest + 1); text += src.slice(i, end); i = end; continue }
    text += ch; i++
  }
  return { text, end: i }
}

function readWord(src: string, start: number): { token: WordToken; end: number } {
  let i = start, value = "", quoted = false, prefix = "", sawQuoteBeforeEq = false, sawEq = false
  let assignName: string | undefined
  const subs: string[] = []
  const markPrefix = (q: boolean) => { if (q) quoted = true; if (!sawEq) sawQuoteBeforeEq = true }

  while (i < src.length) {
    const ch = src.charAt(i)
    if ((ch === "<" || ch === ">") && src.charAt(i + 1) === "(") {
      markPrefix(false)
      const sub = readBalancedParen(src, i, 2, 0); subs.push(sub.inner); value += src.slice(i, sub.end); i = sub.end; continue
    }
    if (WORD_STOP.has(ch)) break
    const cont = skipLineCont(src, i)
    if (cont) { i += cont; continue }
    if (ch === "\\") { markPrefix(true); value += i + 1 < src.length ? src.charAt(i + 1) : "\\"; i += i + 1 < src.length ? 2 : 1; continue }
    if (ch === "'") { markPrefix(true); const sq = readSingleQuote(src, i); value += sq.text; i = sq.end; continue }
    if (ch === '"' || (ch === "$" && src.charAt(i + 1) === '"')) { markPrefix(true); const dq = readDoubleQuote(src, ch === "$" ? i + 1 : i, subs, 0); value += dq.text; i = dq.end; continue }
    if (ch === "$" && src.charAt(i + 1) === "'") { markPrefix(true); const ac = readAnsiC(src, i); value += ac.text; i = ac.end; continue }
    if (ch === "`") { markPrefix(false); const bt = readBacktick(src, i, false); subs.push(bt.sub); value += bt.raw; i = bt.end; continue }
    if (ch === "$" && src.charAt(i + 1) === "(") { markPrefix(false); const end = readDollarParen(src, i, subs, 0); value += src.slice(i, end); i = end; continue }
    if (ch === "$" && src.charAt(i + 1) === "{") { markPrefix(false); const end = readParamExpansion(src, i, subs, 0); value += src.slice(i, end); i = end; continue }
    if (!sawEq) {
      if (ch === "=") { sawEq = true; if (!sawQuoteBeforeEq) assignName = extractAssignName(prefix) }
      else if (!sawQuoteBeforeEq) prefix += ch
    }
    value += ch; i++
  }
  return { token: { kind: "word", value, quoted, assignName, subs }, end: i }
}

function matchRedir(src: string, i: number): string {
  const ch = src.charAt(i), next = src.charAt(i + 1)
  if (ch === "<") {
    if (src.startsWith("<<-", i)) return "<<-"
    if (src.startsWith("<<<", i)) return "<<<"
    return next === "<" || next === "&" || next === ">" ? src.slice(i, i + 2) : "<"
  }
  return next === ">" || next === "&" || next === "|" ? src.slice(i, i + 2) : ">"
}

function matchIoRedir(src: string, i: number): { full: string; op: string } | undefined {
  let j = i
  while (j < src.length && src.charAt(j) >= "0" && src.charAt(j) <= "9") j++
  const c = src.charAt(j)
  if (j === i || (c !== "<" && c !== ">") || src.charAt(j + 1) === "(") return undefined
  const op = matchRedir(src, j)
  return { full: src.slice(i, j + op.length), op }
}

function consumeHeredocs(src: string, start: number, pending: { redir: RedirToken; delim: string; stripTabs: boolean; quoted: boolean }[]): number {
  let i = start
  while (pending.length > 0 && i < src.length) {
    const hd = pending.shift()
    if (!hd) break
    let body = ""
    while (i < src.length) {
      const nl = src.indexOf("\n", i), end = nl < 0 ? src.length : nl
      const line = src.slice(i, end).replace(/\r$/, "")
      i = nl < 0 ? src.length : nl + 1
      if ((hd.stripTabs ? line.replace(/^\t+/, "") : line) === hd.delim) break
      body += line + (nl < 0 ? "" : "\n")
    }
    hd.redir.heredoc = { body, quoted: hd.quoted }
  }
  return i
}

function tokenize(src: string): Token[] {
  const tokens: Token[] = []
  const pending: { redir: RedirToken; delim: string; stripTabs: boolean; quoted: boolean }[] = []
  let expectDelim: { redir: RedirToken; stripTabs: boolean } | undefined
  let i = 0

  while (i < src.length) {
    const ch = src.charAt(i)
    if (isSpace(ch)) { i++; continue }
    const cont = skipLineCont(src, i)
    if (cont) { i += cont; continue }
    if (ch === "#") { const nl = src.indexOf("\n", i); i = nl < 0 ? src.length : nl; continue }
    if (ch === "\n") { tokens.push({ kind: "op", value: "\n" }); i = consumeHeredocs(src, i + 1, pending); expectDelim = undefined; continue }
    if (ch === ";" || ch === "|" || ch === "(" || ch === ")") {
      const op = ch === ";"
        ? (src.startsWith(";;&", i) ? ";;&" : src.startsWith(";;", i) || src.startsWith(";&", i) ? src.slice(i, i + 2) : ";")
        : ch === "|" && (src.charAt(i + 1) === "|" || src.charAt(i + 1) === "&") ? src.slice(i, i + 2) : ch
      tokens.push({ kind: "op", value: op }); i += op.length; expectDelim = undefined; continue
    }
    if (ch === "&") {
      const next = src.charAt(i + 1)
      if (next === "&") { tokens.push({ kind: "op", value: "&&" }); i += 2 }
      else if (next === ">") { const op = src.charAt(i + 2) === ">" ? "&>>" : "&>"; tokens.push({ kind: "redir", value: op }); i += op.length }
      else { tokens.push({ kind: "op", value: "&" }); i++ }
      expectDelim = undefined; continue
    }
    const redir = (ch === "<" || ch === ">") && src.charAt(i + 1) !== "("
      ? (() => { const op = matchRedir(src, i); return { full: op, op } })()
      : ch >= "0" && ch <= "9" ? matchIoRedir(src, i) : undefined
    if (redir) {
      const tok: RedirToken = { kind: "redir", value: redir.full }
      tokens.push(tok); i += redir.full.length
      expectDelim = redir.op === "<<" || redir.op === "<<-" ? { redir: tok, stripTabs: redir.op === "<<-" } : undefined
      continue
    }
    const { token, end } = readWord(src, i)
    tokens.push(token)
    if (expectDelim) {
      pending.push({ redir: expectDelim.redir, delim: token.value, stripTabs: expectDelim.stripTabs, quoted: token.quoted })
      expectDelim = undefined
    }
    i = end > i ? end : i + 1
  }
  return tokens
}

function extractUnquotedHeredocSubs(body: string): string[] {
  const subs: string[] = []
  let i = 0
  while (i < body.length) {
    const ch = body.charAt(i)
    if (ch === "\\" && i + 1 < body.length && "$`\\\n".includes(body.charAt(i + 1))) { i += 2; continue }
    if (ch === "`") { const bt = readBacktick(body, i, false); subs.push(bt.sub); i = bt.end; continue }
    if (ch === "$" && body.charAt(i + 1) === "(") { i = readDollarParen(body, i, subs, 0); continue }
    i++
  }
  return subs
}

function splitEnvS(s: string): string[] {
  const out: string[] = []
  const decodeEsc = (c: string) => (c === "_" ? " " : c === "n" ? "\n" : c === "t" ? "\t" : c)
  let i = 0
  while (i < s.length) {
    while (i < s.length && (isSpace(s.charAt(i)) || s.charAt(i) === "\n")) i++
    if (i >= s.length || s.charAt(i) === "#") break
    let cur = ""
    while (i < s.length) {
      const ch = s.charAt(i)
      if (isSpace(ch) || ch === "\n") break
      if (ch === "'") { const sq = readSingleQuote(s, i); cur += sq.text; i = sq.end; continue }
      if (ch === '"') {
        i++
        while (i < s.length && s.charAt(i) !== '"') {
          if (s.charAt(i) === "\\" && i + 1 < s.length) { cur += decodeEsc(s.charAt(i + 1)); i += 2; continue }
          cur += s.charAt(i++)
        }
        if (i < s.length) i++; continue
      }
      if (ch === "\\" && i + 1 < s.length) {
        const next = s.charAt(i + 1)
        if (next === "c") return out
        cur += decodeEsc(next); i += 2; continue
      }
      cur += ch; i++
    }
    out.push(cur)
  }
  return out
}

function checkAssignBuiltin(args: string[], allowPlus: boolean, unexportPrefix: "-" | "+", unexportFlag: string): boolean {
  let unexport = false, opts = true
  for (const a of args) {
    if (opts) {
      if (a === "--") { opts = false; continue }
      if ((a.startsWith("-") || (allowPlus && a.startsWith("+"))) && a.length > 1) {
        if (a.startsWith(unexportPrefix) && a.includes(unexportFlag)) unexport = true
        continue
      }
      opts = false
    }
    if (isHomeAssignText(a) || (unexport && a === "HOME")) return true
  }
  return false
}

function checkUnset(args: string[]): boolean {
  let onlyFunc = false, opts = true
  for (const a of args) {
    if (opts) {
      if (a === "--") { opts = false; continue }
      if (/^-[fvn]+$/.test(a)) { onlyFunc = a.includes("f") && !a.includes("v"); continue }
      opts = false
    }
    if (!onlyFunc && (a === "HOME" || /^HOME\[/.test(a))) return true
  }
  return false
}

function checkEnv(args: string[], stdinInputs: string[], depth: number, budget: Budget): boolean {
  if (depth > MAX_DEPTH || budget.left <= 0) return false
  const expandSplit = (val: string | undefined, nextK: number) =>
    val !== undefined && (budget.left--, checkEnv([...splitEnvS(val), ...args.slice(nextK)], stdinInputs, depth + 1, budget))
  let k = 0
  while (k < args.length) {
    const a = args[k]
    if (a === undefined) break
    if (a === "-") return true
    if (a === "--") { k++; break }
    if (a.startsWith("--")) {
      if (a === "--ignore-environment") return true
      if (a === "--unset") { if (args[k + 1] === "HOME") return true; k += 2; continue }
      if (a.startsWith("--unset=")) { if (a.slice("--unset=".length) === "HOME") return true; k++; continue }
      if (a === "--split-string") return expandSplit(args[k + 1], k + 2)
      if (a.startsWith("--split-string=")) return expandSplit(a.slice("--split-string=".length), k + 1)
      k += a === "--chdir" || a === "--argv0" ? 2 : 1; continue
    }
    if (a.startsWith("-") && a.length > 1) {
      let consumedNext = false
      for (let j = 1; j < a.length; j++) {
        const ch = a.charAt(j), rest = j + 1 < a.length ? a.slice(j + 1) : undefined
        if (ch === "i") return true
        if (ch === "u") { if ((rest ?? args[k + 1]) === "HOME") return true; if (rest === undefined) consumedNext = true; break }
        if (ch === "S") return expandSplit(rest ?? args[k + 1], rest !== undefined ? k + 1 : k + 2)
        if (ch === "C" || ch === "a") { if (rest === undefined) consumedNext = true; break }
      }
      k += consumedNext ? 2 : 1; continue
    }
    break
  }
  if (args[k] === "-") return true
  while (k < args.length) {
    const a = args[k]
    if (a === undefined) break
    if (isHomeAssignText(a)) return true
    if (a.includes("=") && !a.startsWith("=")) { k++; continue }
    break
  }
  return k < args.length && checkCommandStrings(args.slice(k), stdinInputs, depth, budget)
}

function checkShell(args: string[], stdinInputs: string[], depth: number, budget: Budget): boolean {
  let hasC = false, k = 0
  while (k < args.length) {
    const a = args[k]
    if (a === undefined) break
    if (a === "--" || a === "-") { k++; break }
    if (a.startsWith("--")) { k += a === "--rcfile" || a === "--init-file" ? 2 : 1; continue }
    if ((a.startsWith("-") || a.startsWith("+")) && a.length > 1) {
      let extra = 0
      for (let j = 1; j < a.length; j++) {
        const ch = a.charAt(j)
        if (ch === "c" && a.startsWith("-")) hasC = true
        if (ch === "o" || ch === "O") extra++
      }
      k += 1 + extra; continue
    }
    break
  }
  if (hasC) { const script = args[k]; return script !== undefined && inspectCommand(script, depth + 1, budget) }
  return k >= args.length && stdinInputs.some(input => inspectCommand(input, depth + 1, budget))
}

function skipOpts(args: string[], shortVal = "", longVal?: Set<string>, shortOptVal = ""): number {
  let k = 0
  while (k < args.length) {
    const a = args[k]
    if (a === undefined) break
    if (a === "--") return k + 1
    if (a.startsWith("--")) { k += !a.includes("=") && longVal?.has(a) ? 2 : 1; continue }
    if (a.startsWith("-") && a.length > 1) {
      let takesNext = false
      for (let j = 1; j < a.length; j++) {
        const ch = a.charAt(j)
        if (shortVal.includes(ch)) { if (j + 1 >= a.length) takesNext = true; break }
        if (shortOptVal.includes(ch)) break
      }
      k += takesNext ? 2 : 1
      continue
    }
    break
  }
  return k
}

function checkXargs(args: string[], depth: number, budget: Budget): boolean {
  const k = skipOpts(args, "adEIJLnPRs", XARGS_VAL_OPTS, "eil")
  for (let i = 0; i < k; i++) {
    const a = args[i]
    if (a === "--") break
    if (a === "--process-slot-var=HOME" || (a === "--process-slot-var" && args[i + 1] === "HOME")) return true
  }
  return k < args.length && checkCommandStrings(args.slice(k), [], depth, budget)
}

function checkCommandStrings(words: string[], stdinInputs: string[], depth: number, budget: Budget): boolean {
  const cmd = words[0]
  if (cmd === undefined) return false
  const args = words.slice(1)
  const runTail = (k: number, stdin = stdinInputs) => k < args.length && checkCommandStrings(args.slice(k), stdin, depth, budget)

  if (cmd === "export") return checkAssignBuiltin(args, false, "-", "n")
  if (cmd === "declare" || cmd === "typeset" || cmd === "local" || cmd === "readonly") return checkAssignBuiltin(args, true, "+", "x")
  if (cmd === "unset") return checkUnset(args)
  if (cmd === "eval") return inspectCommand(args.slice(args[0] === "--" ? 1 : 0).join(" "), depth + 1, budget)
  if (cmd === "command") {
    const k = skipOpts(args)
    for (let i = 0; i < k; i++) {
      const a = args[i]
      if (a === "--") break
      if (a && a.startsWith("-") && (a.includes("v") || a.includes("V"))) return false
    }
    return runTail(k)
  }
  if (cmd === "exec") {
    let k = 0
    while (k < args.length) {
      const a = args[k]
      if (a === undefined || !a.startsWith("-") || a === "-") break
      if (a === "--") { k++; break }
      let takesNext = false
      for (let j = 1; j < a.length; j++) {
        if (a.charAt(j) === "c") return true
        if (a.charAt(j) === "a") { if (j + 1 >= a.length) takesNext = true; break }
      }
      k += takesNext ? 2 : 1
    }
    return runTail(k)
  }

  const ext = externalCommandName(cmd)
  if (cmd === "builtin" || ext === "nohup") return runTail(args[0] === "--" ? 1 : 0)
  if (!ext) return false
  if (ext === "env") return checkEnv(args, stdinInputs, depth, budget)
  if (ext === "setsid") return runTail(skipOpts(args))
  if (ext === "nice") return runTail(skipOpts(args, "n", NICE_VAL_OPTS))
  if (ext === "ionice") return runTail(skipOpts(args, "cnPpu", IONICE_VAL_OPTS))
  if (ext === "stdbuf") return runTail(skipOpts(args, "ioe", STDBUF_VAL_OPTS))
  if (ext === "taskset") return runTail(skipOpts(args) + 1)
  if (ext === "timeout") return runTail(skipOpts(args, "ks", TIMEOUT_VAL_OPTS) + 1)
  if (ext === "xargs") return checkXargs(args, depth, budget)
  return SHELLS.has(ext) ? checkShell(args, stdinInputs, depth, budget) : false
}

const checkWordSubs = (token: Token, depth: number, budget: Budget) =>
  token.kind === "word" && token.subs.some(sub => inspectCommand(sub, depth + 1, budget))

function checkSimpleCommand(items: (WordToken | RedirToken)[], depth: number, budget: Budget): boolean {
  const words: WordToken[] = [], stdinInputs: string[] = []
  let skipTarget = false, prevRedir = ""

  for (const item of items) {
    if (item.kind === "redir") {
      if (item.heredoc) {
        if (!item.heredoc.quoted && extractUnquotedHeredocSubs(item.heredoc.body).some(s => inspectCommand(s, depth + 1, budget))) return true
        stdinInputs.push(item.heredoc.body)
      }
      skipTarget = true; prevRedir = item.value; continue
    }
    if (checkWordSubs(item, depth, budget)) return true
    if (skipTarget) { if (prevRedir.endsWith("<<<")) stdinInputs.push(item.value); skipTarget = false; prevRedir = ""; continue }
    words.push(item)
  }

  let idx = 0
  while (idx < words.length) {
    const w = words[idx]
    if (!w || w.assignName === undefined) break
    if (w.assignName === "HOME") return true
    idx++
  }
  return idx < words.length && checkCommandStrings(words.slice(idx).map(w => w.value), stdinInputs, depth, budget)
}

function inspectCommand(cmd: string, depth: number, budget: Budget): boolean {
  if (!cmd || depth > MAX_DEPTH || budget.left <= 0) return false
  budget.left--
  const tokens = tokenize(cmd), caseStack: ("pattern" | "body")[] = []
  let current: (WordToken | RedirToken)[] = []
  const flush = () => { if (!current.length) return false; const items = current; current = []; return checkSimpleCommand(items, depth, budget) }

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]
    if (!tok) break
    const caseMode = caseStack[caseStack.length - 1]
    if (caseMode === "pattern") {
      if (tok.kind === "word" && !tok.quoted && tok.value === "esac") caseStack.pop()
      else if (tok.kind === "op" && tok.value === ")") caseStack[caseStack.length - 1] = "body"
      else if (checkWordSubs(tok, depth, budget)) return true
      continue
    }
    if (tok.kind === "op") {
      if (flush()) return true
      if (caseMode === "body" && (tok.value === ";;" || tok.value === ";&" || tok.value === ";;&")) caseStack[caseStack.length - 1] = "pattern"
      continue
    }
    if (current.length === 0 && tok.kind === "word" && !tok.quoted) {
      if (tok.value === "esac" && caseMode === "body") { caseStack.pop(); continue }
      if (PREFIX_KEYWORDS.has(tok.value)) continue
      if (tok.value === "time") {
        while (tokens[i + 1]?.kind === "word" && !(tokens[i + 1] as WordToken).quoted && ((tokens[i + 1] as WordToken).value === "-p" || (tokens[i + 1] as WordToken).value === "--")) {
          if ((tokens[++i] as WordToken).value === "--") break
        }
        continue
      }
      if (tok.value === "function") { const next = tokens[i + 1]; if (next?.kind === "word") { if (checkWordSubs(next, depth, budget)) return true; i++ } continue }
      if (tok.value === "for" || tok.value === "select") {
        const v = tokens[i + 1]
        if (v?.kind === "word") { if (checkWordSubs(v, depth, budget) || (!v.quoted && v.value === "HOME")) return true; i++ }
        while (i + 1 < tokens.length) {
          const next = tokens[i + 1]
          if (!next || (next.kind === "op" && (next.value === ";" || next.value === "\n")) || (next.kind === "word" && !next.quoted && next.value === "do")) break
          if (checkWordSubs(next, depth, budget)) return true
          i++
        }
        continue
      }
      if (tok.value === "case") {
        while (i + 1 < tokens.length) {
          const next = tokens[++i]
          if (!next) break
          if (checkWordSubs(next, depth, budget)) return true
          if (next.kind === "word" && !next.quoted && next.value === "in") { caseStack.push("pattern"); break }
        }
        continue
      }
    }
    current.push(tok)
  }
  return flush()
}

/** True when a shell command assigns, appends to, unsets, or clears HOME (which breaks mise shims such as bun). */
export function changesHome(cmd: string): boolean {
  return !!cmd && inspectCommand(cmd, 0, { left: MAX_INSPECTS })
}
