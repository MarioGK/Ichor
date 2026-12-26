/**
 * The keys of Agent 37. A workspace can have its own; one without it uses the shared one (AGENT37_KEY). A machine keeps
 * the key it was made with for its whole life, also after the workspace has another one, so that it can always be
 * measured, put to sleep and ended. The values live only in private-store (`rent_keys`): never in a document, a log or an answer.
 */
import { privateTable } from "./private-store.ts"
import { all, get, save, secret } from "./store.ts"
import type { WorkspaceRent } from "./types.ts"

type Row = { id: string; project: string; key: string; added: number; retired: number | null }
/** Read through the table handle on each lookup so reloads from openPrivateStore() are visible immediately. */
const keys = privateTable<Row>("rent_keys")

export const shared = () => secret("AGENT37_KEY")
/** The key that new machines of a workspace are made with. Without `id` it is the shared one. */
export function keyNow(project: string | undefined): { id?: string; own: boolean; key?: string } {
  const own = project ? keys.all().find(k => k.project === project && k.retired === null) : undefined
  return own ? { id: own.id, own: true, key: own.key } : { own: false, key: shared() }
}
/** The key with this id. An id that is not known gives nothing, and never the shared key instead. */
export const keyOf = (id: string | undefined) => id === undefined ? shared() : keys.get(id)?.key
/** All keys that somebody still has to look after. */
export const keyIds = (): (string | undefined)[] => [...(shared() ? [undefined] : []), ...keys.all().map(k => k.id)]
/** Takes every key out of words that go somewhere. */
export function hideKeys(text: string) {
  for (const k of [shared(), ...keys.all().map(k => k.key)]) if (k) text = text.replaceAll(k, "[hidden]")
  return text
}

const FORM = /^[\x21-\x7e]{8,500}$/
export const formed = (key: string) => FORM.test(key)

const machinesOf = (id: string) => all("server").filter(s => s.rented?.key === id).length
/** Machines of a workspace that run with a key it does not use any more. */
export const older = (project: string) => all("server").filter(s => s.rented?.project === project && s.rented.key !== keyNow(project).id).length

/** A retired key is erased as soon as no machine needs it. A machine is in its document before it is ordered. */
export function sweep() {
  keys.delWhere(k => k.retired !== null && !machinesOf(k.id))
}

const retireAll = (project: string) => {
  const now = Date.now()
  for (const k of keys.all()) {
    if (k.project === project && k.retired === null) keys.set(k.id, { ...k, retired: now })
  }
}
export function setKey(project: string, key: string) {
  if (keyNow(project).own && keyNow(project).key === key) return
  retireAll(project)
  const id = crypto.randomUUID()
  keys.set(id, { id, project, key, added: Date.now(), retired: null })
  sweep()
  tellKey(project)
}
/** Back to the shared key. */
export function dropKey(project: string) {
  retireAll(project)
  sweep()
  tellKey(project)
}

/** Changes what the settings say of a workspace. Reads them again each time, because others save them too. */
export function keep(project: string, change: Partial<WorkspaceRent>) {
  const cur = get("settings", "main")
  if (!cur) return
  const next = { ...cur.rents?.[project], ...change }
  for (const k of Object.keys(next) as (keyof WorkspaceRent)[]) if (next[k] === undefined) delete next[k]
  if (JSON.stringify(next) === JSON.stringify(cur.rents?.[project] ?? {})) return
  save("settings", { ...cur, rents: { ...cur.rents, [project]: next } })
}
/** What the page may know: whether there is an own key, and how many machines still need an older one. */
export function tellKey(project: string, why?: string) {
  const own = keyNow(project).own, old = older(project)
  keep(project, { key: own || old || why ? { own, ...(old && { old }), ...(why && { why }) } : undefined })
}
