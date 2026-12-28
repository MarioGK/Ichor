import type { FullThreadEntry as Entry } from "../../full-thread.ts"
import { plain } from "../../blocks.ts"
import { snippet } from "../../reply.ts"
import { Icon } from "../icons.tsx"
import { Button } from "./kit.tsx"

function excerpt(text: string, max = 90) {
  const start = text.trimStart().slice(0, max * 4)
  const prose = start.split("\n```", 1)[0] || start
  return snippet(plain(prose, { brackets: false }) || start, max)
}

export function failed(entry: Entry) {
  return entry.status === "failed" || entry.status === "interrupted" || /\bexit [1-9]\d*\b/.test(entry.title ?? "")
}

function command(entry: Entry) {
  const first = entry.text.split("\n", 1)[0] ?? ""
  return first.replace(/^\s*(?:(?:\/bin\/)?(?:bash|sh) -\w+ ['"]?)?/, "").trim()
}

export function action(entry: Entry) {
  if (entry.kind === "command_execution") {
    const line = command(entry)
    if (/^(?:rg|grep|find|fd)\b/.test(line)) return "Search files"
    if (/^(?:head|cat|tail|sed|less|ls)\b/.test(line)) return "Inspect files"
    if (/^(?:git|jj)\b/.test(line)) return "Repository commands"
    if (/\b(?:tests?|check|tsc|lint|pytest)\b/.test(line)) return "Run checks"
    return "Run commands"
  }
  if (entry.kind === "file_change") return "File changes"
  if (entry.kind === "web_search") return "Web searches"
  if (entry.kind === "file_search") return "File searches"
  if (entry.kind === "subagent") return "Subagents"
  return entry.title?.split(" · ")[0]?.replace(/_/g, " ") || "Tool calls"
}

export function callTitle(entry: Entry) {
  if (entry.kind !== "command_execution") return entry.title || action(entry)
  // Keep a recorded human description ahead of raw shell syntax.
  const title = entry.title?.replace(/^Command(?: · )?/, "").replace(/ · exit \d+$/, "")
  const label = title && !/^exit \d+$/.test(title) ? title : command(entry) || action(entry)
  return snippet(label, 72) + (entry.title?.match(/ · exit \d+$/)?.[0] ?? "")
}

export function groupCalls(entries: Entry[]) {
  const rows: Entry[][] = []
  for (const item of entries) {
    const last = rows.at(-1)
    const first = last?.[0]
    if (last && item.role === "tool" && first?.role === "tool" && action(first) === action(item)) last.push(item)
    else rows.push([item])
  }
  return rows
}

type Moment = "turn" | "decision" | "error" | "milestone"

function moment(entry: Entry): Moment | undefined {
  if (entry.role === "user") return "turn"
  if (failed(entry)) return "error"
  if (entry.role !== "assistant") return
  if (entry.kind === "todo_list" || entry.kind === "proposed_plan") return "milestone"
  const text = entry.text.slice(0, 2000)
  if (/\b(error|failed|blocked|failure|exception)\b/i.test(text)) return "error"
  if (/\b(decided|decision|chose|chosen|approved|approval)\b|\?\s*$/im.test(text)) return "decision"
  if (/\b(completed|finished|passed|deployed|shipped|delivered|merged|verified)\b/i.test(text)) return "milestone"
}

export function Timeline({ entries, jump }: { entries: Entry[]; jump: (entry: Entry) => void }) {
  const groups: Record<Moment, Entry[]> = { turn: [], error: [], decision: [], milestone: [] }
  for (const entry of entries) {
    const key = moment(entry)
    if (key) groups[key].push(entry)
  }
  const labels = { turn: "Turns", decision: "Decisions", error: "Errors", milestone: "Milestones" }
  return <nav className="thread-timeline" aria-label="Timeline">
    <p>From the loaded messages and visible calls</p>
    {(Object.keys(groups) as Moment[]).map(key => <section key={key}>
      <h3>{labels[key]} · {groups[key].length}</h3>
      {groups[key].map(entry => <Button key={entry.i} data-thread-jump={key} onClick={() => jump(entry)}>
        {entry.role === "tool" ? callTitle(entry) : excerpt(entry.text)}
      </Button>)}
    </section>)}
  </nav>
}

export function Activity({ entries, disconnected }: { entries: Entry[]; disconnected: boolean }) {
  const last = entries.at(-1)
  const prompt = entries.findLast(entry => entry.role === "user")
  const plan = entries.findLast(entry => entry.kind === "todo_list" && entry.i > (prompt?.i ?? -1))
  const steps = plan?.text.split("\n")
  const running = steps?.find(step => /^\[(running|in_progress)\]/.test(step))?.replace(/^\[.*?\]\s*/, "")
  const pending = steps?.find(step => step.startsWith("[pending]"))?.replace(/^\[pending\]\s*/, "")
  const now = last?.role === "tool" ? callTitle(last)
    : running || (last?.role === "assistant" && last.kind !== "todo_list" ? excerpt(last.text) : "Waiting for an update")
  const next = pending ?? (last?.role === "assistant" && last.text.match(/^Next(?: step)?[,:. ]+(.+)$/im)?.[1])
  return (
    <details className="thread-activity" data-thread-live="" data-thread-disconnected={disconnected || undefined}>
      <summary className="fold-sum">
        <Icon name="down" size={14} />
        <strong>{disconnected ? "Reconnecting…" : "Live activity"}</strong>
        <span>{now}</span>
      </summary>
      <dl>
        <dt>{running && last?.role !== "tool" ? "Now" : "Latest"}</dt><dd>{now}</dd>
        <dt>Why</dt><dd>{prompt ? excerpt(prompt.text, 200) : "No prompt loaded."}</dd>
        <dt>Next</dt><dd>{next ? excerpt(next, 200) : "No next step listed."}</dd>
      </dl>
    </details>
  )
}
