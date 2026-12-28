import type { SkillRow, SkillsView } from "../../skills.ts"
import type { IconName } from "../icons.tsx"

export const tools = [
  { key: "project", name: "Find project", icon: "workspace", operation: "t3_project_list", description: "Look up projects by their local folder. The check requests one project." },
  { key: "models", name: "List models", icon: "model", operation: "orchestrator_capabilities", description: "See which models each provider offers. The check reads the model catalog." },
] as const
export type Tool = typeof tools[number]

// A shelf is only a way to find a skill. It never changes what a worker receives.
const shelves: [RegExp, string, IconName][] = [
  [/audit|accessibility|contrast|phone/, "Improve a page", "tests"],
  [/front.?end|design|layout|\bui\b|css/, "Improve a page", "picture"],
  [/review|security/, "Ship a change", "shield"],
  [/ship|release|deploy|proof|deliver/, "Ship a change", "note"],
  [/debug|incident|logs?|triage|monitor/, "Investigate a problem", "file"],
  [/test|verify|check/, "Investigate a problem", "tests"],
  [/plan|wish|quest|task/, "Plan the work", "quests"],
  [/sdk|integrat|api|client/, "Connect a service", "link"],
  [/infra|server|region|ops/, "Manage servers", "server"],
]

export function shelf(row: SkillRow) {
  const name = row.name.toLowerCase().replace(/[-_]/g, " ")
  const match = shelves.find(([test]) => test.test(name))
    ?? shelves.find(([test]) => test.test(row.description.toLowerCase()))
  return { title: match?.[1] ?? "Other skills", icon: match?.[2] ?? "file" }
}

const filler = new Set(["a", "the", "i", "to", "my", "want", "how", "do", "can", "an", "for"])

export function matchesTask(text: string, query: string) {
  const haystack = text.toLowerCase()
  return query.toLowerCase().trim().split(/\s+/).every(word => filler.has(word) || haystack.includes(word))
}

export function status(row: SkillRow, servers: SkillsView["servers"]) {
  if (row.bad) return "Cannot be brought"
  if (row.waiting) return row.waiting.changed ? "Update pending" : "New skill"
  const copies = row.on.filter(o => o.state === "different" || o.state === "same")
  if (!row.library) return copies.length === 1 ? "Only on " + copies[0]!.server : "Server only"
  const different = row.on.find(o => o.state === "different")
  if (different) return "Differs on " + different.server
  const missing = row.on.find(o => o.state === "missing")
  if (missing) return "Missing on " + missing.server
  if (!servers.length) return "No workers"
  if (row.on.some(o => o.state === "waiting")) return "Waiting"
  if (row.on.some(o => o.state === "unknown") || row.on.length !== servers.length) return "Not fully checked"
  return "All workers"
}
