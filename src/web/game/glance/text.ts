// --- Plain-language sanitization & programmer-word detection ---
import { MAX_LINE } from "./shared.ts"

const NEEDS_CLEAN = /[/`\\_]|\.[a-z]|[a-z0-9]\(|\b(?:[0-9a-f]{7,40}|lines?\s+\d|branch|c(?:ommit|onflict)|git|helper\s+check|judg|main|merg|nan|origin|p(?:rompts?|roxy|ush)|rebas|stt|thread|undefined|worktree)/i

/** Remaining patterns in NEEDS_CLEAN not already excluded by hasCodeWords. */
export const NEEDS_CLEAN_REST = /[_]|\.[a-z]|[a-z0-9]\(|\b(?:conflict|judg(?:e|ing|ed)|main|nan|undefined)\b/i

/** Fast non-backtracking camelCase (`namesNote`) and SCREAMING_SNAKE (`BUILDS_ON`) detector. */
const CODE_CASE = /[a-z][A-Z]|[A-Z]_[A-Z]/

/** Fast trie-factored programmer/code terminology detector. */
const CODE_WORDS = /[/\\`]|\(\)|\.(?:tsx?|jsx?|css|html|md|json|sh|sql|toml|ya?ml)\b|\b(?:[0-9a-f]{7,40}|lines?\s+\d|a(?:pi|ria)|b(?:aseline|enchmark|ranch(?:es)?|uffer)|c(?:aches?|ached|dp|hromium|li|ommits?|omponent|onfig|sp|ss)|d(?:aemon|atabase|iffs?|om)|e(?:ndpoints?|ngine|nv)|f(?:irefox|lag|unction)|git|h(?:andler|eic|elper\s+checks?|ook|tml|ttp)|i(?:dempotent|ndex)|j(?:son|wt)|l(?:azy-loaded|ibrary|inter)|m(?:arkdown|erg(?:es?|ed|ing)|ethod|odule)|origin|p(?:arsers?|ayload|rocess|rompts?|rops|roxy|ush(?:es|ed|ing)?)|query|r(?:ebase|efactor|egex|outes?)|s(?:chema|cripts?|ockets?|ql|se|sr|tore|tt|vg)|t(?:hreads?|okens?)|variable|w(?:av|ebhook|ebkit|ebsocket|orker|orktrees?))\b/i

export const hasCodeWords = (s: string) => CODE_CASE.test(s) || CODE_WORDS.test(s)

export function stripEndDots(s: string): string {
  let e = s.length
  while (e > 0 && s.charCodeAt(e - 1) === 46) e--
  return e === s.length ? s : s.slice(0, e).trimEnd()
}

const RE_BACKTICK_CMD = /`[^`]*[/.][^`]*`/g
const RE_BACKTICK = /`([^`]+)`/g
const RE_BRANCH_REF = /\b(?:(?:on|into|from|with|to|of)\s+)?(?:refs\/remotes\/)?(?:origin\/)?ichor\/[\w.-]+\b/gi
const RE_ORIGIN_MAIN = /\b(?:(?:on|into|from|with|to)\s+)?origin\/(?:main|master|[\w.-]+)\b/gi
const RE_URL_ROUTE_LIST = /\b(?:on|at|via)\s+(?:\/[a-z][\w-]*(?:\/[\w-]+)*(?:(?:,\s*and\s+|,\s*|\s+and\s+)\/[a-z][\w-]*(?:\/[\w-]+)*)*)/gi
const RE_URL_ROUTE = /(?:^|(?<=\s))\/[a-z][\w-]*(?:\/[\w-]+)*\/?/gi
const RE_PKG_SCOPED = /@[\w-]+\/[\w.-]+/g
const RE_FILE_PATH = /\b(?:(?:src|deploy|docs|god|design|vendor|test|tests|scripts|lib|app|web|public|assets)\/[\w./-]*\/?|[\w.-]+\.(?:tsx|ts|jsx|js|mjs|cjs|css|scss|html|md|json|yaml|yml|sh|py|rs|go|sql|toml|txt|svg|png|jpg|jpeg|webp))\b\/?/gi
const RE_DIR_ONLY = /\b(?:src|deploy|docs|god)\/\s*/gi
const RE_LINE_CITE = /\(\s*(?:from\s+)?lines?\s+\d+(?:\s*[-–]\s*\d+)?\s*\)/gi
const RE_LINE_BARE = /\b(?:from\s+)?lines?\s+\d+(?:\s*[-–]\s*\d+)?\b/gi
const RE_FUNC_CALL = /\b[a-z_][a-z0-9_]*\([^)]{0,24}\)/gi
const RE_CONST_IDENT = /\b[A-Z][A-Z0-9]*_[A-Z0-9_]+\b/g
const RE_SLASH_CODE = /\b(?:api|pierre)\/[\w.-]+\b/gi
const RE_HEX_PAREN = /\s*\(\s*[0-9a-f]{7,40}\s*\)/gi
const RE_HEX_BARE = /\b[0-9a-f]{7,40}\b/gi

const JARGON_MAP: readonly [RegExp, string][] = [
  [/\bweb\s+push\b/gi, "phone alerts"],
  [/\bpush\s+notifications?\b/gi, "phone alerts"],
  [/\bhelper\s+checks\b/gi, "quick checks"],
  [/\bhelper\s+check\b/gi, "quick check"],
  [/\bgit\s+merge-tree\b/gi, "an automatic check"],
  [/\bmerge\s+conflicts\b/gi, "overlapping changes"],
  [/\bmerge\s+conflict\b/gi, "an overlapping change"],
  [/\bearly\s+merging\b/gi, "early updates"],
  [/\bmerged\s+cleanly\b/gi, "joined cleanly"],
  [/\bmerges\b/gi, "joins"],
  [/\bmerged\b/gi, "joined"],
  [/\bmerging\b/gi, "joining"],
  [/\bmerge\b/gi, "join"],
  [/\bquest\s+branches\b/gi, "quest copies"],
  [/\bquest\s+branch\b/gi, "quest copy"],
  [/\bmain\s+branch\b/gi, "live code"],
  [/\bbranches\b/gi, "copies"],
  [/\bbranch\b/gi, "copy"],
  [/\bworktrees\b/gi, "work folders"],
  [/\bworktree\b/gi, "work folder"],
  [/\bcommits\b/gi, "saved changes"],
  [/\bcommitted\b/gi, "saved"],
  [/\bcommit\b/gi, "saved change"],
  [/\bthreads\b/gi, "sessions"],
  [/\bthread\b/gi, "session"],
  [/\bconflicts\b/gi, "clashes"],
  [/\bconflict\b/gi, "clash"],
  [/\bconflicting\b/gi, "clashing"],
  [/\brebasing\b/gi, "updating"],
  [/\brebased\b/gi, "updated"],
  [/\brebase\b/gi, "update"],
  [/(?:,\s*|\s+)and\s+pushed\b/gi, ""],
  [/\bpushed\b/gi, "sent"],
  [/\bpushing\b/gi, "sending"],
  [/\bpushes\b/gi, "sends"],
  [/\bpush\b/gi, "send"],
  [/\borigin\b/gi, "live copy"],
  [/\b(?:on|into|to|with)\s+main\b/gi, "to what is live"],
  [/\bmain\b/gi, "live"],
  [/\bin\s+git\b/gi, "in saved storage"],
  [/\bgit\s+folder\b/gi, "saved folder"],
  [/\bgit\s+clone\b/gi, "project copy"],
  [/\bgit\b/gi, "saved"],
  [/\b(?:a\s+)?(?:really\s+|very\s+)?small\s+prompt\b/gi, "short instructions"],
  [/\bfixed\s+prompts?\b/gi, "starting instructions"],
  [/\bprompts?\b/gi, "instructions"],
  [/\bstt\s+proxy\b/gi, "speech service"],
  [/\bstt\b/gi, "speech to text"],
  [/\bproxy\b/gi, "service"],
  [/\bthe\s+judge\b/gi, "the Angel"],
  [/\bjudge\b/gi, "Angel"],
  [/\bjudging\b/gi, "Angel check"],
  [/\bjudged\b/gi, "checked by the Angel"],
  [/\bundefined\b/gi, "missing"],
  [/\bnan\b/gi, "unknown"],
]

export const oneLine = (s: string): string => {
  if (!s) return ""
  if (!s.includes("\n") && !s.includes("\r") && !s.includes("\t") && !s.includes("  ")) return s.trim()
  return s.replace(/\s+/g, " ").trim()
}

export function cleanPlain(raw?: string): string {
  const s0 = oneLine(raw ?? "")
  if (!s0) return ""
  if (!NEEDS_CLEAN.test(s0)) return s0

  let s = s0
  s = s.replace(RE_BACKTICK_CMD, "the command line")
  s = s.replace(RE_BACKTICK, "$1")
  s = s.replace(RE_BRANCH_REF, "")
  s = s.replace(RE_ORIGIN_MAIN, "what is live")
  s = s.replace(RE_URL_ROUTE_LIST, "on the server")
  s = s.replace(RE_URL_ROUTE, "")
  s = s.replace(RE_PKG_SCOPED, "the diff viewer")
  s = s.replace(RE_SLASH_CODE, "the viewer")
  s = s.replace(RE_LINE_CITE, "")
  s = s.replace(RE_LINE_BARE, "")
  s = s.replace(RE_FILE_PATH, "")
  s = s.replace(RE_DIR_ONLY, "")
  s = s.replace(RE_FUNC_CALL, "")
  s = s.replace(RE_CONST_IDENT, "the rule")
  s = s.replace(RE_HEX_PAREN, "")
  s = s.replace(RE_HEX_BARE, "")

  for (const [re, rep] of JARGON_MAP) s = s.replace(re, rep)

  s = s
    .replace(/\(\s*[,;:\s]*\)/g, "")
    .replace(/\(\s*,/g, "(")
    .replace(/,\s*\)/g, ")")
    .replace(/\b(?:in|on|of|from|via|at|for|to|into|with)\s+\/(?=\s|$)/gi, "")
    .replace(/\b(?:in|on|at|from)\s+(?=(?:is|are|was|were|has|have|gets?)\b)/gi, "")
    .replace(/\b(?:in|on|of|from|via|at|for|to|into|with)\s*([,.;:!?]|$)/gi, "$1")
    .replace(/\b(?:in|on|of|from|via|at)\s+(?:and|or)\s+/gi, "")
    .replace(/\b(?:and|or)\s*([,.;:!?]|$)/gi, "$1")
    .replace(/\s+([,.;:!?])/g, "$1")
    .replace(/,\s*([.!?])/g, "$1")
    .replace(/([,;:]){2,}/g, "$1")
    .replace(/^[,;:\s—-]+/, "")
    .replace(/\s+/g, " ")
    .trim()

  if (s && /^[a-z]/.test(s)) s = s[0]!.toUpperCase() + s.slice(1)
  return s
}

export function endPunct(s: string): string {
  let end = s.length
  while (end > 0) {
    const c = s.charCodeAt(end - 1)
    if (c === 32 || c === 44 || c === 59 || c === 58) end--
    else break
  }
  if (end === 0) return ""
  const t = end === s.length ? s : s.slice(0, end)
  const last = t.charCodeAt(t.length - 1)
  return (last === 46 || last === 33 || last === 63 || last === 12290 || last === 65281 || last === 65311) ? t : `${t}.`
}

export function hasMultipleClauses(s: string): boolean {
  if (s.includes("; ") || s.includes(": ") || s.includes(" — ")) return true
  if (/(?:,\s+(?:and|but|while|so|which|where|or)\b)/i.test(s)) return true
  const firstComma = s.indexOf(",")
  return firstComma >= 0 && s.indexOf(",", firstComma + 1) >= 0
}

/**
 * Turns arbitrary text into a complete sentence of at most `max` chars without cutting mid-sentence.
 * Returns empty string if no clean sentence fits when `strict` is true.
 */
export function fitCompleteSentence(raw: string, max = MAX_LINE, strict = false, checkedNoCode = false): string {
  const cleaned = checkedNoCode
    ? (NEEDS_CLEAN_REST.test(raw) ? cleanPlain(raw) : oneLine(raw))
    : cleanPlain(raw)
  if (!cleaned) return ""

  if (
    cleaned.length <= max
    && !cleaned.includes(". ")
    && !cleaned.includes("! ")
    && !cleaned.includes("? ")
    && !cleaned.includes("。")
  ) {
    return endPunct(cleaned)
  }

  const firstMatch = /^.+?(?:[.!?](?=\s|$)|[。！？])/.exec(cleaned)
  const sent = firstMatch ? firstMatch[0]!.trim() : cleaned
  if (sent.length <= max) return endPunct(sent)

  const noParen = oneLine(sent.replace(/\s*\([^)]*\)/g, "")).replace(/\s+([,.;:!?])/g, "$1")
  if (noParen.length >= 16 && noParen.length <= max) return endPunct(noParen)

  const base = noParen.length >= 16 ? noParen : sent
  const clauseBreaks = ["; ", ": ", ", even ", ", while ", ", with ", ", so ", ", which ", " — ", ", and ", " so ", " and "]
  let best = ""
  for (const sep of clauseBreaks) {
    let idx = base.indexOf(sep)
    while (idx !== -1) {
      const cand = base.slice(0, idx).trim()
      // Avoid cutting an Oxford/comma list ("A, B, and C") before "and", which leaves a comma splice ("A, B.").
      const isAndBreak = sep === ", and " || sep === " and "
      const listSplice = isAndBreak && cand.includes(",") && !/\band\b/i.test(cand)
      if (!listSplice && cand.length >= 16 && cand.length + 1 <= max && cand.length > best.length) {
        best = cand
      }
      idx = base.indexOf(sep, idx + sep.length)
    }
  }
  if (best) return endPunct(best)

  const commaIdx = base.lastIndexOf(", ", max - 1)
  if (commaIdx >= 24 && !base.slice(0, commaIdx).includes(",")) return endPunct(base.slice(0, commaIdx))

  if (strict) return ""

  const cut = base.slice(0, max - 1)
  const sp = cut.lastIndexOf(" ")
  return endPunct((sp > 16 ? cut.slice(0, sp) : cut).trim())
}

/** Short label (no trailing period required) for inline slots like "A builder works on: <label>". */
export function fitLabel(raw: string, max = MAX_LINE): string {
  const s = stripEndDots(cleanPlain(raw))
  if (!s) return ""
  if (s.length <= max) return s
  const noParen = oneLine(s.replace(/\s*\([^)]*\)/g, "")).replace(/\s+([,.;:!?])/g, "$1")
  if (noParen.length >= 12 && noParen.length <= max) return stripEndDots(noParen)
  for (const sep of ["; ", ": ", ", and ", ", with ", ", ", " so "]) {
    const idx = noParen.indexOf(sep)
    if (idx >= 12 && idx <= max) return noParen.slice(0, idx).trim()
  }
  const cut = noParen.slice(0, max)
  const sp = cut.lastIndexOf(" ")
  return (sp > 10 ? cut.slice(0, sp) : cut).trim()
}

export function shortModel(raw?: string, max = 32): string | undefined {
  const s = oneLine(raw ?? "")
  if (!s) return undefined
  const last = s.slice(s.lastIndexOf("/") + 1)
  const colon = last.lastIndexOf(":")
  const clean = colon > 0 ? `${last.slice(0, colon)} (${last.slice(colon + 1)})` : last
  return clean.length <= max ? clean : clean.slice(0, max - 1).trimEnd()
}

export function joinWords(items: string[]): string {
  if (items.length <= 1) return items[0] ?? ""
  if (items.length === 2) return `${items[0]} and ${items[1]}`
  return `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`
}

export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`
export const timesWord = (n: number) => n === 1 ? "once" : `${n} times`

export function fmtMin(ms: number): string {
  const m = ms / 60_000
  if (m < 0.5) return "<1m"
  if (m < 60) return `${Math.round(m)}m`
  const h = Math.floor(m / 60)
  const rem = Math.round(m % 60)
  return rem ? `${h}h${rem}m` : `${h}h`
}

export function fmtWaitAge(since: number | undefined, now: number): string {
  if (since === undefined) return ""
  const m = Math.floor((now - since) / 60_000)
  if (m < 1) return ""
  if (m < 60) return `${m}m`
  const h = Math.floor(m / 60)
  const rem = m % 60
  return rem ? `${h}h${rem}m` : `${h}h`
}

export function cleanGoalText(goal?: string): string {
  const s = oneLine(goal ?? "")
  if (!s) return ""
  return s.replace(/^The owner's words:\s*/i, "").replace(/^"([^"]+)"\.?$/, "$1")
}

export function questionLine(raw: string): string {
  const s = oneLine(raw)
  return s.length <= 160 ? s : `${s.slice(0, 159).trimEnd()}…`
}
