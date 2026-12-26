import { makerOf, splitModel } from "./model-list.ts"
import { allowedFor, pick, type Wait } from "./models.ts"
import { assessTask } from "./task-assessment.ts"
import type { Project, Quest, Task } from "./types.ts"

type TaskRoute = Pick<Task, "rule" | "stands" | "modelSource" | "modelWhy"> & { model: string }

export function deepSeek(model: string): boolean {
  const { provider, id } = splitModel(model)
  return makerOf(provider, id) === "DeepSeek"
}

/** Apply the same path guard before launch and on every retry. The fast lane
 * also inspects the actual diff, including deletions, before it can land. */
export function routeTask(p: Project, t: Partial<Task> & Pick<Task, "title" | "brief">, q?: Partial<Quest>): TaskRoute | Wait {
  const assessment = assessTask(t, { ...t, files: [...(q?.files ?? []), ...(t.files ?? [])] }, q?.small)
  const everyday = q?.small === true && assessment.risk === "low" && assessment.hard <= 2
  const selected = q?.own?.party || p.models.party
  const eligible = (model: string) => !deepSeek(model) || (everyday && deepSeek(selected))
  const choices = allowedFor(p, "party").filter(eligible)
  const primary = eligible(selected) ? selected : choices[0]
  if (!primary) return { wait: "Choose a builder outside DeepSeek for this work.", owner: true, cause: "owner" }
  // The general picker may borrow another role when there are no alternatives.
  // Keep restricted work within this filtered list even during a limit.
  const project = { ...p, models: { ...p.models, party: primary }, allowed: { ...p.allowed, party: [primary, ...choices] } }
  const own = q?.own?.party === primary ? q.own : undefined
  const result = pick(project, "party", { own, instead: q?.instead })
  if ("wait" in result) return result
  const { model } = result
  const rule = t.model === model ? t.rule : undefined
  const modelWhy = model !== primary ? "The chosen builder reached its limit."
    : primary !== selected ? "This work needs a builder outside DeepSeek."
    : deepSeek(model) ? "DeepSeek is the chosen builder for small work." : "Using the chosen builder."
  return { model, modelWhy, rule, modelSource: own ? "owner" : rule ? "rule" : "automatic" }
}

/** The same model may build and review. An allowed replacement applies only at a limit. */
export function routeAngel(p: Project, q: Partial<Quest>, built: string[]) {
  return pick(p, "judge", { own: q.own, instead: q.instead, avoid: built })
}
