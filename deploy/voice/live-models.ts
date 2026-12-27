import type { ModelList } from "../../src/model-list.ts"
import { onRented } from "../../src/rent-models.ts"

/** The catalog suggests candidates. Only the real recording can establish a route. */
export function liveCandidates(
  preferred: string, explicit: boolean, sound: boolean, rented: boolean,
  catalog: ModelList, flags: ReadonlyMap<string, boolean>, maker: (key: string) => boolean | undefined,
): string[] {
  if (explicit) return [preferred]
  const complete = catalog.servers.some(s => s.id === "local" && s.ok && !s.more)
  const local = new Map(catalog.models.map(m => [m.key, m.servers.find(s => s.id === "local")]))
  const keys = [...local.keys(), ...flags.keys()]
  // Use the same relay names as the rented image's smoke test, even on a cold cache.
  const relay = rented && sound ? onRented(preferred + ":medium") : undefined
  const choices = [relay ?? preferred, ...(sound ? keys.filter(k => flags.get(k)) : []), ...keys.filter(k => maker(k) === sound)]
  if (rented && !sound) choices.push("codex/gpt-6.3-astra")
  const available = choices.filter(k => {
    // The mapped Gemini route is already a destination. Mapping it again
    // would discard it. Other catalog entries still need rental eligibility.
    if (rented && k !== relay && onRented(k) !== k) return false
    const entry = local.get(k)
    return entry ? entry.can && !entry.until : !complete
  })
  // Prefer another provider over another model sharing the exhausted account.
  const providers = new Set<string>()
  const distinct = available.filter(k => {
    const provider = k.split("/")[0]!
    if (providers.has(provider)) return false
    providers.add(provider)
    return true
  })
  return [...new Set([...distinct, ...available])].slice(0, 3)
}

export async function selectLiveModel(
  candidates: string[], required: "heard" | "not", probe: (key: string) => Promise<{ real: string; why?: string }>,
) {
  let limited = 0
  for (const model of candidates) {
    const result = await probe(model)
    if (result.real === required) return model
    if (result.real === "unknown" && result.why === "Model reached its limit during test") limited++
  }
  // Null means every probe met a limit. Undefined still fails a missing route.
  return limited && limited === candidates.length ? null : undefined
}

export const EXPECTED_LIVE_DELIVERIES = 8

export type LiveDeliveryCheck = { ok: boolean; detail: string }

const hasMs = (value: string) => /^\d+$/.test(value)

const SPLIT_CLAUSE = /[.!?;:\n()[\]—–]+|,|\b(?:but|however|though|although|whereas|mas|por[ée]m|contudo|entretanto|embora)\b/gi

const EN_PRE_NEG = /\b(?:not|no(?!\.)|never|neither|nor|none|nothing|nobody|nowhere|cannot|without|false|incorrect|wrong|untrue|denied|deny|denies)\b|\b[a-z]+n't\b|\bnon[- ]$/i
const PT_PRE_NEG = /\b(?:n[ãa]o|nem|nunca|jamais|nenhum[a]?|nada|ningu[ée]m|sem|falso|falsa|incorret[oa]|errad[oa])\b/i

const EN_POST_NEG = /^\s+(?:[a-z]+\s+)?(?:was|were|is|are|did|does|do|has|have|had|can|could|would|should|may|might|will|shall)(?:\s+(?:not|never)|n't)\b/i
const PT_POST_NEG = /^\s+(?:[a-z]+\s+)?(?:(?:foi|era|é|est[áa]|estava|seria)\s+)?(?:n[ãa]o|nunca|jamais)\b/i

const EN_COLOR = /\bemerald\b/gi
const EN_NUMBER = /\b(?:42|forty[ -]two)\b/gi
const PT_COLOR = /\bdourad[oa]\b/gi
const PT_NUMBER = /\b(?:19|dezenove|dezanove)\b/gi

function hasAffirmativeTerm(
  clauses: readonly string[],
  term: RegExp,
  preNeg: RegExp,
  postNeg: RegExp,
): boolean {
  let found = false
  for (const clause of clauses) {
    for (const match of clause.matchAll(term)) {
      const start = match.index!
      const end = start + match[0].length
      if (preNeg.test(clause.slice(0, start)) || postNeg.test(clause.slice(end))) return false
      found = true
    }
  }
  return found
}

function matchesExpectedAnswer(lang: "en" | "pt", answer: string): boolean {
  const clauses = answer.replace(/[’‘]/g, "'").split(SPLIT_CLAUSE)
  if (lang === "en") {
    return hasAffirmativeTerm(clauses, EN_COLOR, EN_PRE_NEG, EN_POST_NEG)
      && hasAffirmativeTerm(clauses, EN_NUMBER, EN_PRE_NEG, EN_POST_NEG)
  }
  return hasAffirmativeTerm(clauses, PT_COLOR, PT_PRE_NEG, PT_POST_NEG)
    && hasAffirmativeTerm(clauses, PT_NUMBER, PT_PRE_NEG, PT_POST_NEG)
}

/** Ensures the delivery produced exactly one matching route and the expected attachment count. */
export function assertLiveDeliveryRoute(
  brought: { went: readonly { way: string; why?: string }[]; attachments: readonly unknown[] },
  way: "sound" | "words",
): void {
  const expectedAttachments = way === "sound" ? 1 : 0
  if (brought.went.length !== 1) {
    throw new Error(`Expected 1 delivery route for ${way}, got ${brought.went.length}`)
  }
  const route = brought.went[0]!
  if (route.way !== way) {
    const why = route.why?.trim()
    throw new Error(why ? `Expected ${way} delivery route, got ${route.way}: ${why}` : `Expected ${way} delivery route, got ${route.way}`)
  }
  if (brought.attachments.length !== expectedAttachments) {
    throw new Error(`Expected ${expectedAttachments} ${expectedAttachments === 1 ? "attachment" : "attachments"} for ${way} delivery, got ${brought.attachments.length}`)
  }
}

/** Strict pass/fail check for one live voice comparison cell (finding 21). */
export function judgeLiveDelivery(input: {
  lang: "en" | "pt"
  way: "sound" | "words"
  model: string | null | undefined
  answer: string | null
  wordsMs: string
  answerMs: string
}): LiveDeliveryCheck {
  if (input.model === null) return { ok: false, detail: "Hearing probe: unknown (all probes reached model limit)" }
  if (!input.model) return { ok: false, detail: `No available model passed the ${input.way} route probe on this server` }
  if (input.answer === null) return { ok: false, detail: "Model reached its limit during turn" }
  const answer = input.answer.trim()
  if (!answer) return { ok: false, detail: "Missing answer" }
  if (/^FAILED:/.test(answer)) return { ok: false, detail: answer }
  if (answer === "TIMEOUT") return { ok: false, detail: "TIMEOUT" }
  if (!matchesExpectedAnswer(input.lang, answer)) return { ok: false, detail: answer }
  if (!hasMs(input.answerMs)) return { ok: false, detail: `Missing answer timing (${answer})` }
  if (input.way === "words" && !hasMs(input.wordsMs)) return { ok: false, detail: `Missing transcription timing (${answer})` }
  return { ok: true, detail: answer }
}

/** Rejects any missing, extra, failed, limited, or incomplete result out of the eight required deliveries. */
export function assertLiveComparison(results: readonly (boolean | undefined)[], expected = EXPECTED_LIVE_DELIVERIES): void {
  if (results.length > expected) {
    const notProven = results.filter(ok => ok !== true).length
    const extra = notProven > 0 ? ` (${notProven} not proven)` : ""
    throw new Error(`Expected ${expected} voice deliveries, got ${results.length}${extra}. See the results above.`)
  }
  const passed = results.filter(ok => ok === true).length
  const failed = Math.max(0, expected - passed)
  if (results.length !== expected || failed > 0) {
    throw new Error(`${failed} of ${expected} voice deliveries not proven. See the results above.`)
  }
}
