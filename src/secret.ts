/** Keys and passwords in text: how to spot them and how to hide only the secret. Pure, without imports, for the page too. */

const HIDDEN = "(hidden)"

const PRIVATE_KEY = /-----BEGIN [A-Z ]{0,40}PRIVATE KEY(?: [A-Z ]{0,20})?-*(?:[\s\S]*?-----END [A-Z ]{0,40}PRIVATE KEY(?: [A-Z ]{0,20})?-*|[\s\S]*)/g
const WHOLE = [
  /\b(?:sk|rk|pk)[-_](?:live|test|proj|ant)?[-_]?[A-Za-z0-9_-]{16,}/g,
  /\b(?:gh[pousr]_|github_pat_|glpat-|xox[abprs]-|npm_)[A-Za-z0-9_-]{10,}/g,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\bAIza[0-9A-Za-z_-]{30,}/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{6,}/g,
]
const LOGIN = /\b([a-z][a-z0-9+.-]{0,20}:\/\/[^\s/:@?#]+:)([^\s/?#]+)(@)/gi
const BEARER = /(\bbearer\s{1,20})([A-Za-z0-9._~+\/=-]{16,})/gi
const NAMED = /((?:pass(?:word|wd|phrase)?|secret|token|api[ _-]?key|access[ _-]?key|_key|credential)s?["'`]?\s{0,20}(?:\bis\b|=|:)\s{0,20}["'`]?)([^\s"'`]{6,})/gi
// A long mix of large and small letters and digits is a key far more often than a word.
// Http(s) paths are left alone so shared document links stay intact; query values are still checked.
const MIXED = /https?:\/\/[^\s"'`<>?#]+|[A-Za-z0-9_+-]{30,}={0,2}/gi

const isMixed = (s: string) => s.length >= 32 && /[a-z]/.test(s) && /[A-Z]/.test(s) && /\d/.test(s)

/** Replaces every key or password in `text` with "(hidden)" and keeps all other words. */
export function hide(text: string): string {
  let out = text.replace(PRIVATE_KEY, HIDDEN)
  for (const r of WHOLE) out = out.replace(r, HIDDEN)
  out = out.replace(LOGIN, (m, pre: string, pass: string, at: string) => pass === HIDDEN ? m : pre + HIDDEN + at)
  out = out.replace(BEARER, (m, pre: string, val: string) => /\d/.test(val) ? pre + HIDDEN : m)
  out = out.replace(NAMED, (m, pre: string, val: string) => /[0-9!@#$%^&*+]/.test(val) ? pre + HIDDEN : m)
  out = out.replace(MIXED, m => /^https?:\/\//i.test(m) ? m : isMixed(m) ? HIDDEN : m)
  return out
}

export const looksSecret = (text: string): boolean => hide(text) !== text
