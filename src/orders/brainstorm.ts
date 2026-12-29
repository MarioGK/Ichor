import { literal } from "valibot"
import type { Orders } from "../orders.ts"
import { id, list, msgId, opt, parse, text, vInt, vOne } from "../asked.ts"
import type { PlanRequest } from "../plan-draft.ts"
import { planning } from "../planning.ts"
import { questTemplate } from "../quest-template.ts"

function request(x: Record<string, unknown>): PlanRequest {
  const action = parse(vOne(["resume", "list", "get", "send", "reviewed", "start", "retry"]), x.action)
  if (action === "list") return { action }
  if (action === "resume") return x.include === undefined ? { action } : { action, include: parse(literal("unfinished"), x.include) }
  const key = msgId(x.id)
  if (action === "get") return { action, id: key, project: opt(x.project, id) }
  const version = parse(vInt(0, Number.MAX_SAFE_INTEGER), x.version)
  if (action === "start") return { action, id: key, version, scopeKey: id(x.scopeKey) }
  if (action !== "send") return { action, id: key, version }
  return {
    action, id: key, version, projects: list(x.projects, 12, id),
    text: text(x.text, 20_000), media: opt(x.media, values => list(values, 10, id)),
  }
}

export const orders = {
  async brainstorm(x, me) {
    const ticket = id(x.ticket)
    const output = JSON.stringify(x.action === "template"
      ? questTemplate(me, id(x.project), id(x.quest))
      : await planning(request(x), me))
    return { brainstorm: { ticket, output } }
  },
} satisfies Orders
