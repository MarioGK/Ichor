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
  const first = rented && sound ? onRented(preferred + ":medium") ?? preferred : preferred
  const choices = [first, ...(sound ? keys.filter(k => flags.get(k)) : []), ...keys.filter(k => maker(k) === sound)]
  if (rented && !sound) choices.push("codex/gpt-6.3-astra")
  const available = choices.filter(k => {
    if (rented && onRented(k) !== k) return false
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
  const matches = input.lang === "en"
    ? /\bemerald\b/i.test(answer) && /\b(?:42|forty[ -]two)\b/i.test(answer)
    : /\bdourad[oa]\b/i.test(answer) && /\b(?:19|dezenove|dezanove)\b/i.test(answer)
  if (!matches) return { ok: false, detail: answer }
  if (!hasMs(input.answerMs)) return { ok: false, detail: `Missing answer timing (${answer})` }
  if (input.way === "words" && !hasMs(input.wordsMs)) return { ok: false, detail: `Missing transcription timing (${answer})` }
  return { ok: true, detail: answer }
}

/** Rejects any missing, failed, limited, or incomplete result out of the eight required deliveries. */
export function assertLiveComparison(results: readonly (boolean | undefined)[], expected = EXPECTED_LIVE_DELIVERIES): void {
  const passed = results.filter(ok => ok === true).length
  const failed = Math.max(0, expected - passed)
  if (results.length !== expected || failed > 0) {
    throw new Error(`${failed} of ${expected} voice deliveries not proven. See the results above.`)
  }
}
