import * as v from "valibot"
import { no, vId, vText, workspace, quest } from "../asked.ts"
import type { Orders } from "../orders.ts"
import { skillDraft } from "../skill-drafts.ts"
import { questMethod, type SkillSource } from "../skill-method.ts"
import { all } from "../store.ts"

const request = v.strictObject({
  ticket: vId,
  action: v.picklist(["open", "save", "cancel", "accept"]),
  source: v.strictObject({ kind: v.literal("quest"), id: vId }),
  revision: v.optional(vId),
  name: v.optional(vText(64)),
  text: v.optional(vText(102400)),
})

function resolve(source: SkillSource) {
  const q = quest(source.id)
  if (workspace(q.project).archived || q.state !== "delivered") {
    return no("Choose a delivered quest in an active workspace.")
  }
  return () => questMethod(q, all("task").filter(t => t.quest === q.id && t.state === "done").sort((a, b) => a.n - b.n))
}

export const orders = {
  async "skills.draft"(x, me) {
    if (!me.owner || me.trying) return no("Only the owner can do that.")
    const parsed = v.safeParse(request, x)
    if (!parsed.success) return no("Check the skill draft request and its size.")
    const { ticket, ...input } = parsed.output
    const draft = await skillDraft(input, () => resolve(input.source))
    return { skillDraft: { ticket, output: JSON.stringify(draft) } }
  },
} satisfies Orders
