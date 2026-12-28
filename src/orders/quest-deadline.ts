import { minValue, nullable, number, pipe, safeInteger, strictObject, string } from "valibot"
import { no, parse, quest, vId, workspace } from "../asked.ts"
import { live } from "../auth.ts"
import { decisionActor } from "../engine/decision-actor.ts"
import type { Orders } from "../orders.ts"
import { validateDeadline } from "../quest-deadline.ts"
import { saveDeadline } from "../store.ts"

const change = strictObject({
  id: vId,
  expectedRev: pipe(number(), safeInteger(), minValue(0)),
  deadline: nullable(strictObject({ at: number(), zone: string() })),
})

export const orders = {
  "quest.deadline"(x, me) {
    const session = live(me.session)
    if (!me.owner || me.trying || !session?.owner || session.trying || session.id !== me.id) no("Sign in again.")
    const { id, expectedRev, deadline } = parse(change, x)
    const q = quest(id)
    const p = workspace(q.project)
    if (q.id !== id || p.id !== q.project || decisionActor(q.project, me.id)?.role !== "global") no("Sign in again.")
    if (p.archived) no("This workspace is archived. Bring it back first.")
    const value = deadline === null ? null : validateDeadline(deadline, Date.now())
    if (typeof value === "string") return no(value)
    saveDeadline(id, expectedRev, value)
  },
} satisfies Orders
