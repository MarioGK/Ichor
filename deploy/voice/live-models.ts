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
