import { projectRole } from "./access.ts"
import { seen, seesServer } from "./member.ts"
import { moves, MOVES, ORDERS, type OrderName, type Right } from "./rights.ts"
import type { ActionWhat } from "./status.ts"
import { get } from "./store.ts"

const no = (why: string): never => { throw new Error(why) }
const ONLY = "Only the owner can do that."
const GONE = { project: "There is no such workspace.", quest: "There is no such quest.", leader: "There is no such Leader.", server: "There is no such server." } as const

export function allow(me: { id: string }, order: OrderName, x: Record<string, unknown>) {
  const right: Right = ORDERS[order]
  if (right.who === "all") return
  if (right.who === "owner") return no(ONLY)
  const { of, fields } = right, { gods } = seen(me)
  if (!gods.size) return no(ONLY)
  if (Object.keys(x).some(k => !fields.includes(k))) return no(ONLY)
  const id = (v: unknown) => typeof v === "string" ? v : ""
  const mine = (project: string | undefined) => !!project && gods.has(project)
  const owns = (project: string) => projectRole({ id: me.id, owner: false }, project) === "owner"
  if (right.who === "projectOwner") {
    const project = of === "quest" ? get("quest", id(x.quest))?.project : id(x.project)
    if (!project || !mine(project)) return no(GONE[of])
    if (!owns(project)) return no(ONLY)
    return
  }
  switch (of) {
    case "project": return mine(id(x.project ?? x.id)) ? undefined : no(x.project === undefined && x.id === undefined ? ONLY : GONE.project)
    case "leader": return mine(get("leader", id(x.id))?.project) ? undefined : no(GONE.leader)
    case "server": {
      const s = get("server", id(x.id))
      return s && seesServer(s, gods) && typeof x.on === "boolean" ? undefined : no(GONE.server)
    }
    case "quest": {
      const q = get("quest", id(x.id))
      if (!q || !mine(q.project)) return no(GONE.quest)
      if (order === "quest.watch") return
      if (Object.hasOwn(x, "clientId") && x.what !== "say") return no(ONLY)
      if (typeof x.what !== "string" || !Object.hasOwn(MOVES, x.what)) return no(ONLY)
      if (!moves(q, me.id, owns(q.project)).includes(x.what as ActionWhat)) return no(MOVES[x.what as ActionWhat] === "own" ? "Only the owner, or whoever wished for it, can do that." : ONLY)
    }
  }
}
