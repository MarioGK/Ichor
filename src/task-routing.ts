import { canRun, modelList } from "./catalog.ts"
import { makerOf, splitModel } from "./model-list.ts"
import { familyOf } from "./model-words.ts"
import { allow, allowedFor, atLimit, pick, type Wait } from "./models.ts"
import { allowed } from "./servers.ts"
import { all } from "./store.ts"
import { assessTask } from "./task-assessment.ts"
import { positiveCatalogServers } from "./task-routing-match.ts"
import { rulesOf } from "./taught.ts"
import { fitting, stateOf } from "./teach.ts"
import type { Project, Quest, Task } from "./types.ts"

type TaskRoute = Pick<Task, "rule" | "stands" | "modelSource" | "modelWhy"> & { model: string }

export function deepSeek(model: string): boolean {
  const { provider, id } = splitModel(model)
  return makerOf(provider, id) === "DeepSeek"
}

const strong = (model: string) => ["fable", "opus", "sonnet", "gemini-neon", "gpt-astra", "gpt-sol"].includes(familyOf(model) ?? "")

/** Re-evaluate cards in owner order, including the current catalog and any new instructions. */
export function routeTask(p: Project, t: Partial<Task> & Pick<Task, "title" | "brief">, q?: Partial<Quest>): TaskRoute | Wait {
  const assessment = assessTask(t, { ...t, files: [...(q?.files ?? []), ...(t.files ?? [])] }, q?.small)
  const everyday = assessment.risk === "low" && assessment.hard <= 2
  const may = allowedFor(p, "party")
  const own = q?.own?.party || (t.modelSource === "owner" && allow(p, "party", t.model)) || undefined
  const instead = allow(p, "party", q?.instead?.party)
  const rules = rulesOf(p)
  const list = modelList()
  const pool = all("server")
  const servers = pool.filter(s => s.on && s.load?.online !== false && allowed(p, s)
    && (!s.rented || (s.rented.state === "awake" && !s.rented.drain)))
  const available = (m: string) => positiveCatalogServers(m, servers, { list, canRun }, Date.now()).length > 0
  const cheap = may.filter(deepSeek).filter(available)
    .sort((a, b) => Number(familyOf(b) === "deepseek-flash") - Number(familyOf(a) === "deepseek-flash"))
  const text = `${t.title} ${t.brief}`.toLowerCase()
  // A lone word from an example ("button", "page") cannot override a more specific card.
  const topics = fitting(rules.map(r => ({ ...r, name: "", examples: [] })), text)
  const card = rules.find(r => topics.some(hit => hit.id === r.id)
    || r.examples.some(example => example.trim() && text.includes(example.toLowerCase())))
    ?? rules.find(r => r.id === t.rule?.id)
  const taught = card && stateOf(card, list.models, may)
  const target = taught?.state === "ok" ? taught.model : undefined
  const usable = target && (deepSeek(target) ? everyday && cheap.includes(target) : everyday || strong(target))
  const preferred = everyday && rules.length ? cheap.find(m => !atLimit(m)) ?? cheap[0] : undefined
  if (everyday && !own && !usable && rules.length && may.some(deepSeek) && !cheap.length && pool.length)
    return { wait: "Waiting for a listed DeepSeek model on an approved server.", cause: "owner", owner: true }
  const selected = own ?? (usable ? target : preferred) ?? p.models.party
  const legacy = !familyOf(selected) && !deepSeek(selected)
  const primary = everyday || strong(selected) || legacy || (own && !deepSeek(own)) ? selected : may.find(strong)
  if (!primary) return { wait: "Choose a strong builder for this work.", owner: true, cause: "owner" }
  const replacement = instead && !atLimit(instead) && atLimit(primary) && (everyday || strong(instead)) ? instead : undefined
  // Never borrow an expensive builder for an ordinary DeepSeek capacity wait.
  const requested = replacement ?? primary
  if (deepSeek(requested) && !available(requested) && pool.length)
    return { wait: "The selected DeepSeek model needs a current listing on an approved server.", cause: "owner", owner: true }
  const choices = deepSeek(primary) ? cheap : may.filter(strong)
  const project = { ...p, models: { ...p.models, party: primary }, allowed: { ...p.allowed, party: [primary, ...choices] } }
  const result = replacement ? { model: replacement } : pick(project, "party")
  if ("wait" in result) return result
  const { model } = result
  const rule = !own && usable && target === model && card ? { id: card.id, name: card.name, for: card.for }
    : t.model === model && !t.modelSource ? t.rule : undefined
  const modelWhy = model !== primary ? "The chosen builder reached its limit."
    : primary !== selected ? "This work needs a strong builder."
    : rule ? `Matched Teach card ${rule.name}.`
    : deepSeek(model) ? "DeepSeek is the chosen builder for small work." : "Using the chosen builder."
  const stands = target && deepSeek(target) && !cheap.includes(target) && card && !own && everyday
    ? { for: card.name, why: "server" as const } : undefined
  return { model, modelWhy, rule, stands, modelSource: own === model || replacement ? "owner" : rule ? "rule" : "automatic" }
}

/** A fresh checking thread may use the builder's model. Prefer another only at a limit. */
export function routeAngel(p: Project, q: Partial<Quest>, built: string[]): { model: string } | Wait {
  const primary = q.own?.judge || p.models.judge
  const choices = allowedFor(p, "judge").filter(strong)
  if (!strong(primary)) return { wait: "Choose a strong model for the Angel.", owner: true, cause: "owner" }
  const instead = allow(p, "judge", q.instead?.judge)
  if (instead && strong(instead) && atLimit(primary) && !atLimit(instead)) return { model: instead }
  const project = { ...p, models: { ...p.models, judge: primary }, allowed: { ...p.allowed, judge: [primary, ...choices] } }
  return pick(project, "judge", { avoid: built.map(m => splitModel(m).key) })
}
