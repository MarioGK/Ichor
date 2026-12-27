/** Exact workspace lookups can use the same facts as the map without starting an agent. */
import { say, stateWord } from "./status.ts"
import { all, get, save } from "./store.ts"
import type { Message, Project } from "./types.ts"

export function directStatus(p: Project, m: Message): Message | undefined {
  if (m.project !== p.id || get("message", "status-" + m.id)) return
  if (m.about || m.re || m.media?.length || m.cites?.length || m.habit || m.todo || m.other || m.hops || m.wake) return
  const match = /^(?:\/?status(?: (?:quest |q|#)?([1-9]\d*))?|what(?:'s| is) running|what needs me|what(?:'s| is) waiting)\??$/i.exec(m.text)
  if (!match || (m.by && get("user", m.by)?.role !== "owner") || p.members?.length) return
  const mine = all("quest").filter(q => q.project === p.id)
  const tasks = Map.groupBy(all("task"), t => t.quest)
  const rows = mine.filter(q => match[1] ? q.n === Number(match[1]) : !["delivered", "stopped"].includes(q.state))
    .map(q => ({ q, s: say(q, tasks.get(q.id) ?? [], { ask: p.push === "ask", live: !!p.live }) }))
  const group = /running/i.test(m.text) ? "run" : /waiting/i.test(m.text) ? "wait" : /needs me/i.test(m.text) ? "you" : undefined
  const order = { you: 0, run: 1, wait: 2, done: 3 }
  const selected = rows.filter(r => !group || r.s.group === group).sort((a, b) => order[a.s.group] - order[b.s.group] || b.q.n - a.q.n)
  const ambiguous = match[1] && selected.length > 1
  const lines = selected.slice(0, 8).map(({ q, s }) =>
    `Quest ${q.n} · ${q.title} — ${stateWord(q.state)}\n${s.now}${s.needs ? " " + s.you : match[1] && s.next ? " " + s.next : ""}`)
  if (selected.length > lines.length) lines.push(`${selected.length - lines.length} more in Quests.`)
  const text = ambiguous ? "More than one quest has that number in this workspace." : lines.join("\n\n") || (match[1] ? `No quest ${match[1]} in this workspace.`
    : group === "you" ? "No quests need you." : group === "run" ? "No quests running." : group === "wait" ? "No quests waiting." : "No open quests.")
  const done = save("message", { ...m, note: "done", became: { kind: "answer" } })
  save("message", { id: "status-" + m.id, project: p.id, from: "god", at: m.at + 1, text, ...(match[1] && selected.length === 1 && { quest: selected[0]!.q.id }) })
  return done
}
