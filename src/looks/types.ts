/** Shared contract for Ichor's candidate design systems under /looks. */

export type LookId = "first" | "second" | "third"

export type PageId = "start" | "chat" | "quest" | "board" | "settings" | "teach" | "system"

export const PAGE_IDS: readonly PageId[] = [
  "start",
  "chat",
  "quest",
  "board",
  "settings",
  "teach",
  "system",
]

export const PAGE_NAMES: Record<PageId, string> = {
  start: "Map",
  chat: "Chat",
  quest: "Quest",
  board: "Board",
  settings: "Settings",
  teach: "Teach models",
  system: "Design system",
}

export type Tone = "you" | "run" | "wait" | "done" | "bad"

export type LookQuest = {
  n: number
  title: string
  plain: string
  tone: Tone
  state: string
  city: string
  left: string
  part: number
  parts: number
  leader: string
  subject: string
  act: string
  ground: string
  sigil: "planned" | "building" | "judge" | "live"
}

export type LookCity = {
  id: string
  name: string
  x: number
  y: number
  stage: 1 | 2 | 3 | 4 | 5
  tone: Tone
  quests: number[]
  note: string
}

export type LookMessage = {
  from: "you" | "god" | "leader"
  name: string
  at: string
  text: string
  quest?: number
  ask?: { question: string; choices: string[] }
}

export type LookTask = {
  n: number
  title: string
  who: string
  being: string
  model: string
  tone: Tone
  since: string
  note: string
}

export type LookProof = {
  what: string
  command?: string
  result: string
  ok: boolean
}

export type LookModel = {
  id: string
  name: string
  maker: string
  cost: "low" | "middle" | "high"
  good: string
  use: "often" | "when needed"
  left: number
}

export type LookJob = {
  id: string
  name: string
  icon: string
  model: string
  instead: string
  why: string
  examples: string[]
}

export type LookSetting = {
  group: string
  name: string
  what: string
  kind: "switch" | "choice" | "text" | "number"
  value: string
  choices?: string[]
}

export type LookLeader = {
  name: string
  being: string
  level: number
  field: string
  doing: string
}

export type LookData = {
  god: { name: string; being: string; level: number; line: string }
  citadel: { stage: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8; state: "whole" | "cracked" | "night" }
  cities: LookCity[]
  quests: LookQuest[]
  messages: LookMessage[]
  quest: {
    n: number
    goal: string
    tasks: LookTask[]
    proof: LookProof[]
    next: string[]
    live: string
    numbers: { name: string; value: string }[]
  }
  models: LookModel[]
  jobs: LookJob[]
  settings: LookSetting[]
  leaders: LookLeader[]
}

export type Look = {
  id: LookId
  name: string
  better: string
  answers: string[]
  extras: string[]
  contrast: { what: string; ink: string; ground: string }[]
  pages: Record<PageId, (d: LookData) => string>
}
