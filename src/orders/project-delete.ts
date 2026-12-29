/** Deleting an archived project into the trash, and putting it back. */
import * as v from "valibot"
import { parse, vId, vText } from "../asked.ts"
import type { Orders } from "../orders.ts"
import { deleteImpact, deleteProject, inTheTrash, restoreProject } from "../project-delete.ts"
import { projectMoved } from "../shared.ts"

const request = v.variant("what", [
  v.strictObject({ ticket: v.optional(vId), what: v.literal("list") }),
  v.strictObject({ ticket: v.optional(vId), what: v.literal("look"), id: vId }),
  v.strictObject({ ticket: v.optional(vId), what: v.literal("delete"), id: vId, name: vText(200), version: vId }),
  v.strictObject({ ticket: v.optional(vId), what: v.literal("restore"), id: vId }),
])

export const orders = {
  async "project.delete"(x, me) {
    const asked = parse(request, x)
    const reply = (output: unknown) => ({ projectTrash: { ticket: asked.ticket, output: JSON.stringify(output) } })
    if (asked.what === "look") return reply(deleteImpact(me, asked.id))
    if (asked.what === "delete") await deleteProject(me, asked, projectMoved)
    if (asked.what === "restore") await restoreProject(me, asked.id, projectMoved)
    return reply(inTheTrash(me))
  },
} satisfies Orders
