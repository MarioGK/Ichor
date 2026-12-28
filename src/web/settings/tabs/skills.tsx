import { useLiveSlice, type State } from "../../live.ts"
import { Own, Section } from "../row.tsx"
import { items, type Tab, type TabMark } from "../tab.ts"

const S = items({
  library: {
    name: "Skills library",
    what: "Open Skills to review proposals, compare worker copies and manage MCP links.",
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

function skillsNote(state: State["state"], count: number | undefined): string {
  const countText = typeof count !== "number"
    ? "Proposal count is unavailable right now."
    : count > 0
      ? `${proposalLabel(count)}.`
      : "No proposals waiting."
  if (state === "closed") return `Offline. ${countText}`
  if (state !== "open") return `Connecting. ${countText}`
  return countText
}

function View() {
  const { state, skillsWaiting } = useLiveSlice(s => ({ state: s.state, skillsWaiting: s.skillsWaiting }))
  return (
    <Section title="Skills library">
      <Own s={S.library}>
        <p className="st-note" role="status">{skillsNote(state, skillsWaiting)}</p>
        <div className="orders">
          <a className="button" href="#skills">Open Skills</a>
        </div>
      </Own>
    </Section>
  )
}

export const skills: Tab = {
  id: "skills",
  place: "ichor",
  name: "Skills",
  what: "Review skill proposals, worker copies and MCP links.",
  icon: "repo",
  who: "owner",
  items: S,
  now: ({ live }) => skillsSummary(live),
  mark: ({ live }) => skillsMark(live),
  View,
}
