import { canRun, modelList } from "./catalog.ts"
import { makerOf, splitModel } from "./model-list.ts"
import { allow, allowedFor } from "./models.ts"
import { assessTask } from "./task-assessment.ts"
import { routeTask } from "./task-routing.ts"
import { positiveCatalogServers } from "./task-routing-match.ts"
import { rulesOf } from "./taught.ts"
import { choose } from "./teach.ts"
import type { Project, Quest, Server, Task } from "./types.ts"

type Work = Partial<Task> & Pick<Task, "title" | "brief"> & Preference
type Choice = Pick<Task, "model" | "rule" | "stands" | "modelSource" | "modelWhy">

export type Preference = { plannedChoice?: Choice }

export function ownerModel(model: string): Choice & Preference {
  return { model, modelSource: "owner", modelWhy: "The owner chose this model.", plannedChoice: undefined, rule: undefined, stands: undefined }
}

// A model accompanying an unknown card is still a Leader suggestion.
export function namedOwnerModel(p: Project, raw: { model?: unknown; rule?: unknown }) {
  if (typeof raw.rule === "number" || (typeof raw.rule === "string" && raw.rule.trim())) return undefined
  return allow(p, "party", raw.model)
}

// A rule may already have a stand-in at plan time. Only a separately named
// model is an owner preference that should survive later catalog changes.
export function planTask(p: Project | undefined, raw: { model?: unknown; rule?: unknown; hard?: unknown; risk?: unknown; riskWhy?: unknown }, task: Work, small?: boolean) {
  const assessment = assessTask(raw, task, small)
  let choice: Choice & Preference = { modelSource: "automatic" }
  if (p) {
    const named = namedOwnerModel(p, raw)
    // Older Leaders named a model without a card or assessment. Recover its fitting Teach card.
    const legacyModel = raw.rule === undefined && raw.hard === undefined && raw.risk === undefined ? named : undefined
    const rule = choose(rulesOf(p), { rule: raw.rule, model: legacyModel }, `${task.title} ${task.brief}`, modelList().models, allowedFor(p, "party"))
    if (rule.rule) choice = { ...rule, modelSource: "rule" }
    else if (named) choice = ownerModel(named)
    const decision = routeTask(p, { ...task, ...assessment, ...choice })
    if ("wait" in decision) choice.modelWhy = decision.wait
    else choice = { ...choice, ...chosenFields(choice, decision) }
  }
  return { ...assessment, ...choice }
}

// Keep the preference separate from a temporary override or stand-in. Clearing
// a quest override must not turn its last launch into a permanent owner choice.
function fields(t: Choice): Choice {
  return { model: t.model, modelSource: t.modelSource, modelWhy: t.modelWhy, rule: t.rule, stands: t.stands }
}

export function chosenFields(t: Choice & Preference, decision: Choice, q?: Quest): Choice & Preference {
  const original = t.plannedChoice ?? fields(t)
  const temporary = q?.own?.party || q?.instead?.party
    || (original.modelSource === "owner" && decision.model !== original.model)
    || (original.rule && decision.rule?.id !== original.rule.id)
  return { ...fields(decision), plannedChoice: temporary ? original : undefined }
}

// The fast lane has no Leader to assess instructions added while waiting.
// Check each independently so an earlier copy edit cannot mask a new risk.
export function currentAssessment(t: Work, q: Quest) {
  const assessment = assessTask(t, t, q.small)
  if (!q.small || assessment.risk === "high") return assessment
  for (const brief of q.words ?? []) {
    const extra = assessTask({}, { title: "", brief }, true)
    if (extra.risk === "high") return extra
  }
  return assessment
}

export function currentTask(t: Work, q: Quest) {
  const task = { ...t, ...(t.plannedChoice && fields(t.plannedChoice)) }
  // Older Leaders picked models themselves. A stored model alone proves no owner choice.
  task.modelSource ??= task.rule ? "rule" : "automatic"
  if (task.modelSource === "automatic") task.model = undefined
  return { ...task, ...currentAssessment(task, q) }
}

export function supportsTask(s: Server, model: string) {
  const { provider, id } = splitModel(model)
  if (makerOf(provider, id) !== "DeepSeek") return canRun(s, model)
  return positiveCatalogServers(model, [s], { list: modelList(), canRun }, Date.now()).length > 0
}
