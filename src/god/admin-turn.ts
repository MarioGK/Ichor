import { isDeepStrictEqual } from "node:util"
import type { Run } from "../types.ts"
import { get } from "../store.ts"
import { sha } from "../auth.ts"
import type { AdminItem, AdminResult } from "../admin-protocol.ts"
import { adminOrigin, bindAdminTurn, endAdminTurn, resolveAdmin, type AdminBinding } from "../admin/binding.ts"
import { originalAdminText } from "../admin/intake.ts"
import { listAdmin } from "../admin/journal.ts"
import { copyAdminData, requireAdmin } from "../admin/input.ts"
import { describeControl } from "../admin/mcp-catalog.ts"
import { openIchorMcp } from "../admin/mcp.ts"
import { deliverAdmin } from "../admin/transport.ts"
import { policyCall, policyCandidate, policyHelp } from "./admin-policy-intent.ts"
import { adminProgress } from "./admin-progress.ts"
import { adminPlan, fallback, type Topic } from "./admin-intent.ts"
import { explain, search, type inspect } from "../capabilities/read.ts"
import type { Change, Context } from "../capabilities/types.ts"
import type { IchorCall } from "../admin/mcp-contract.ts"
import { allowedChange, resolveScoped } from "./admin-scoped.ts"
import type { compare } from "../capabilities/preview.ts"

// Keep neither observations nor proposed values in conversation history.
const topics = new Map<string, Topic & { expires: number }>()
const unavailable = "I couldn't verify that request. Check private settings or send one fresh request."
const clarify = "Which setting and value do you mean? Send one request in the intended workspace."
const message = (reason: string, items: AdminItem[] = []): AdminResult => ({
  requestId: crypto.randomUUID(), status: items.length ? "preview" : "blocked", items, reason, undo: false,
})

function readItem(info: NonNullable<ReturnType<typeof explain>> & Partial<NonNullable<ReturnType<typeof inspect>>>): AdminItem {
  const { id, title, scope, link, consequences, description } = info
  const label = (v: unknown) => info.choices.find(x => x.value === v)?.label ??
    (typeof v === "object" ? undefined : v)
  const limit = info.risk === "protected" ? "Review this protected step in Ichor." :
    info.risk === "read" ? "This control is read-only." : undefined
  const reason = [limit, id === "order.people.role" ? "Only the global owner can change a role. Open Settings → People, select the person and review their role." : description,
    ...(info.risk === "protected" ? consequences : []), info.unknown, ...(info.evidence ?? []).slice(0, 8)
    .filter(line => !line.startsWith("Listed routes"))].filter(Boolean).join(" ").slice(0, 1200)
  return { id, title, scope, link, consequences, reason, status: "preview", undo: false,
    before: label(info.current), after: label(info.effective), evidence: info.evidence?.slice(0, 8).map(line => line.slice(0, 300)) ?? [] }
}

function readResult(text: string, items: AdminItem[], lines: string[]) {
  const data = JSON.parse(text)
  if (Array.isArray(data)) {
    for (const entry of data.slice(0, 4)) items.push(readItem(entry))
  } else if (data.differences) {
    const diff = (data as ReturnType<typeof compare>).differences.find(d => d.id === fallback)
    lines.push(diff && diff.values.every(v => v.status !== "blocked")
      ? "Ask me waits for your choice or recovery. Go on with another can borrow an available model. Angel reviews never borrow."
      : "I couldn't verify both alternatives.")
  } else items.push(readItem(data))
}

// A protected control has no writer hint. Resolve the destination from
// the signed words and visible registry, never from a rejected tool call.
function protectedAnswer(c: Context, text: string) {
  const subject = text.trim().replace(/^please +/i, "").replace(/[.!?]$/, "")
    .replace(/^(?:show|explain|inspect|set|change|enable|disable|turn on|turn off) (?:the |my )?/i, "")
  const id = /^(?:promote|demote) .+|^.+ role$/i.test(subject) ? "order.people.role"
    : /^(?:reminder|trigger) (?:for|on) (?:the |my )?(?:existing |open )?to-?do\b/i.test(subject) ? "order.todo"
    : /^(?:browser |push )?notifications$/i.test(subject) ? "setting.ichor.notifications.on"
    : /^(?:workspace )?(?:rental|rent|agent ?37) (?:key|credential)$/i.test(subject) ? "setting.god.rent.key"
    : undefined
  const matches = id ? [explain(c, id)] : search(c, subject).filter(e =>
    e.id === subject || e.title.toLowerCase() === subject.toLowerCase())
  const info = matches.length === 1 && matches[0]
  if (!info || (info.risk !== "protected" && info.risk !== "read")) return
  const item = readItem(info)
  const step = info.risk === "protected" && describeControl(c, info.id)?.restriction
  if (step) item.reason = [item.reason, step].join(" ").slice(0, 1600)
  return message(item.reason, [item])
}

// Hidden fields may be omitted from a proposal. Only fill them from a
// complete independent match. Reject any supplied replacement or extra key.
function bindProposal(c: Context, decision: unknown, x: Change) {
  if (!decision || typeof decision !== "object" || !("name" in decision) ||
      (decision.name !== "ichor_execute" && decision.name !== "ichor_preview")) return decision
  const { id, value } = x
  let visible = value
  if (["order.habit", "order.todo", "order.schedule"].includes(id) && value && typeof value === "object") {
    const { id: record, changed, ...fields } = value as Record<string, unknown>
    const when = fields.when
    if (id === "order.todo" && when && typeof when === "object" && "after" in when && typeof when.after === "string") {
      const quest = get("quest", when.after)
      if (!quest || quest.project !== c.project?.id) return decision
      fields.when = { after: quest.n }
    }
    visible = fields
  }
  const name = decision.name
  return isDeepStrictEqual(decision, { name, arguments: { changes: [{ id, value: visible }] } })
    ? { name, arguments: { changes: [x] } } : decision
}

function permitted(c: Context, tool: IchorCall) {
  if (tool.name === "ichor_search") return true
  if (tool.name === "ichor_explain" || tool.name === "ichor_inspect")
    return !!explain(c, tool.arguments.id, tool.arguments.target)
  if (tool.name === "ichor_preview" && tool.arguments.compare)
    return [...tool.arguments.changes, ...tool.arguments.compare].every(x => !!explain(c, x.id, x.target))
  if (tool.arguments.changes) return tool.arguments.changes.every(x => allowedChange(c, x))
  return c.audience === "private" && (tool.name === "ichor_execute" && !!tool.arguments.undoOperationId || !c.quest && c.me.owner)
}

export async function handleAdminTurn(run: Run, call: unknown): Promise<{ handled: boolean; text: string }> {
  if (call === undefined) return { handled: false, text: "" }
  let binding: AdminBinding | undefined
  try {
    binding = bindAdminTurn(run)
    adminProgress(binding, "processing")
    const c = resolveAdmin(binding)
    const p = c.project && get("project", c.project.id)
    requireAdmin(p && p.reading?.length === 1 && !run.turn)
    const note = get("message", p.reading[0]!)
    requireAdmin(note && originalAdminText(note) === note.text && note.by === c.me.id)
    const key = sha(JSON.stringify([c.me.id, c.me.session, p.id, p.peopleRev, c.audience, c.quest?.id]))
    for (const [k, topic] of topics) if (topic.expires <= Date.now()) topics.delete(k)
    const prior = topics.get(key)
    topics.delete(key)
    let undo: string | undefined
    if (prior?.turn && /^\s*(please )?undo that[.!]?\s*$/i.test(note.text)) {
      const rows = listAdmin(c), latest = rows[0]
      if (latest && latest.turn === prior.turn && latest.source === "god" && !latest.undoOf &&
        rows[1]?.at !== latest.at && rows.filter(r => r.turn === prior.turn).length === 1 &&
        latest.items.every(i => i.phase === "verified" && i.inverse !== undefined)) undo = latest.operationId
    }
    const decision = copyAdminData(call)
    const policy = policyCandidate(note.text)
    const exact = policy && policyCall(note.text)
    const scoped = !policy && resolveScoped(note.text, c)
    const x = scoped && scoped.kind === "exact" ? scoped.changes[0] : undefined
    const plan: ReturnType<typeof adminPlan> = policy
      ? exact && isDeepStrictEqual(decision, exact) ? { calls: [exact] } : undefined
      : adminPlan(note.text, x ? bindProposal(c, decision, x) : decision, prior, undo, c)
    if (!plan) {
      const answer = !policy && protectedAnswer(c, note.text)
      if (answer) return { handled: true, text: deliverAdmin(binding, answer) }
      const reason = policy ? policyHelp : /^\s*(please )?undo that/i.test(note.text)
        ? "Open private history and choose Undo on the exact receipt." : clarify
      return { handled: true, text: deliverAdmin(binding, {
        ...message(reason), presentation: { kind: "clarification", message: reason },
      }) }
    }

    if (plan.review) requireAdmin(c.audience === "private" && !c.quest)
    requireAdmin(plan.calls.every(tool => permitted(c, tool)))
    let expected = 0
    const mcp = await openIchorMcp(binding, candidate => {
      if (!isDeepStrictEqual(candidate, plan.calls[expected])) return false
      const fresh = resolveAdmin(binding!)
      if (originalAdminText(note) !== note.text || !permitted(fresh, candidate)) return false
      if (x) {
        const current = resolveScoped(note.text, fresh)
        if (current.kind !== "exact" || !isDeepStrictEqual(current.changes, [x])) return false
      }
      expected++
      return true
    })
    try {
      const items: AdminItem[] = [], lines: string[] = []
      let receipt: AdminResult | undefined
      for (const tool of plan.calls) {
        const response = await mcp.client.callTool(tool)
        const result = response._meta?.result as AdminResult | undefined
        if (result) {
          requireAdmin(plan.calls.length === 1 && (tool.name === "ichor_execute" ||
            policy && tool.name === "ichor_inspect" ||
            plan.review && tool.name === "ichor_preview" && ["blocked", "confirmation"].includes(result.status)))
          receipt = result
        } else {
          const content = response.content
          const first = Array.isArray(content) && content[0]
          if (response.isError && plan.diagnosis) {
            lines.push("Some current model or quota evidence is unavailable.")
            continue
          }
          requireAdmin(!response.isError && first?.type === "text" && tool.name !== "ichor_execute")
          readResult(first.text, items, lines)
        }
      }
      if (plan.diagnosis) lines.push("Current routing and quota can explain a switch, but do not prove the cause of a past switch.")
      for (const item of items) lines.push([item.title, item.before !== undefined && "Saved " + item.before,
        item.after !== undefined && "Effective " + item.after, item.reason].filter(Boolean).join(". "))
      const result = receipt ?? message(lines.join("\n").slice(0, 4000) || "No matching visible controls.", items)
      const origin = adminOrigin(binding)
      const text = deliverAdmin(binding, result)
      if (plan.id && result.status !== "blocked") {
        if (topics.size >= 512) topics.delete(topics.keys().next().value!)
        topics.set(key, { id: plan.id, expires: Date.now() + 900_000,
          turn: receipt ? sha(JSON.stringify(origin.turn)) : prior?.id === plan.id ? prior.turn : undefined })
      }
      return { handled: true, text }
    } finally { await mcp.close() }
  } catch {
    return { handled: true, text: binding ? deliverAdmin(binding, message(unavailable)) : unavailable }
  } finally {
    // The authenticated page now owns any successfully transferred review.
    if (binding) endAdminTurn(binding)
  }
}
