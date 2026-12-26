/** Keys and passwords in text: how to spot them and how to hide only the secret. Pure, without imports, for the page too. */

const HIDDEN = "(hidden)"

const PRIVATE_KEY = /-----BEGIN [A-Z ]{0,40}PRIVATE KEY(?: [A-Z ]{0,20})?-*(?:[\s\S]*?-----END [A-Z ]{0,40}PRIVATE KEY(?: [A-Z ]{0,20})?-*|[\s\S]*)/g
const WHOLE = [
  /\b(?:sk|rk|pk)[-_](?:live|test|proj|ant)?[-_]?[A-Za-z0-9_-]{16,}/g,
  // The tokens of a GitHub App go on after a dot: ghs_1234_eyJ….eyJ….sig
  /\b(?:gh[pousr]_|github_pat_|glpat-|xox[abprs]-|npm_)[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]{6,}){0,2}/g,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\bAIza[0-9A-Za-z_-]{30,}/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{6,}/g,
]
const LOGIN = /\b([a-z][a-z0-9+.-]{0,20}:\/\/[^\s/:@?#]+:)([^\s/?#]+)(@)/gi
const BEARER = /(\bbearer\s{1,20})([A-Za-z0-9._~+\/=-]{16,})/gi
const NAMED = /((?:pass(?:word|wd|phrase)?|senha|secret|segredo|token|api[ _-]?key|access[ _-]?key|_key|credential)s?["'`]?\s{0,20}(?:\bis\b|é|=|:),?\s{0,20}["'`]?)([^\s"'`]{6,})/gi
// A long mix of large and small letters and digits is a key far more often than a word. In a link it is more often a document.
const MIXED = /https?:\/\/[^\s"'`<>]+|[A-Za-z0-9_+-]{30,}={0,2}/gi
const PARAM = /([?&#])([^=&#]{1,60})=([^&#]+)/g
const KEY_PARAM = /(?:^|[_.-])(?:key|token|secret|pass|password|pwd|auth|credential|sig|signature)s?$/i
const SHORTCUT = /^(?:ctrl|control|strg|cmd|command|alt|option|shift|meta|super|win)(?:\+[^\s+]{1,12}){1,4}$/i

const isMixed = (s: string) => s.length >= 32 && /[a-z]/.test(s) && /[A-Z]/.test(s) && /\d/.test(s)

/** Hides the value that follows a word such as "password", and gives back what is not part of it. */
function named(m: string, pre: string, val: string) {
  // In a query string the next parameter begins here. A "&" without a name after it can be a part of a password.
  const next = val.search(/&[\w.%-]{1,60}=/)
  const own = next < 0 ? val : val.slice(0, next)
  const core = own.replace(/[,;.)\]}]+$/, "")
  // "is required!" and a shortcut are words, and a number of tokens is a setting.
  const bare = core.replace(/[!?:]+$/, "")
  if (!/[0-9!@#$%^&*+]/.test(bare) || SHORTCUT.test(bare) || (/token/i.test(pre) && /^\d[\d.,_]*[kKmM]?$/.test(bare))) return m
  return pre + HIDDEN + own.slice(core.length) + (next < 0 ? "" : val.slice(next))
}

/** In a link only a value whose name says that it is a key is hidden. Known kinds of keys are gone already. */
const link = (url: string) => url.replace(PARAM, (m, sign: string, name: string, val: string) =>
  val !== HIDDEN && KEY_PARAM.test(name) && val.length >= 6 && /\d/.test(val) ? `${sign}${name}=${HIDDEN}` : m)

/** Replaces every key or password in `text` with "(hidden)" and keeps all other words. */
export function hide(text: string): string {
  let out = text.replace(PRIVATE_KEY, HIDDEN)
  for (const r of WHOLE) out = out.replace(r, HIDDEN)
  out = out.replace(LOGIN, (m, pre: string, pass: string, at: string) => pass === HIDDEN ? m : pre + HIDDEN + at)
  out = out.replace(BEARER, (m, pre: string, val: string) => /\d/.test(val) ? pre + HIDDEN : m)
  out = out.replace(NAMED, named)
  return out.replace(MIXED, m => /^https?:\/\//i.test(m) ? link(m) : isMixed(m) ? HIDDEN : m)
}

export const looksSecret = (text: string): boolean => hide(text) !== text

const PIECE = 16_384
const MAX_PIECE = 65_536
const BEGIN_KEY = /-----BEGIN [A-Z ]{0,40}PRIVATE KEY(?: [A-Z ]{0,20})?-*/g
const END_KEY = /-----END [A-Z ]{0,40}PRIVATE KEY(?: [A-Z ]{0,20})?-*/g
const BORDER_KEY = /(?:(?:pass(?:word|wd|phrase)?|secret|token|api[ _-]?key|access[ _-]?key|_key|credential)s?["'`]?\s{0,20}(?:\bis\b|=|:)?\s{0,20}["'`]?|\bbearer\s{0,20}|-----BEGIN[^\n]{0,60})$/i

const yieldTick = () => new Promise<void>(resolve => setTimeout(resolve, 0))

/** Finds a safe split index >= `pos + 1` near `pos + PIECE` that never cuts a key or private key block in two. */
function nextCut(text: string, pos: number): { cut: number; unclosedKeyAt?: number } {
  const len = text.length
  let target = Math.min(len, pos + PIECE)

  // First check whether [pos, target] opens a PRIVATE KEY block without closing it.
  BEGIN_KEY.lastIndex = pos
  let lastBegin = -1
  for (let m = BEGIN_KEY.exec(text); m && m.index < target; m = BEGIN_KEY.exec(text)) {
    lastBegin = m.index
  }
  if (lastBegin >= 0) {
    END_KEY.lastIndex = lastBegin
    const endMatch = END_KEY.exec(text)
    if (!endMatch) return { cut: lastBegin, unclosedKeyAt: lastBegin }
    const blockEnd = endMatch.index + endMatch[0].length
    if (blockEnd > target) {
      const nl = text.indexOf("\n", blockEnd)
      return { cut: nl >= 0 && nl - blockEnd < 128 ? nl + 1 : blockEnd }
    }
  }

  if (target >= len) return { cut: len }

  // Prefer a newline boundary near target where the preceding tail is not a NAMED/BEARER prefix.
  const safeAt = (idx: number) => {
    const tail = text.slice(Math.max(pos, idx - 80), idx)
    return !BORDER_KEY.test(tail)
  }

  let cut = -1
  // Look backwards up to half a piece for a safe newline.
  for (let i = target; i > pos + (PIECE >> 1); i--) {
    if (text[i - 1] === "\n" && safeAt(i)) { cut = i; break }
  }
  // Otherwise look forwards for a safe newline within MAX_PIECE.
  if (cut < 0) {
    const hi = Math.min(len, pos + MAX_PIECE)
    let nl = text.indexOf("\n", target)
    while (nl >= 0 && nl < hi) {
      if (safeAt(nl + 1)) { cut = nl + 1; break }
      nl = text.indexOf("\n", nl + 1)
    }
  }
  // If a single line is huge, look for a safe whitespace boundary around target.
  if (cut < 0) {
    const hi = Math.min(len, pos + MAX_PIECE)
    for (let i = target; i < hi; i++) {
      const c = text.charCodeAt(i)
      if ((c === 32 || c === 9 || c === 13 || c === 10) && safeAt(i + 1)) { cut = i + 1; break }
    }
  }
  if (cut < 0) {
    // No whitespace for MAX_PIECE characters: advance to the next whitespace or end of string so an unbroken token stays whole.
    let i = Math.min(len, pos + MAX_PIECE)
    while (i < len) {
      const c = text.charCodeAt(i)
      if (c === 32 || c === 9 || c === 13 || c === 10) { i++; break }
      i++
    }
    cut = i
  }

  // Re-check if advancing `cut` crossed into a PRIVATE KEY header.
  if (cut > target) {
    BEGIN_KEY.lastIndex = target
    let lateBegin = -1
    for (let m = BEGIN_KEY.exec(text); m && m.index < cut; m = BEGIN_KEY.exec(text)) lateBegin = m.index
    if (lateBegin >= 0) {
      END_KEY.lastIndex = lateBegin
      const endMatch = END_KEY.exec(text)
      if (!endMatch) return { cut: lateBegin, unclosedKeyAt: lateBegin }
      const blockEnd = endMatch.index + endMatch[0].length
      if (blockEnd > cut) {
        const nl = text.indexOf("\n", blockEnd)
        return { cut: nl >= 0 && nl - blockEnd < 128 ? nl + 1 : blockEnd }
      }
    }
  }

  return { cut }
}

/** Runs `hide()` in pieces and yields between them so long transcripts never block the server or split a key. */
export async function hideAsync(text: string): Promise<string> {
  if (text.length <= PIECE) return hide(text)
  let out = ""
  let pos = 0
  while (pos < text.length) {
    const { cut, unclosedKeyAt } = nextCut(text, pos)
    if (unclosedKeyAt !== undefined) {
      if (unclosedKeyAt > pos) out += hide(text.slice(pos, unclosedKeyAt))
      out += HIDDEN
      break
    }
    const next = Math.max(pos + 1, cut)
    out += hide(text.slice(pos, next))
    pos = next
    if (pos < text.length) await yieldTick()
  }
  return out
}
