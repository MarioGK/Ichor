/**
 * Shared constants, validation regexes, and public/internal types for the God's folder in Git.
 */
import type { TakenBackCut } from "../cut.ts"

export const MAX_FILE_BYTES = 100 * 1024
export const MAX_SKILL_FILES = 200
export const MAX_SKILL_TOTAL_BYTES = 2 * 1024 * 1024
export const MAX_PLAN_BYTES = 40 * 1024
export const MAX_TOTAL_CACHE_BYTES = 8 * 1024 * 1024
export const MAX_LIST_FILES = 1_000
export const MAX_OPS = 20
export const MAX_HISTORY = 50
export const MAX_SAVE_RETRIES = 6
export const MAX_TAKEBACK_RETRIES = 4
export const MAX_WHY = 300
export const MAX_SKILL_NAME = 64
export const MAX_SKILL_DESC = 1_024
export const FIRST_ID = "seed-first-instructions"
export const CUT_ID = "seed-cut-a-wish"
export const CUT_WHY = "Create the skill cut-a-wish"

export const SECRET_REFUSAL = "Refused: this looks like a key or secret, and the God's folder never stores secrets."

export const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/
export const PLAN_PATH = /^plans\/([a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?)\/([0-9]+)-([a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?)\.md$/
export const WS_INST_PATH = /^god\/([a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?)\/INSTRUCTIONS\.md$/
export const SKILL_MD_PATH = /^skills\/([a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?)\/SKILL\.md$/
export const SKILL_SEG = /^[A-Za-z0-9._-]+$/
export const HEX_SHA = /^[0-9a-f]{7,64}$/i
export const FOLDER_PREFIX = /^(?:god(?:\/[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?)?|plans(?:\/[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?)?|skills(?:\/[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?)?)$/

/** First instruction created once when god/INSTRUCTIONS.md has never existed in the repository. Task 4 may tune it. */
export const FIRST_INSTRUCTIONS = `# How to answer

Be visual. Prefer a quest card, a picture, a small table, or a chart to a long text, and use the workspace's logo where it fits.

Use only these forms in your replies (each stands alone on its own line, except the table and the chart):

- \`[quest 12]\` — shows the card for quest 12.
- \`[pictures 12]\` — shows the pictures from quest 12.
- \`[logo]\` — shows the workspace's logo.
- A Markdown table with \`|\` columns.
- A fenced \`chart\` block whose first line is \`bar Title\` or \`line Title\`, followed by \`label: number\` lines:

\`\`\`chart
bar Delivered quests
Mon: 3
Tue: 5
\`\`\`
`

/** Timings for background sync and offline retries; replaceable in trials. */
export const homeTiming = {
  syncMs: 20_000,
  backoffBaseMs: 5_000,
  backoffMaxMs: 120_000,
  turnWaitMs: 3_000,
}

// --- Public types ---

export type ChangeOp =
  | { op: "append"; path: string; text: string; base?: string }
  | { op: "replace"; path: string; old: string; text: string; base?: string }
  | { op: "write"; path: string; text: string; base?: string }
  | { op: "remove"; path: string; base?: string }

export type SaveResult =
  | { ok: true; id: string; pushed: boolean; commit?: string; queued?: boolean; offline?: string }
  | { ok: false; error: string; secret?: boolean; conflict?: boolean; latest?: ReadResult }

export type FileKind = "instructions" | "plan" | "skill" | "skill-file"

export type HomeFile = {
  path: string
  size: number
  kind: FileKind
  pending?: boolean
  at?: number
  who?: string
  why?: string
  name?: string
  description?: string
}

export type ReadResult = {
  path: string
  text: string
  version?: string
  prevText?: string
  removed?: boolean
  offline?: string
}

export type CommitEntry = {
  commit: string
  saveId?: string
  why: string
  who: string
  at: number
}

export type SkillSummary = {
  name: string
  path: string
  description: string
}

export type LibraryFile = {
  path: string
  data: Uint8Array
  exec: boolean
}

export type LibrarySkill = {
  files: LibraryFile[]
  who: string
  why: string
  at: number
  bad?: string
}

export type LibrarySnapshot = {
  commit: string
  offline?: string
  skills: Map<string, LibrarySkill>
}

export type SkillInputFile = {
  path: string
  data: Uint8Array
  exec?: boolean
}

export type FailedSave = {
  id: string
  why: string
  error: string
  at: number
}

export type HomeStatus = {
  state: "off" | "ok" | "offline"
  url?: string
  branch?: string
  head?: string
  rev?: number
  offline?: string
  pending: number
  failed: FailedSave[]
  syncedAt?: number
}

export type PeekInstructions = {
  state: "off" | "pending" | "offline" | "unloaded" | "ready"
  folder?: string
  general?: string
  workspace?: string
  version?: string
}

export type FolderSnapshot = {
  local?: string
  on: boolean
  folder?: string
  general?: string
  workspace?: string
  skills: SkillSummary[]
  offline?: string
}

// --- Internal types ---

/** Pending queue entry: extends ChangeOp with internal metadata when a save builds on top of a pending save. */
export type QueuedOp = ChangeOp & { baseText?: string; supersedes?: string[] }

export type FrontEntry = { key: string; value: string; raw: string }

export type ParsedSkill =
  | { ok: true; name: string; description: string; entries: FrontEntry[]; front: string; body: string }
  | { ok: false; error: string }

export type PendingRow = {
  seq: number
  id: string
  url: string
  ops: string
  why: string
  who: string
  at: number
  tries: number
  next_at: number
  error: string | null
  dead: number
}

export type CachedFile = {
  path: string
  text: string
  data: Uint8Array
  exec: boolean
  size: number
  sha: string
  at?: number
  who?: string
  why?: string
}

export type Cache = {
  url: string
  branch: string
  head: string
  empty: boolean
  hadInstructions: boolean
  hadCut: boolean
  takenBackCut: TakenBackCut[]
  syncedAt: number
  offline?: string
  files: Map<string, CachedFile>
  takeBacks: CommitEntry[]
  skillBad: Map<string, string>
  skillMeta: Map<string, { at: number; who: string; why: string }>
}

export type OverlayEntry = {
  text: string
  pending: boolean
  version?: string
  at?: number
  who?: string
  why?: string
}
