export type MomentName =
  | "posted"
  | "taken"
  | "task"
  | "judge"
  | "back"
  | "asks"
  | "passed"
  | "delivered"
  | "level"
  | "stuck"
  | "wound"
  | "healed"
  | "vein"
  | "live"
  | "streak"

export type MoveFeel =
  | "press"
  | "switch"
  | "open"
  | "close"
  | "tick"
  | "send"
  | "count"
  | "arm"

export const MOVE_FEELS: readonly MoveFeel[] = [
  "press",
  "switch",
  "open",
  "close",
  "tick",
  "send",
  "count",
  "arm",
] as const

export type Strength = "none" | "calm" | "strong" | "wild"

export type Prefs = {
  strength: Strength
  sound: boolean
  volume: number
  offered: boolean
  anyway: boolean
}

export type MomentDetail = {
  name: MomentName
  reaction?: "arrival" | "planning" | "assignment" | "status" | "progress" | "review" | "return" | "waiting" | "blocked" | "decision" | "delivery"
  stateLabel?: string
  stateExplanation?: string
  captionOnly?: boolean
  captionQueued?: boolean
  questId?: string
  project?: string
  questN?: number
  questTitle?: string
  impact?: { done?: number; total?: number; fromPct?: number; toPct?: number; confirmedLive?: boolean }
  taskN?: number
  taskTitle?: string
  leaderId?: string
  leaderName?: string
  level?: number
  ended?: number
  count?: number
  repairCount?: number
  why?: string
  sample?: HTMLElement
  silent?: boolean
  missed?: boolean
  delivery?: boolean
  onPresented?: (ids: string[]) => void
  questIds?: string[]
  report?: boolean
  decision?: "plan" | "release"
}

export type MomentInfo = {
  name: MomentName
  label: string
  small: boolean
  alwaysStatus: boolean
}

export const MOMENTS: readonly MomentInfo[] = [
  { name: "posted", label: "Posted", small: true, alwaysStatus: true },
  { name: "taken", label: "Taken", small: true, alwaysStatus: false },
  { name: "task", label: "All parts done", small: true, alwaysStatus: false },
  { name: "judge", label: "Angel begins", small: true, alwaysStatus: false },
  { name: "back", label: "Sent back", small: true, alwaysStatus: false },
  { name: "asks", label: "Waits for you", small: false, alwaysStatus: true },
  { name: "passed", label: "Passed", small: true, alwaysStatus: false },
  { name: "delivered", label: "Delivered", small: false, alwaysStatus: true },
  { name: "level", label: "Level up", small: false, alwaysStatus: true },
  { name: "stuck", label: "Stuck", small: false, alwaysStatus: true },
  { name: "wound", label: "Wound found", small: true, alwaysStatus: false },
  { name: "healed", label: "Wound healed", small: true, alwaysStatus: false },
  { name: "vein", label: "Vein filled", small: true, alwaysStatus: false },
  { name: "live", label: "Quest live", small: false, alwaysStatus: true },
  { name: "streak", label: "First-try streak", small: false, alwaysStatus: true },
] as const

export const MOMENT_INFO: Record<MomentName, MomentInfo> = Object.fromEntries(
  MOMENTS.map(m => [m.name, m]),
) as Record<MomentName, MomentInfo>

export function wordsFor(d: MomentDetail): string {
  const q = d.questN !== undefined ? `Quest ${d.questN}` : "Quest"
  switch (d.name) {
    case "posted":
      return `${q} posted`
    case "taken":
      return d.leaderName ? `${d.leaderName} took ${q.toLowerCase()}` : `${q} taken`
    case "task":
      return `All parts of ${q.toLowerCase()} are done`
    case "judge":
      return `With the Angel`
    case "back":
      return `Sent back by the Angel`
    case "asks":
      return `${q} waits for your Go`
    case "passed":
      return `The Angel passed ${q.toLowerCase()}`
    case "delivered":
      if ((d.count ?? 1) > 1) return `${d.count} quests are delivered`
      return d.questN !== undefined ? `Quest ${d.questN} is delivered` : "A quest is delivered"
    case "level":
      if (d.leaderName && d.level !== undefined) return `${d.leaderName} reached level ${d.level}`
      return d.level !== undefined ? `Level ${d.level}` : "Leader leveled up"
    case "stuck":
      return `${q} is stuck`
    case "wound":
      if ((d.count ?? 1) > 1) return `${d.count} wounds found`
      return d.taskTitle ? `Wound found: ${d.taskTitle}` : `Wound found on ${q.toLowerCase()}`
    case "healed":
      if ((d.count ?? 1) > 1) return `${d.count} wounds healed`
      return d.taskTitle ? `Healed: ${d.taskTitle}` : `Wound healed on ${q.toLowerCase()}`
    case "vein":
      if ((d.count ?? 1) > 1) return `${d.count} parts done`
      return d.taskN !== undefined ? `Part ${d.taskN} done` : `A part is done`
    case "live":
      if ((d.count ?? 1) > 1) return `${d.count} quests are live`
      return d.questTitle ? `${d.questTitle} is live` : `${q} is live`
    case "streak": {
      const n = d.count ?? 3
      return `${n} in a row passed at the first try`
    }
  }
}

export type Point = [number, number]

export type Landmarks = {
  wayStart: Point
  wayEnd: Point
  task?: Point
  goal: Point
  seal: [number, number, number]
  sigilUrl?: string
}

export type Place = {
  find: () => Element | null
  sample?: boolean
}

export type ParticleKind = "spark" | "ember" | "dust" | "shard" | "petal" | "gold"

export type Particle = {
  kind: ParticleKind
  x: number
  y: number
  vx: number
  vy: number
  g: number
  drag: number
  sway: number
  age: number
  life: number
  size: number
  rot: number
  vr: number
  hue: number
  white?: boolean
}
