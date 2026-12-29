import { later } from "../../game/later.tsx"
import type { State } from "../../live.ts"
import { items, type Tab, type TabMark } from "../tab.ts"

const Library = later(async () => (await import("../../skills.tsx")).SkillsPage, "div")

const S = items({
  library: {
    name: "Skills library",
    what: "Review proposals, compare worker copies and check MCP.",
    help: "Proposed skills wait for your approval before spreading to workers. Worker copies show which servers match, and MCP links connect tools.",
    words: "skills proposals worker copies mcp review library waiting approval scan",
  },
})

const proposalLabel = (n: number) => `${n} ${n === 1 ? "proposal" : "proposals"} waiting`

function skillsSummary(live: Pick<State, "state" | "skillsWaiting">): string {
  const count = live.skillsWaiting
  const base = typeof count !== "number"
    ? "Count unavailable"
    : count > 0
      ? `${count} waiting`
      : "No proposals waiting"
  if (live.state === "closed") return `Offline · ${base}`
  if (live.state !== "open") return `Connecting · ${base}`
  return base
}

function skillsMark(live: Pick<State, "state" | "skillsWaiting">): TabMark | undefined {
  if (live.state === "closed") return { text: "Offline", tone: "wait", label: "Offline" }
  if (live.state !== "open") return { text: "Connecting", tone: "wait", label: "Connecting" }
  const count = live.skillsWaiting
  if (typeof count === "number" && count > 0) {
    return { text: String(count), tone: "you", label: proposalLabel(count) }
  }
  return undefined
}

export const skills: Tab = {
  id: "skills",
  place: "ichor",
  name: "Skills",
  what: "Review skills and check MCP on your workers.",
  icon: "repo",
  who: "owner",
  items: S,
  now: ({ live }) => skillsSummary(live),
  mark: ({ live }) => skillsMark(live),
  View: () => <Library setting={S.library.id} />,
}
