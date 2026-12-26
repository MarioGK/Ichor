/**
 * Workspace menu status line (spaceLine), automatic state-line detection, and short state badges.
 */
import { needsYou } from "../needs.ts"
import type { Happened, Message, Quest, QuestState, Task } from "../types.ts"
import { say } from "./say.ts"
import {
  activeCase,
  clip,
  MAX_SENTENCE,
  oneLine,
  shownQuestions,
  type SpaceLine,
  type SpaceLineInput,
  type StatusGroup,
} from "./shared.ts"

const STATE_LINE_ID = /^(stuck|wait|asking|push|done)-/
const MAX_SPACE_LINE = 96
const DAY_MS = 86_400_000

/** True when a chat message is an automatic quest state line rather than somebody writing. */
export function isStateLine(m: Pick<Message, "id" | "from" | "quest">): boolean {
  return m.from === "god" && !!m.quest && STATE_LINE_ID.test(m.id)
}

function waitingSince(q: Quest): number {
  const events = q.events ?? []
  const lastOf = (what: Happened["what"]) => {
    for (let i = events.length - 1; i >= 0; i--) {
      if (events[i]!.what === what) return events[i]!.at
    }
    return undefined
  }
  if (q.wants && q.state !== "delivered" && q.state !== "stopped") {
    for (let i = events.length - 1; i >= 0; i--) {
      const e = events[i]!
      if (e.what === "waits" && (e.cause === "owner" || e.cause === "limit")) return e.at
    }
    return lastOf("waits") ?? q.at
  }
  if (q.state === "asking") return lastOf("planned") ?? q.at
  if (q.state === "push?") return lastOf("passed") ?? q.at
  if (q.state === "stuck") return lastOf("stuck") ?? q.at
  if (activeCase(q) && q.help!.state === "asked") return q.help!.case!.since
  return q.at
}

function spaceTitle(q: Quest, max: number): string {
  const raw = oneLine(q.title)
  return raw ? clip(raw, max) : (Number.isFinite(q.n) ? `Quest ${q.n}` : "")
}

function withSpaceTitle(prefix: string, q: Quest, suffix = ""): string {
  const budget = Math.max(24, MAX_SPACE_LINE - prefix.length - suffix.length)
  const title = spaceTitle(q, budget)
  if (!title) return clip(`${prefix.replace(/:\s*$/, "")}${suffix}`, MAX_SENTENCE)
  const clean = suffix ? title.replace(/[,.;:]+$/, "") : title
  return clip(`${prefix}${clean}${suffix}`, MAX_SENTENCE)
}

function deliveredAgo(ended: number, now: number): string {
  const age = Math.max(0, now - ended)
  if (age < 60_000) return "just now"
  if (age < 3_600_000) return `${Math.floor(age / 60_000)} min ago`
  return `${Math.floor(age / 3_600_000)} h ago`
}

/** One plain line for the row of a God in the menu: urgent first, then running work, then waiting, then recent delivery. */
export function spaceLine(input: SpaceLineInput): SpaceLine | undefined {
  if (input.archived) return undefined
  const active = input.quests.filter(q =>
    !(q as { archived?: number }).archived
    && !input.archivedProjects?.has(q.project),
  )
  const hasLive = (projectId: string) =>
    typeof input.live === "function" ? input.live(projectId) : !!input.live

  const tasksByQuest = new Map<string, Task[]>()
  if (input.tasks?.length) {
    for (const t of input.tasks) {
      const list = tasksByQuest.get(t.quest)
      if (list) list.push(t)
      else tasksByQuest.set(t.quest, [t])
    }
  }

  const groupOf = (q: Quest): StatusGroup =>
    say(q, tasksByQuest.get(q.id) ?? [], {
      guest: input.guest,
      live: hasLive(q.project),
      now: input.now,
    }).group

  // 1. Needs the owner (never shown to guests).
  if (!input.guest) {
    const asks = active.filter(q => needsYou(q))
    const totalNeeds = Math.max(asks.length, input.counts?.needsYou ?? 0)
    if (asks.length) {
      asks.sort((a, b) =>
        waitingSince(a) - waitingSince(b)
        || a.at - b.at
        || a.n - b.n
        || a.id.localeCompare(b.id),
      )
      const first = asks[0]!
      const more = totalNeeds - 1
      const suffix = more > 0 ? `, and ${more} more` : ""
      const prefix = first.wants && first.state !== "delivered" && first.state !== "stopped" && first.wants.models.some(m => m.until === undefined)
        ? "Waits for your choice of a model: "
        : first.state === "asking"
          ? "Waits for your Go: "
          : first.state === "push?"
            ? (hasLive(first.project) ? "Waits for your OK to put it live: " : "Waits for your OK to add it to the project: ")
            : first.state === "stuck"
              ? "Stuck, needs you: "
              : activeCase(first) && first.help!.state === "asked"
                ? "Needs your answer: "
                : "Waits for you: "
      return { text: withSpaceTitle(prefix, first, suffix), ask: true }
    }
    if (totalNeeds > 0) {
      return { text: totalNeeds === 1 ? "1 needs you" : `${totalNeeds} need you`, ask: true }
    }
  }

  // 2. Running quests, God reading, or waiting quests.
  let runningCount = input.counts?.running
  let waitingCount = input.counts?.waiting
  let singleRunning: Quest | undefined

  if (runningCount === undefined || waitingCount === undefined) {
    let r = 0
    let w = 0
    for (const q of active) {
      const g = groupOf(q)
      if (g === "run") {
        r++
        if (r === 1) singleRunning = q
        else singleRunning = undefined
      } else if (g === "wait") {
        w++
      }
    }
    if (runningCount === undefined) runningCount = r
    if (waitingCount === undefined) waitingCount = w
  } else if (runningCount === 1) {
    singleRunning = active.find(q => groupOf(q) === "run")
  }

  if (runningCount === 1) {
    return { text: singleRunning ? withSpaceTitle("1 running: ", singleRunning) : "1 running", ask: false }
  }
  if (runningCount > 1) {
    return { text: `${runningCount} running`, ask: false }
  }
  if (input.reading) {
    return { text: "The God is reading", ask: false }
  }
  if (waitingCount > 0) {
    return { text: `${waitingCount} waiting`, ask: false }
  }

  // 3. Delivered within the last 24 hours, when nobody wrote since (state lines do not count as writing).
  const now = input.now ?? Date.now()
  let latestDone: Quest | undefined
  for (const q of active) {
    if (q.state !== "delivered" || typeof q.ended !== "number" || !Number.isFinite(q.ended)) continue
    if (now - q.ended >= DAY_MS) continue
    if (
      !latestDone
      || q.ended > latestDone.ended!
      || (q.ended === latestDone.ended! && (q.at > latestDone.at || (q.at === latestDone.at && q.n > latestDone.n)))
    ) {
      latestDone = q
    }
  }
  if (latestDone && (input.lastWroteAt === undefined || input.lastWroteAt <= latestDone.ended!)) {
    const prefix = `Delivered ${deliveredAgo(latestDone.ended!, now)}: `
    return { text: withSpaceTitle(prefix, latestDone), ask: false, fresh: true }
  }

  return undefined
}

const stateBadges: Record<QuestState, string> = {
  posted: "New",
  planning: "Plan",
  asking: "Plan ready",
  working: "Building",
  judging: "With the Angel",
  "push?": "Ready",
  pushing: "Finishing",
  going: "Going live",
  delivered: "Delivered",
  stopped: "Stopped",
  stuck: "Stuck",
  paused: "Paused",
}

/** Short 1-2 word state sign paired with shape and colour; never repeats say() sentences. */
export function badge(
  q: Pick<Quest, "state" | "wants" | "short" | "behind" | "anyway" | "questions" | "help" | "may" | "undo" | "small">,
  opts?: { guest?: boolean; now?: number },
): string {
  if (!opts?.guest && q.wants && q.state !== "delivered" && q.state !== "stopped" && q.state !== "paused") {
    return q.wants.models.some(m => m.until === undefined) ? "Model choice" : "Waiting"
  }
  if (!opts?.guest && q.state !== "delivered" && q.state !== "stopped" && q.state !== "paused" && q.state !== "asking" && q.state !== "push?" && q.state !== "stuck" && shownQuestions(q, opts?.now).length > 0) return "Question"
  if (!opts?.guest && (q.state === "planning" || q.state === "working") && !q.anyway && q.behind?.length) return "Waiting"
  if (!opts?.guest && q.state === "judging" && q.short) return "Short check"
  if (!opts?.guest && q.state === "stuck" && q.help?.state === "looking") return "Looking"
  if (!opts?.guest && q.state === "stuck" && q.help?.state === "waiting") return "Waiting"
  if (!opts?.guest && activeCase(q)) {
    if (q.help!.state === "looking") return "Looking"
    if (q.help!.state === "asked") return q.may && !needsYou(q) ? "Waiting" : "Needs you"
  }
  if (q.state === "stopped" && q.undo) return "Taken back"
  if (q.small && q.state === "planning") return "Building"
  if (q.small && q.state === "asking") return "Ready"
  return stateBadges[q.state]
}
