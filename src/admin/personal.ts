import { sha } from "../auth.ts"
import { authorized } from "../capabilities/access.ts"
import { entries } from "../capabilities/personal.ts"
import type { Change, Context } from "../capabilities/types.ts"
import { orders } from "../orders/inbox-priority.ts"
import { confirmWrite, get } from "../store.ts"
import type { Writer } from "./contracts.ts"
import { vocabularyWriter } from "./voice-vocabulary.ts"

// Browser and device preferences have their own acknowledgement protocol.
const id = "order.inbox.priority"
const priority = entries.find(e => e.id === id)!

function account(c: Context, x: Change) {
  const project = c.project && get("project", c.project.id)
  if (x.id !== id || !project || project.archived || !c.me.owner || c.audience !== "private" ||
      !authorized(c, priority, x.target, "change") || !priority.adapter.validate(c, x).ok)
    throw Error("Private priority unavailable.")
  return project.id
}

export const personalWriters: readonly Writer[] = [vocabularyWriter, {
  ids: [id],
  async read(c, x) {
    account(c, x)
    await confirmWrite("user", c.me.id)
    const project = account(c, x)
    const user = get("user", c.me.id)
    if (!user) throw Error("Private priority unavailable.")
    const value = user.inboxPriority?.[project] ?? 0
    return { value, revision: sha(JSON.stringify([id, user.id, project, value])), evidence: ["Your saved workspace priority."] }
  },
  async apply(c, x, guard) {
    const live = guard.recheck()
    const project = account(live, x)
    if (live.me.id !== c.me.id || live.me.session !== c.me.session || project !== c.project?.id)
      throw Error("Private priority unavailable.")
    orders["inbox.priority"]({ project, priority: x.value }, live.me)
    await confirmWrite("user", live.me.id)
  },
  verify(_before, after, x) { return after.value === x.value },
  inverse(before) { return { id, value: before.value } },
}]
