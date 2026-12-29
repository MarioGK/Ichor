import { scrubEngineText } from "../owner-view.ts"
import { hide } from "../secret.ts"
import type { AgentRun, GodTurn } from "../types.ts"

export const MAX_AGENTS = 120
export const MAX_TURNS = 40
export const MAX_TRANSCRIPT_BYTES = 2 * 1024 * 1024
export const MAX_MESSAGE_CHARS = 120_000
export const PAGE_MESSAGES = 60
export const PAGE_BYTES = 300 * 1024
export const PART_CHARS = 16_000

export const LIVE_CACHE_MAX = 24
export const LIVE_CACHE_TTL_MS = 60_000
export const MAX_SAID_HASHES = 40
export const MAX_SAID_IDS = 60
export const TRANSCRIPT_ID_RE = /^[\w-]{4,80}$/

export const agentsTiming = {
  liveMs: 2_500,
  refreshMs: 2 * 60_000,
  tickMs: 5_000,
  retryWaits: [5_000, 15_000, 45_000, 120_000, 300_000, 900_000],
}

export type KeptAgent = AgentRun & {
  said?: string[]
  saidIds?: string[]
  capturedAt?: number
  missing?: boolean
}

export type KeptTurn = GodTurn & {
  ordinal?: number
  capturedAt?: number
  missing?: boolean
}

export type StoredMessage = {
  turn: number
  who: "told" | "owner" | "agent"
  text: string
  cut?: boolean
  result?: Record<string, unknown>
}

export type AgentQuestion = {
  text: string
  count: number
}

export type StoredTranscript = {
  v: 1
  messages: StoredMessage[]
  size: number
  cut?: boolean
  omitted?: number
  cutWhy?: string
  pendingRequestCount?: number
  question?: AgentQuestion
}

export const textHash = (s: string) => Bun.hash(s.trim()).toString(36)
export const plainWhy = (why?: string) => why ? scrubEngineText(hide(why).replace(/\s+/g, " ").trim()).slice(0, 240) || undefined : undefined
export const utf8Len = (s: string) => Buffer.byteLength(s, "utf8")
