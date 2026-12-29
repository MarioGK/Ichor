import { picklist, strictObject } from "valibot"
import { parse, vId, workspace } from "../asked.ts"
import type { User } from "../types.ts"
import type { Orders } from "../orders.ts"
import { get, save } from "../store.ts"

const preference = strictObject({ project: vId, priority: picklist([0, 1, 2] as const) })

export const orders = {
  "inbox.priority"(x, me) {
    const { project, priority } = parse(preference, x)
    workspace(project)
    const user: User = get("user", me.id) ?? { id: me.id, name: "", email: "", role: "owner", at: Date.now() }
    const inboxPriority = { ...user.inboxPriority }
    if (priority === 0) delete inboxPriority[project]
    else inboxPriority[project] = priority
    save("user", { ...user, inboxPriority })
  },
} satisfies Orders
