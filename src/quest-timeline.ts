/** Pure quest timeline builder and passage matcher shared by the server and the quest page (no store or React imports). */
import { visibleMarkdown } from "./cite.ts"
import { overAt } from "./clock.ts"
import { badge, eventReason } from "./status.ts"
import type { Happened, Leader, Quest, Task, User } from "./types.ts"

export type TimelineItem = {
  key: string
  at: number
  order: number
  kind: Happened["what"]
  text: string
  plainWhy?: string
  why?: string
  whyPlain?: boolean
  server?: string
}

export function buildTimeline(
  q: Quest,
  tasks: Task[],
  leaders: Leader[],
  users: User[],
  hero?: Leader,
): { items: TimelineItem[]; legacy: boolean; partial: boolean; undatedFound: string[] } {
  const taskByN = new Map(tasks.map(t => [t.n, t]))
  const taskLabel = (n?: number) => {
    if (n === undefined) return "A part"
    const t = taskByN.get(n)
    return t ? `Part #${n}, ${t.title}` : `Part #${n}`
  }
  const whoName = (who?: string) => {
    if (!who) return undefined
    return leaders.find(l => l.id === who)?.name ?? users.find(u => u.id === who)?.name ?? who
  }

  if (q.events?.length) {
    let first = q.events[0]!
    for (let i = 1; i < q.events.length; i++) if (q.events[i]!.at < first.at) first = q.events[i]!
    const partial = first.what !== "posted"

    const items: TimelineItem[] = []
    for (let i = 0; i < q.events.length; i++) {
      const e = q.events[i]!
      const name = whoName(e.who)
      let text = ""
      let plainWhy: string | undefined
      let why = e.why?.trim() || undefined
      let whyPlain = false
      switch (e.what) {
        case "step":
          if (e.step !== "cut" || !why || !/^Deferred (?:to quest \d+|on this quest’s page)\./.test(why)) continue
          text = "Work deferred"
          whyPlain = true
          break
        case "posted": text = "Quest posted"; break
        case "taken": text = name ? `${name} took the quest` : "A Leader took the quest"; break
        case "leader": text = name ? `${name} started planning` : "Leader started planning"; break
        case "planned": text = "Plan ready"; break
        case "go": text = "You gave the Go"; break
        case "added": text = q.better?.some(b => Math.abs(b.at - e.at) < 5_000) ? `Improved${name ? ` by ${name}` : ""}` : name ? `${name} added a note` : "You added a note"; whyPlain = true; break
        case "begun": text = `${taskLabel(e.n)} began`; break
        case "check": text = e.n !== undefined ? `Helper checked part #${e.n}` : "Helper check began"; break
        case "done": text = `${taskLabel(e.n)} is done`; break
        case "again":
          text = e.who === "judge" ? "Trial by the Angel runs again"
            : e.who === "leader" ? "Leader tries again"
            : e.who === "check" ? (e.n !== undefined ? `Check of part #${e.n} tries again` : "Helper check tries again")
            : `${taskLabel(e.n)} tries again`
          plainWhy = eventReason(e, tasks)
          break
        case "lost":
          text = e.who === "leader" ? "Leader run ended without a result"
            : e.who === "judge" ? "Angel run ended without a result"
            : e.who === "check" ? (e.n !== undefined ? `Check of part #${e.n} ended without a result` : "Helper check ended without a result")
            : e.who === "task" ? `${taskLabel(e.n)} ended without a result`
            : "A run ended without a result"
          plainWhy = eventReason(e, tasks)
          break
        case "judge": text = e.n ? `Trial by the Angel began, round ${e.n}` : "Trial by the Angel began"; break
        case "back":
          text = e.n ? `The Angel sent it back, round ${e.n}` : "The Angel sent it back"
          plainWhy = eventReason(e, tasks)
          break
        case "passed": text = e.n ? `The Angel passed it, round ${e.n}` : "The Angel passed it"; break
        case "pushing": text = "Updating the repository"; break
        case "delivered": text = "Delivered"; break
        case "stuck":
          text = "Stuck"
          plainWhy = eventReason(e, tasks)
          break
        case "paused": text = "Paused"; break
        case "resumed": text = "Resumed"; break
        case "stopped": text = q.joined !== undefined ? `Joined with quest ${q.joined}` : why === "Taken back." ? "Taken back" : "Stopped"; break
        case "waits":
          text = e.cause === "room" ? "Waiting for a server"
            : e.cause === "quest" ? "Waiting for another quest"
            : e.cause === "owner" ? "Waiting for you"
            : e.cause === "limit" ? "Waiting for a model limit"
            : e.cause === "git" ? "Waiting for the project storage"
            : "Waiting"
          plainWhy = eventReason(e, tasks)
          break
        case "on": text = "Wait is over"; break
        case "large":
          text = "Not small after all: a Leader takes over"
          if (!why && q.large?.why) why = q.large.why.trim() || undefined
          break
        default: text = "Quest updated"; break
      }
      items.push({ key: `ev-${i}-${e.at}`, at: e.at, order: i, kind: e.what, text, plainWhy, why, whyPlain, server: e.server })
    }
    return { items, legacy: false, partial, undatedFound: [] }
  }

  const items: TimelineItem[] = []
  let seq = 0
  const push = (at: number | undefined, rank: number, kind: Happened["what"], text: string, extra?: { plainWhy?: string; why?: string; server?: string }) => {
    if (!at) return
    items.push({ key: `leg-${seq++}-${at}`, at, order: rank, kind, text, ...extra })
  }

  push(q.at, 1, "posted", "Quest posted")
  if (q.large?.at) push(q.large.at, 1.5, "large", "Not small after all: a Leader takes over", { why: q.large.why?.trim() || undefined })
  if (q.leader?.started) push(q.leader.started, 2, "taken", hero ? `${hero.name} started planning` : "Leader started", { server: q.leader.server })
  if (q.leader?.ended) push(q.leader.ended, 3, "planned", hero ? `${hero.name} finished planning` : "Leader finished", { server: q.leader.server })
  for (const t of tasks) {
    if (t.run?.started) push(t.run.started, 4, "begun", `${taskLabel(t.n)} began`, { server: t.run.server })
    if (t.run?.ended) {
      if (t.state === "done") push(t.run.ended, 5, "done", `${taskLabel(t.n)} is done`, { server: t.run.server })
      else if (t.state === "stuck") {
        const plainWhy = t.why ? eventReason({ at: t.run.ended, what: "stuck", why: t.why }, tasks) : undefined
        push(t.run.ended, 5, "stuck", `${taskLabel(t.n)} got stuck`, { plainWhy, why: t.why, server: t.run.server })
      } else {
        const plainWhy = t.why ? eventReason({ at: t.run.ended, what: "again", n: t.n, why: t.why }, tasks) : undefined
        push(t.run.ended, 5, "again", `${taskLabel(t.n)} ended`, { plainWhy, why: t.why, server: t.run.server })
      }
    }
  }
  if (q.judge?.started) push(q.judge.started, 6, "judge", q.round > 0 ? `Trial by the Angel began, round ${q.round}` : "Trial by the Angel began", { server: q.judge.server })
  if (q.judge?.ended) {
    const passed = !!q.evidence?.length || q.state === "push?" || q.state === "pushing" || q.state === "going" || q.state === "delivered"
    push(q.judge.ended, 7, passed ? "passed" : "judge",
      passed
        ? (q.round > 0 ? `The Angel passed it, round ${q.round}` : "The Angel passed it")
        : (q.round > 0 ? `Angel round ${q.round} ended` : "Angel ended"),
      { server: q.judge.server })
  }
  if (q.ended) {
    const endKind: Happened["what"] = q.state === "delivered" ? "delivered" : q.state === "stopped" ? "stopped" : "stuck"
    const endText = q.state === "delivered" ? "Delivered" : q.state === "stopped" ? (q.undo ? "Taken back" : "Stopped") : badge(q)
    push(overAt(q), 8, endKind, endText)
  }

  items.sort((a, b) => a.at - b.at || a.order - b.order)
  return { items, legacy: true, partial: true, undatedFound: q.found?.filter(Boolean) ?? [] }
}

const CUT_SPLIT = /(?:\r?\n\[\.\.\.\]\r?\n| \[\.\.\.\] )/
const normSpace = (s: string) => s.replace(/\s+/g, " ").trim()

/** Matches a cited passage against one already-rendered visible entry, supporting whitespace normalization and `[...]` cuts. */
function matchesVisible(passage: string, visible: string): boolean {
  const trimmed = passage.trim()
  const hay = normSpace(visible)
  if (!trimmed || !hay) return false
  const needle = normSpace(trimmed)
  if (needle && hay.includes(needle)) return true
  const parts = trimmed.split(CUT_SPLIT)
  if (parts.length === 2) {
    const head = normSpace(parts[0]!)
    const tail = normSpace(parts[1]!)
    if (head && tail) {
      const idx = hay.indexOf(head)
      if (idx >= 0 && hay.indexOf(tail, idx + head.length) >= 0) return true
    }
  }
  return false
}

/** Visible text of one rendered timeline row, keeping plain text literal and converting Markdown reasons via visibleMarkdown. */
function timelineItemVisible(item: TimelineItem): string {
  const parts: string[] = []
  if (item.server) parts.push(`on ${item.server}`)
  parts.push(item.whyPlain && item.why ? `${item.text}:` : item.text)
  if (item.plainWhy) parts.push(item.plainWhy)
  if (item.why) parts.push(item.whyPlain ? item.why : visibleMarkdown(item.why))
  return parts.filter(p => p.trim().length > 0).join("\n")
}

/** True when `passage` matches a visible timeline item or legacy undated finding (arguments are already member-filtered). */
export function matchesTimeline(
  passage: string,
  q: Quest,
  tasks: Task[],
  leaders: Leader[],
  users: User[],
  hero?: Leader,
): boolean {
  if (!passage.trim()) return false
  const timeline = buildTimeline(q, tasks, leaders, users, hero)
  if (timeline.items.some(item => matchesVisible(passage, timelineItemVisible(item)))) return true
  if (timeline.legacy && timeline.undatedFound.some(f => matchesVisible(passage, visibleMarkdown(f)))) return true
  return false
}
