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
const NAMED = /((?:pass(?:word|wd|phrase)?|secret|token|api[ _-]?key|access[ _-]?key|_key|credential)s?["'`]?\s{0,20}(?:\bis\b|=|:)\s{0,20}["'`]?)([^\s"'`]{6,})/gi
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
