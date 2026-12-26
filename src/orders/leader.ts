/** Orders of the page: leader. */
import type { Orders } from "../orders.ts"
import { saveLeaderEdit } from "../leaders.ts"
import { AVATARS } from "../level.ts"
import { save } from "../store.ts"
import { no, id, line, flag, opt, hero } from "../asked.ts"

export const orders = {
  leader(x) {
    const l = hero(x.id)
    const archived = opt(x.archived, flag)
    const field = opt(x.field, v => line(v, 80))
    const named = field !== undefined && field !== l.field ? "owner" as const : l.named
    const avatar = opt(x.avatar, v => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= AVATARS ? v as number : no("There is no such face."))
    saveLeaderEdit(l, { ...l, name: opt(x.name, v => line(v, 40)) ?? l.name, field: field ?? l.field, named, avatar: avatar ?? l.avatar, archived: archived === undefined ? l.archived : archived ? (l.archived ?? Date.now()) : undefined })
  },
  "leader.forget"(x) {
    const l = hero(x.id)
    const memory = opt(x.memory, id), skill = opt(x.skill, id)
    save("leader", { ...l, memory: l.memory.filter(m => m.id !== memory), skills: l.skills.filter(s => s.id !== skill) })
  },
} satisfies Orders
