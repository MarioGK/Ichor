/** Orders of the page: on-demand loading of older finished quests (and their tasks, tavern notes, and attached media). */
import type { Orders } from "../orders.ts"
import { id, no, num, opt } from "../asked.ts"
import { OLDER_QUESTS_MAX, OLDER_QUESTS_PAGE } from "../quest-window.ts"
import * as shared from "../shared.ts"

const flag = (v: unknown) => (typeof v === "boolean" ? v : no("Yes or no."))

export const orders = {
  "quests.older": async (x, me, ws) => {
    const project = opt(x.project, id)
    const questId = opt(x.id, id)
    const before = opt(x.before, v => num(v, 0, Number.MAX_SAFE_INTEGER))
    const beforeId = opt(x.beforeId, id)
    const limit = opt(x.limit, v => Math.floor(num(v, 1, OLDER_QUESTS_MAX))) ?? OLDER_QUESTS_PAGE
    const all = opt(x.all, flag) ?? false
    const result = await shared.olderQuests(me, { project, id: questId, before, beforeId, limit, all }, ws)
    return { olderQuests: result }
  },
} satisfies Orders
