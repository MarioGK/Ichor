/**
 * Servers that cannot start an agent for a workspace. On 26 December 2026 one server said the same error to every quest, 17 of them ended by
 * it, and the server beside it was free. Now that is the fault of the server: it gets no new agent of this workspace until a small check
 * works there again, the owner reads why on the Servers page, and the quest goes to another server or waits. Pure but for the store.
 */
import { all, get, save } from "./store.ts"
import type { Server } from "./types.ts"

export type Ill = { why: string; since: number; /** When it is tried again. */ next: number; n: number }

const MIN = 60_000, LONG = 30 * MIN
export const illTiming = { firstMs: MIN, mostMs: 10 * MIN }
/** The same error in the same words: names, paths and numbers differ from quest to quest. */
export const words = (why: string) => why.toLowerCase().replace(/['"`][^'"`\n]*['"`]/g, "#").replace(/\S*[\/\\]\S*/g, "#").replace(/\b[0-9a-f-]{8,}\b/g, "#").replace(/\d+/g, "#").replace(/\s+/g, " ").trim().slice(0, 300)

const REPOSITORY = /cannot get the repository/, NOTHING = /started nothing/
/** Who was refused with which words, for each server and workspace. */
const refused = new Map<string, Map<string, { n: number; at: number }>>()
/** How often a server was ill lately: it is tried less and less often. */
const before = new Map<string, { n: number; at: number }>()

export const isIll = (s: Server, project: string) => !!get("server", s.id)?.ill?.[project]
/** Why a workspace has no server now, when that is the reason. */
export const illWait = (project: string) => { const s = all("server").find(s => s.on && s.ill?.[project]); return s && `${s.id} cannot start work for this workspace right now. It is tried again by itself.` }

/** Takes the server out for this workspace. */
export function mark(id: string, project: string, why: string, now = Date.now()) {
  const s = get("server", id), key = `${id} ${project}`
  if (!s) return
  const old = before.get(key), n = (old && now - old.at < LONG ? old.n : 0) + 1
  before.set(key, { n, at: now })
  save("server", { ...s, ill: { ...s.ill, [project]: { why: why.replace(/\s+/g, " ").trim().slice(0, 300), since: s.ill?.[project]?.since ?? now, next: now + Math.min(illTiming.mostMs, illTiming.firstMs * 2 ** (n - 1)), n } } })
}
/** The check worked. */
export function well(id: string, project: string) {
  const s = get("server", id)
  if (!s?.ill?.[project]) return
  const { [project]: _, ...ill } = s.ill
  for (const k of refused.keys()) if (k.startsWith(`${id} ${project} `)) refused.delete(k)
  save("server", { ...s, ill: Object.keys(ill).length ? ill : undefined })
}
/** What is to be tried again now. */
export const due = (now = Date.now()) => all("server").flatMap(s => s.on && s.ill ? Object.entries(s.ill).filter(([, i]) => i.next <= now).map(([project]) => ({ server: s, project })) : [])

/** True when an error at the start of an agent is the server's: then the quest only waits for another place, and no try is counted. */
export function blames(id: string, project: string, quest: string | undefined, why: string, now = Date.now()): boolean {
  // Getting the repository has nothing to do with the quest.
  if (REPOSITORY.test(why)) { mark(id, project, why, now); return true }
  if (!NOTHING.test(why)) return false
  // Its own name is in the sentence, and another server says the same with another name.
  const same = words(why.replaceAll(id, "#")), key = `${id} ${project} ${same}`, who = refused.get(key) ?? new Map<string, { n: number; at: number }>()
  for (const [q, r] of who) if (now - r.at > LONG) who.delete(q)
  const me = quest ?? "", mine = (who.get(me)?.n ?? 0) + 1
  refused.set(key, who.set(me, { n: mine, at: now }))
  // Two quests with the same words: it is the server.
  if (who.size > 1) { mark(id, project, why, now); return true }
  // One quest twice: it goes elsewhere. When another server says the same to it, the fault is its own.
  return mine > 1 && ![...refused].some(([k, w]) => k !== key && k.endsWith(` ${project} ${same}`) && w.has(me))
}
/** Whether this quest was refused there twice and tries another server first. */
export const shuns = (id: string, project: string, quest: string | undefined, now = Date.now()) =>
  [...refused].some(([k, w]) => k.startsWith(`${id} ${project} `) && (w.get(quest ?? "")?.n ?? 0) > 1 && now - w.get(quest ?? "")!.at < LONG)
