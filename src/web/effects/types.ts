/** Shared types and metadata for quest effects and sounds. */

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

/** Small tactile answers for UI moves (coalesced per kind). */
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
  /** "Show effects anyway": effects play in Ichor although the device asks for less motion. */
  anyway: boolean
}

export type MomentDetail = {
  name: MomentName
  /** Public destination captured before later updates or replay. */
  stateLabel?: string
  stateExplanation?: string
  /** No scene or sound belongs to this transition. */
  captionOnly?: boolean
  questId?: string
  /** The God it belongs to: its city is where it plays when the quest itself is not in sight. */
  project?: string
  questN?: number
  questTitle?: string
  taskN?: number
  taskTitle?: string
  leaderId?: string
  leaderName?: string
  level?: number
  ended?: number
  count?: number
  /** One Angel return and its simultaneous findings share a single caption. */
  repairCount?: number
  why?: string
  /** Set when triggered from the Settings sample plate. */
  sample?: HTMLElement
  /** This moment has already sounded or missed its chance to play. */
  silent?: boolean
  /** True when this is a real delivery (eligible for the one-time sound offer and feast update). */
  delivery?: boolean
  /** All quest IDs covered by a coalesced delivery batch. */
  questIds?: string[]
  /** The delivered quest was a report instead of a code delivery. */
  report?: boolean
  /** The decision an `asks` moment waits for. */
  decision?: "plan" | "release"
}

export type MomentInfo = {
  name: MomentName
  label: string
  /** Smaller moments can be replaced by a newer moment for the same quest while queued. */
  small: boolean
  /** Always announced in role=status (others only when prefers-reduced-motion is active). */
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

/** The same in few words, for a city or a sign on the map. */
export function shortWords(d: MomentDetail): string {
  const q = d.questN !== undefined ? `#${d.questN}` : "Quest"
  if ((d.name === "delivered" || d.name === "live") && (d.count ?? 1) > 1) return `${d.count} live`
  const say: Partial<Record<MomentName, string>> = { delivered: `${q} is live`, live: `${q} is live`, asks: `${q} needs you`, stuck: `${q} is stuck`, streak: `${d.count ?? 3} in a row`, level: `Level ${d.level ?? ""}` }
  return say[d.name] ?? wordsFor(d)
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
  map?: () => {
    rect: DOMRect
    visible: DOMRect
    clip: DOMRect
    wordsClip?: DOMRect
    wordsWidth?: number
    citadel?: Point
    edge?: "top" | "right" | "bottom" | "left"
    masks: DOMRect[]
  } | null
  middle?: boolean
  /** Found on a place that is drawn small, such as a city or a sign on the map. */
  small?: boolean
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
