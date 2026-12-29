/** What the owner may change about rented machines: the rules for all, those of one workspace, and its key. */
import { Refused, tryKey } from "./agent37.ts"
import { dropKey, formed, keyNow, older, setKey, keep } from "./rent-keys.ts"
import { defaults, rentOf } from "./rent-money.ts"
import { globalRental, workspaceRental } from "./fleet-change.ts"
import { get, save } from "./store.ts"

const no = (why: string): never => { throw new Error(why) }

/** The rules for all workspaces. */
export function setRent(x: Record<string, unknown>) {
  const rent = globalRental(get("settings", "main")?.rent, x)
  save("settings", { ...get("settings", "main"), id: "main", rent })
}

const named = (v: unknown) => (typeof v === "string" ? get("project", v) : undefined) ?? no("There is no such workspace.")

/** The rules of one workspace. */
export function setRentOf(x: Record<string, unknown>) {
  const p = named(x.project)
  const own = workspaceRental(rentOf(), get("settings", "main")?.rents?.[p.id]?.own, x)
  if (!get("settings", "main")) save("settings", { id: "main", rent: defaults })
  keep(p.id, { own: Object.keys(own).length ? own : undefined })
}

type Answer = { rentKey: { project: string; ok: boolean; why?: string; old?: number } }
/** Tries the key once, and takes it only when Agent 37 knows it. Neither the answer nor an error ever holds it. */
export async function setRentKey(x: Record<string, unknown>): Promise<Answer> {
  const p = named(x.project), key = typeof x.key === "string" ? x.key.trim() : ""
  const refuse = (why: string): Answer => ({ rentKey: { project: p.id, ok: false, why } })
  if (!formed(key)) return refuse("That does not look like a key of Agent 37. Nothing was saved.")
  if (keyNow(p.id).own && keyNow(p.id).key === key) return { rentKey: { project: p.id, ok: true } }
  try {
    const billing = await tryKey(key) as unknown
    const valid = !!billing && typeof billing === "object" && !Array.isArray(billing) && (() => {
      const b = billing as Record<string, unknown>
      return typeof b.balance_usd === "number" && Number.isFinite(b.balance_usd) && typeof b.past_due === "boolean"
        && (b.memory_limit_gb === undefined || b.memory_limit_gb === null
          || (typeof b.memory_limit_gb === "number" && Number.isFinite(b.memory_limit_gb) && b.memory_limit_gb >= 0))
    })()
    if (!valid) return refuse("Agent 37 does not answer right now. Nothing was saved.")
  } catch (e) {
    return refuse(e instanceof Refused && (e.status === 401 || e.status === 403) ? "Agent 37 does not know this key. Nothing was saved." : "Agent 37 does not answer right now. Nothing was saved.")
  }
  if (!get("project", p.id)) return refuse("There is no such workspace.")
  setKey(p.id, key)
  return done(p.id)
}
/** Back to the shared key. Machines that still need the own one are ended first, then it is erased. */
export function dropRentKey(x: Record<string, unknown>): Answer {
  const p = named(x.project)
  dropKey(p.id)
  return done(p.id)
}
function done(project: string): Answer {
  const old = older(project)
  return { rentKey: { project, ok: true, ...(old && { old }) } }
}
