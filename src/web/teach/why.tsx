/** Plain-language explanation of why a model was chosen for a task or try part. */
import { label } from "../../model-words.ts"
import type { Project, RuleMark, Stands, Task } from "../../types.ts"
import { useOwner } from "../live.ts"
import { injectStyleOnce } from "../style-once.ts"
import tryCss from "./try.css" with { type: "text" }

injectStyleOnce("teach-try", tryCss)

const MODEL_SPEC = /^[a-z0-9._-]+(?:\/[a-z0-9._-]+)+(?::[a-z0-9._-]+)?$/i

function cutFor(text: string): string {
  const clean = text.replace(/\s+/g, " ").trim()
  if (!clean) return ""
  const dot = clean.indexOf(".")
  const first = dot > 0 ? clean.slice(0, dot).trim() : dot === 0 ? clean.slice(1).trim() : clean
  if (!first) return ""
  if (first.length <= 80) return first
  return `${first.slice(0, 79).trimEnd()}…`
}

function modelLabel(raw: string, name: (model: string) => string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ""
  return name(trimmed) || trimmed
}

function standsLabel(raw: string, name: (model: string) => string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ""
  return MODEL_SPEC.test(trimmed) ? modelLabel(trimmed, name) : trimmed
}

/** Explains which rule picked the model, or which model stood in when the rule's model could not run. */
export function ruleWords(
  x: { rule?: RuleMark; stands?: Stands; model?: string },
  name: (model: string) => string = label,
): string {
  const model = x.model?.trim() ?? ""
  if (!x.rule && !x.stands && !model) return ""

  let ruleLine = ""
  if (x.rule) {
    const ruleName = x.rule.name.trim()
    const why = cutFor(x.rule.for)
    if (ruleName && why) ruleLine = `Your rule: ${ruleName} for ${why}`
    else if (ruleName) ruleLine = `Your rule: ${ruleName}`
    else if (why) ruleLine = `Your rule: ${why}`
  }

  if (x.stands) {
    const wanted = standsLabel(x.stands.for, name)
    const actual = model ? modelLabel(model, name) : "the usual model"
    let standLine = ""
    if (x.stands.why === "limit") standLine = `${wanted} is at its limit, so ${actual} does it.`
    else if (x.stands.why === "allow") standLine = `${wanted} is not allowed yet, so ${actual} does it.`
    else if (x.stands.why === "server") standLine = `No server can run ${wanted} now, so ${actual} does it.`
    if (standLine) return ruleLine ? `${standLine} ${ruleLine}` : standLine
  }

  if (ruleLine) return ruleLine
  return "No rule fits, so the usual model does it."
}

export type TaskRuleProps = {
  t: Pick<Task, "rule" | "stands" | "model" | "run" | "role">
  project?: Pick<Project, "id" | "teach">
  /** Optional override for SSR tests. */
  owner?: boolean
}

/** Recorded reasons for a task’s model, with a "Change" link for the owner. */
export function TaskRule({ t, project, owner }: TaskRuleProps) {
  const liveOwner = useOwner()
  const isOwner = owner ?? liveOwner
  if (t.role === "repair" || (!t.rule && !t.stands)) return null

  const model = t.run?.model ?? t.model
  const text = ruleWords({ rule: t.rule, stands: t.stands, model }, label)
  if (!text) return null
  const href = project?.teach !== undefined ? `#w/${project.id}/setup/teach` : "#settings/teach"

  return (
    <p className="teach-why" data-stands={t.stands?.why || undefined}>
      <span className="teach-why-text">{text}</span>
      {isOwner && <a className="teach-why-change" href={href}>Change</a>}
    </p>
  )
}
