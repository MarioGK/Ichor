/**
 * What goes to a page is small: of a document only the fields that changed, and to a page that comes back only what
 * it missed. A mark says up to where a page has heard everything, and what it was allowed to see then.
 */
import { listen } from "./store.ts"
import type { Change, Kind } from "./types.ts"

/** The text for one change. `old` is what was told before: with it only the fields that differ are sent. */
export function told(kind: Kind, doc: { id: string }, old: string | undefined, now: string, created?: true): string {
  const arrival = kind === "quest" && created
  const full = () => `{"kind":"${kind}",${arrival ? '"created":true,' : ""}"doc":${now}}`
  // A page may not have an older message, so those always go whole.
  if (old === undefined || kind === "message") return full()
  const was = JSON.parse(old) as Record<string, unknown>, is = JSON.parse(now) as Record<string, unknown>
  const set: Record<string, unknown> = {}, drop: string[] = []
  for (const k in is) if (JSON.stringify(is[k]) !== JSON.stringify(was[k])) set[k] = is[k]
  for (const k in was) if (!(k in is)) drop.push(k)
  const text = JSON.stringify({ kind, id: doc.id, set, ...(arrival && { created: true }), ...(drop.length && { drop }) })
  return text.length < now.length ? text : full()
}

const last = new Map<string, string>()
export const unchangedOwnerQuest = (q: { id: string }) => last.get("quest " + q.id) === JSON.stringify(q)
/** The same for all pages of the owner, who sees every document whole. */
export function toldOwner(c: Change): string {
  if ("gone" in c) { last.delete(`${c.kind} ${c.gone}`); return JSON.stringify(c) }
  if (c.kind === "message") return JSON.stringify(c)
  const key = `${c.kind} ${c.doc.id}`, now = JSON.stringify(c.doc), text = told(c.kind, c.doc, last.get(key), now, c.created)
  last.set(key, now)
  return text
}

// --- What a page missed ---

const boot = Bun.randomUUIDv7().slice(-12)
let seq = 0
const changed = new Map<string, number>()
/** A source write also changes the quest preview at the same sequence number. */
export const changedQuest = (id: string) => changed.set("quest " + id, seq)

/** The newest of what went away. A page that is older than the oldest of these gets everything. */
const gone: { seq: number; kind: Kind; id: string }[] = []
let forgotten = 0
listen(c => {
  const id = "gone" in c ? c.gone : c.doc.id
  seq++
  if ("gone" in c) {
    changed.delete(`${c.kind} ${id}`)
    gone.push({ seq, kind: c.kind, id })
    if (gone.length > 2_000) forgotten = gone.shift()!.seq
  } else changed.set(`${c.kind} ${id}`, seq)
})

/** What somebody may see is a part of the mark: when it is different now, the page gets everything anew. */
export const mark = (sees: string) => `${boot}.${seq}.${Bun.hash(sees).toString(36)}`

type Docs = { [K in Kind]: { id: string }[] }
/** What a page with this mark missed, or undefined when it has to get everything. */
export function missed(old: string | null | undefined, sees: string, docs: Docs, owner: boolean): { docs: Partial<Docs>; gone: { kind: Kind; id: string }[] } | undefined {
  const [b, n, s] = (old ?? "").split("."), since = Number(n)
  if (b !== boot || !Number.isInteger(since) || since > seq || since < forgotten || s !== mark(sees).split(".")[2]) return
  const away = gone.filter(g => g.seq > since)
  // A guest is not told that something went away which they may never have seen.
  if (!owner && away.length) return
  const out: Partial<Docs> = {}
  for (const k of Object.keys(docs) as Kind[]) {
    // How busy a server is for others shows in no document of its own.
    const list = docs[k].filter(d => (changed.get(`${k} ${d.id}`) ?? 0) > since || (k === "server" && !owner))
    if (list.length) out[k] = list
  }
  // So many that some may be behind the page's first messages: then the page begins anew.
  if ((out.message?.length ?? 0) > 200) return
  return { docs: out, gone: away.map(({ kind, id }) => ({ kind, id })) }
}
