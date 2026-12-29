import { all, get, save } from "./store.ts"
import type { Server } from "./types.ts"

export type Ill = { why: string; since: number;  next: number; n: number }

const MIN = 60_000, LONG = 30 * MIN
export const illTiming = { firstMs: MIN, mostMs: 10 * MIN }
export const words = (why: string) => why.toLowerCase().replace(/['"`][^'"`\n]*['"`]/g, "#").replace(/\S*[\/\\]\S*/g, "#").replace(/\b[0-9a-f-]{8,}\b/g, "#").replace(/\d+/g, "#").replace(/\s+/g, " ").trim().slice(0, 300)

const REPOSITORY = /cannot get the repository/, NOTHING = /started nothing/
const refused = new Map<string, Map<string, { n: number; at: number }>>()
const before = new Map<string, { n: number; at: number }>()

export const isIll = (s: Server, project: string) => !!get("server", s.id)?.ill?.[project]
export const illWait = (project: string) => { const s = all("server").find(s => s.on && s.ill?.[project]); return s && `${s.id} cannot start work for this workspace right now. It is tried again by itself.` }

export function mark(id: string, project: string, why: string, now = Date.now()) {
  const s = get("server", id), key = `${id} ${project}`
  if (!s) return
  const old = before.get(key), n = (old && now - old.at < LONG ? old.n : 0) + 1
  before.set(key, { n, at: now })
  save("server", { ...s, ill: { ...s.ill, [project]: { why: why.replace(/\s+/g, " ").trim().slice(0, 300), since: s.ill?.[project]?.since ?? now, next: now + Math.min(illTiming.mostMs, illTiming.firstMs * 2 ** (n - 1)), n } } })
}
export function well(id: string, project: string) {
  const s = get("server", id)
  if (!s?.ill?.[project]) return
  const { [project]: _, ...ill } = s.ill
  for (const k of refused.keys()) if (k.startsWith(`${id} ${project} `)) refused.delete(k)
  save("server", { ...s, ill: Object.keys(ill).length ? ill : undefined })
}
export const due = (now = Date.now()) => all("server").flatMap(s => s.on && s.ill ? Object.entries(s.ill).filter(([, i]) => i.next <= now).map(([project]) => ({ server: s, project })) : [])

export function blames(id: string, project: string, quest: string | undefined, why: string, now = Date.now()): boolean {
  if (REPOSITORY.test(why)) { mark(id, project, why, now); return true }
  if (!NOTHING.test(why)) return false
  const same = words(why.replaceAll(id, "#")), key = `${id} ${project} ${same}`, who = refused.get(key) ?? new Map<string, { n: number; at: number }>()
  for (const [q, r] of who) if (now - r.at > LONG) who.delete(q)
  const me = quest ?? "", mine = (who.get(me)?.n ?? 0) + 1
  refused.set(key, who.set(me, { n: mine, at: now }))
  if (who.size > 1) { mark(id, project, why, now); return true }
  return mine > 1 && ![...refused].some(([k, w]) => k !== key && k.endsWith(` ${project} ${same}`) && w.has(me))
}
export const shuns = (id: string, project: string, quest: string | undefined, now = Date.now()) =>
  [...refused].some(([k, w]) => k.startsWith(`${id} ${project} `) && (w.get(quest ?? "")?.n ?? 0) > 1 && now - w.get(quest ?? "")!.at < LONG)
