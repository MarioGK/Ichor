import { privateTable } from "./private-store.ts"
import { all, get, save, secret } from "./store.ts"
import type { WorkspaceRent } from "./types.ts"

type Row = { id: string; project: string; key: string; added: number; retired: number | null }
const keys = privateTable<Row>("rent_keys")

export const shared = () => secret("AGENT37_KEY")
export function keyNow(project: string | undefined): { id?: string; own: boolean; key?: string } {
  const own = project ? keys.all().find(k => k.project === project && k.retired === null) : undefined
  return own ? { id: own.id, own: true, key: own.key } : { own: false, key: shared() }
}
export const keyOf = (id: string | undefined) => id === undefined ? shared() : keys.get(id)?.key
export const keyIds = (): (string | undefined)[] => [...(shared() ? [undefined] : []), ...keys.all().map(k => k.id)]
export function hideKeys(text: string) {
  for (const k of [shared(), ...keys.all().map(k => k.key)]) if (k) text = text.replaceAll(k, "[hidden]")
  return text
}

const FORM = /^[\x21-\x7e]{8,500}$/
export const formed = (key: string) => FORM.test(key)

const machinesOf = (id: string) => all("server").filter(s => s.rented?.key === id).length
export const older = (project: string) => all("server").filter(s => s.rented?.project === project && s.rented.key !== keyNow(project).id).length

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
export function dropKey(project: string) {
  retireAll(project)
  sweep()
  tellKey(project)
}

export function keep(project: string, change: Partial<WorkspaceRent>) {
  const cur = get("settings", "main")
  if (!cur) return
  const next = { ...cur.rents?.[project], ...change }
  for (const k of Object.keys(next) as (keyof WorkspaceRent)[]) if (next[k] === undefined) delete next[k]
  if (JSON.stringify(next) === JSON.stringify(cur.rents?.[project] ?? {})) return
  save("settings", { ...cur, rents: { ...cur.rents, [project]: next } })
}
export function tellKey(project: string, why?: string) {
  const own = keyNow(project).own, old = older(project)
  keep(project, { key: own || old || why ? { own, ...(old && { old }), ...(why && { why }) } : undefined })
}
