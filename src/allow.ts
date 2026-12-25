/** Says no to an order that somebody may not give. What each order needs stands in `rights.ts`. */
import { isMember, seen, seesServer } from "./member.ts"
import { moves, MOVES, ORDERS, type OrderName, type Right } from "./rights.ts"
import type { ActionWhat } from "./status.ts"
import { get } from "./store.ts"

const no = (why: string): never => { throw new Error(why) }
const ONLY = "Only the owner can do that."
/** The same words for "not yours" and "not there", so that nobody can look for what others have. */
const GONE = { project: "There is no such workspace.", quest: "There is no such quest.", leader: "There is no such Leader.", habit: "There is no such routine.", server: "There is no such server." } as const

/** Throws when somebody who is not the owner may not do this. */
export function allow(me: { id: string }, order: OrderName, x: Record<string, unknown>) {
  const right: Right = ORDERS[order]
  if (right.who === "all") return
  if (right.who === "owner" || !isMember(me)) return no(ONLY)
  const { of, fields } = right, { gods } = seen(me)
  // Another field is something that only the owner may change. It is refused, never quietly left out.
  if (Object.keys(x).some(k => !fields.includes(k))) return no(ONLY)
  const id = (v: unknown) => typeof v === "string" ? v : ""
  const mine = (project: string | undefined) => !!project && gods.has(project)
  switch (of) {
    // Without a name it would be a new one.
    case "project": return mine(id(x.project ?? x.id)) ? undefined : no(x.project === undefined && x.id === undefined ? ONLY : GONE.project)
    case "leader": return mine(get("leader", id(x.id))?.project) ? undefined : no(GONE.leader)
    case "habit": {
      if (x.id !== undefined && !mine(get("habit", id(x.id))?.project)) return no(GONE.habit)
      return x.project === undefined ? (x.id === undefined ? no(GONE.project) : undefined) : mine(id(x.project)) ? undefined : no(GONE.project)
    }
    case "server": {
      const s = get("server", id(x.id))
      return s && seesServer(s, gods) && typeof x.on === "boolean" ? undefined : no(GONE.server)
    }
    case "quest": {
      const q = get("quest", id(x.id))
      if (!q || !mine(q.project)) return no(GONE.quest)
      if (typeof x.what !== "string" || !Object.hasOwn(MOVES, x.what)) return
      if (!moves(q, me.id).includes(x.what as ActionWhat)) return no(MOVES[x.what as ActionWhat] === "owner" ? ONLY : "Only the owner, or whoever wished for it, can do that.")
    }
  }
}
