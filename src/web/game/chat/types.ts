/** Shared internal types and constants for the Chat coordinator and hooks. */
import type { Media, Message as MessageDoc, Project, Quest, ReplyRef, User } from "../../../types.ts"
import type { CiteOpenRequest } from "../../cite.tsx"
import type { Target } from "../../outbox.ts"
import type { Visit } from "../../seen.ts"
import type { ChatStreamEntry } from "./stream.tsx"

export type MessageComponentProps = {
  m: MessageDoc
  users: readonly User[]
  projects: readonly Project[]
  quests: readonly Quest[]
  media: readonly Media[]
  messages?: readonly MessageDoc[]
  meId?: string
  names?: string[]
  follows?: boolean
  guest?: boolean
  archived?: boolean
  chat?: string
  target?: (text: string) => Target
  sentWishes?: ReadonlySet<string>
  needsAnswer?: boolean
  focused?: boolean
  reading?: boolean
  connected?: boolean
  wrong?: string
  compactQuests?: readonly string[]
  defaultExpanded?: boolean
  onAnswerQuestion?: (questId: string, questionId: string, text: string) => boolean
  onReplyAsk?: (m: MessageDoc) => void
  onMark?: (file: File) => true | string | Promise<true | string>
  onOpenReply?: (re: ReplyRef, viaKeyboard?: boolean) => void
}

export type ActionableEntry = Exclude<ChatStreamEntry, { kind: "day" } | { kind: "fresh" } | { kind: "todo-line" }>

export type JumpTarget = {
  key: string
  seq: number
  source: "url" | "reply" | "gold" | "cite"
  messageId?: string
  questId?: string
  citePart?: string
  citeReq?: CiteOpenRequest
  viaKeyboard?: boolean
}

export type InFlightJump = {
  seq: number
  scopeKey: string
  to?: string
  since?: number
  questId?: string
  targetKey: string
}

export type InFlightUnread = {
  scopeKey: string
  since: number
}

export type ActiveVisit = {
  visit: Visit
  lineKey?: string
  decided: boolean
  reachedEnd: boolean
  seenKeys: Set<string>
  hiddenNewestAt?: number
}

export const JUMP_TIMEOUT_MS = 10_000

/** The turn of the God that is under way: with the owner, or with members. */
export const turnOf = (p: Project) => [p.god, p.memberGod].find(r => r && !r.ended)
