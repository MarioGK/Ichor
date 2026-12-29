import { MODEL_SPEC_RE, modelRouteAllowed, OPEN_CODE_CHOICE } from "./model-list.ts"
import type { Family } from "./model-words.ts"
import { defaults } from "./rent-money.ts"
import { hide } from "./secret.ts"
import { all, get, save } from "./store.ts"
import { rulesFor } from "./teach.ts"
import type { Project, TeachRule } from "./types.ts"

export const rulesOf = (p: Project): TeachRule[] => rulesFor(p, get("settings", "main"))

const FAMILIES: Record<Family, true> = {
  fable: true, opus: true, sonnet: true, haiku: true, "gemini-neon": true, "gemini-hydrogen": true, "gemini-helium": true,
  "gpt-astra": true, "gpt-sol": true, "gpt-terra": true, "gpt-luna": true, glm: true, "glm-flash": true, "deepseek-pro": true, "deepseek-flash": true,
}

const no = (why: string): never => { throw new Error(why) }
const godOf = (v: unknown) => (typeof v === "string" ? get("project", v) : undefined) ?? no("There is no such workspace.")
function spec(v: unknown) {
  if (typeof v !== "string" || !MODEL_SPEC_RE.test(v)) return no("A model is written as provider/model:effort.")
  return modelRouteAllowed(v) ? v : no(OPEN_CODE_CHOICE)
}
const words = (v: unknown, most: number) => typeof v === "string" && v.length <= most ? hide(v).slice(0, most) : no("That text is missing or too long.")

function ruleOf(v: unknown): TeachRule {
  if (!v || typeof v !== "object" || Array.isArray(v)) return no("That is no rule.")
  const x = v as Record<string, unknown>
  const id = typeof x.id === "string" && /^[\w-]{1,40}$/.test(x.id) ? x.id : no("That rule has no name of its own.")
  const families = x.families === undefined ? undefined
    : Array.isArray(x.families) && x.families.length <= 20 && x.families.every(f => typeof f === "string" && Object.hasOwn(FAMILIES, f)) ? x.families as Family[]
    : no("That is no family of models.")
  const examples = Array.isArray(x.examples) && x.examples.length <= 12 ? x.examples.map(e => words(e, 160)) : no("A rule has at most 12 examples.")
  return { id, ...(x.model !== undefined && { model: spec(x.model) }), ...(families && { families: [...families] }), name: words(x.name, 60), for: words(x.for, 300), examples }
}

export function setTeach(x: Record<string, unknown>) {
  const god = x.project === undefined ? undefined : godOf(x.project)
  let teach: TeachRule[] | undefined
  if (x.rules !== null) {
    teach = Array.isArray(x.rules) && x.rules.length <= 24 ? x.rules.map(ruleOf) : no("There can be at most 24 rules.")
    if (new Set(teach.map(r => r.id)).size !== teach.length) no("Two rules have the same name of their own.")
  }
  if (god) save("project", { ...god, teach })
  else save("settings", { rent: { ...defaults }, ...get("settings", "main"), id: "main", teach })
}

export function allowModel(x: Record<string, unknown>) {
  const model = spec(x.model)
  const gods = x.project === undefined ? all("project").filter(p => !p.archived) : [godOf(x.project)]
  const lacking = gods.filter(p => p.models.party !== model && !p.allowed?.party?.includes(model))
  const full = lacking.find(p => (p.allowed?.party?.length ?? 0) >= 20)
  if (full) no(`${full.name} has 20 models allowed already. Take one away there first.`)
  for (const p of lacking) save("project", { ...p, allowed: { ...p.allowed, party: [...(p.allowed?.party ?? []), model] } })
}
