import type { EtaModel } from "../../../eta.ts"
import type { ModelNames } from "../../../model-words.ts"
import { workerRole } from "../../../server-role.ts"
import type {
  Finding,
  Leader,
  Message,
  Project,
  Quest,
  Routine,
  Server,
  Settings,
  Task,
  User,
} from "../../../types.ts"

export const MAX_LINE = 90
export const MAX_TIP = 120
export const ROUNDS_MAX = 6
export const LEAST_GB = 4
export const LEAST_DISK_GB = 8
export const STALE_MS = 60_000
export const TIME_BUCKET_MS = 60_000
export const EMPTY_NUMS: number[] = []
export const EMPTY_MESSAGES: readonly Message[] = []
export const EMPTY_USERS: readonly User[] = []
export const EMPTY_ROUTINES: readonly Routine[] = []

/** Optional plain-language & campaign fields Ichor may attach to plan/finding/quest documents. */
export type PlanWithGets = NonNullable<Quest["plan"]> & { gets?: string }
export type FindingWithPlain = Finding & { plain?: string }
export type QuestWithCampaign = Quest & { campaign?: { id: string; name: string; order: number } }

// --- Public input & ETA model types ---

export type QuestGlanceCtx = {
  modelNames?: ModelNames
  tasks: readonly Task[]
  project?: Project
  quests?: readonly Quest[]
  leaders?: readonly Leader[]
  servers?: readonly Server[]
  etaModel?: EtaModel
  now?: number
  guest?: boolean
}

export type GodGlanceCtx = {
  quests: readonly Quest[]
  tasks: readonly Task[]
  projects?: readonly Project[]
  messages?: readonly Message[]
  users?: readonly User[]
  leaders?: readonly Leader[]
  servers?: readonly Server[]
  routines?: readonly Routine[]
  settings?: Settings
  now?: number
  guest?: boolean
  owner?: boolean
  member?: string
}

export type LeaderGlanceCtx = {
  quests: readonly Quest[]
  tasks?: readonly Task[]
  now?: number
}

export type ServerGlanceCtx = {
  quests: readonly Quest[]
  tasks: readonly Task[]
  projects?: readonly Project[]
  leaders?: readonly Leader[]
  routines?: readonly Routine[]
  now?: number
}

export function sameArray<T>(a: readonly T[], b: readonly T[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

export function countSlots(servers?: readonly Server[]): number {
  if (!servers?.length) return 2
  let online = 0
  for (let i = 0; i < servers.length; i++) {
    const s = servers[i]!
    if (s.on && workerRole(s) && (!s.rented || s.rented.state === "awake") && s.load?.online) online++
  }
  // A server that has not reported yet must not make every time longer.
  return Math.max(2, online)
}
