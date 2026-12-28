/** Shared public and internal types plus limits for reading quest changes from Git and worktrees. */

import type { Quest, Task } from "../types.ts"

// --- Exported answer types (imported by the page as types only) ---

export type ChangeViewOption = {
  id: string
  title: string
  note?: string
}

export type ChangeCommit = {
  sha: string
  title: string
  at: number
  task?: number
  repo?: string
}

export type ChangesViews = {
  views: ChangeViewOption[]
  commits: ChangeCommit[]
}

export type ChangeFileState = "added" | "deleted" | "renamed" | "changed" | "mode"
export type ChangeFileKind = "text" | "image" | "binary" | "hidden" | "submodule"

export type ChangeFile = {
  path: string
  old?: string
  state: ChangeFileState
  added: number
  removed: number
  kind: ChangeFileKind
  generated?: boolean
  large?: boolean
  test?: boolean
  size?: number
}

export type ChangesSummary = {
  view: string
  title: string
  mark: string
  open?: boolean
  note?: string
  files: ChangeFile[]
  total: number
  added: number
  removed: number
  more?: boolean
}

export type ChangeFilePatch = {
  path: string
  patch: string
  whole: boolean
  next?: string
}

export type ChangeFileText = {
  old: string | null
  new: string | null
}


// --- Local extensions for Task 1 fields (`Quest.base` and `Task.base`) ---

export type QuestDoc = Quest & { base?: string }
export type TaskDoc = Task & { base?: string }

// --- Constants & limits ---

export const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904"
export const MAX_FILES = 1_000
export const MAX_COMMITS = 200
export const MAX_PART_LINES = 20_000
export const MAX_PART_BYTES = 1_024 * 1_024 // 1 MB per patch part
export const SERVER_PATCH_LINES = 20_050
export const SERVER_PATCH_BYTES = 2 * 1_024 * 1_024 // 2 MB raw cap on server before scrubbing
export const MAX_LINE_CHARS = 2_000
export const CUT_MARK = " … (cut)"
export const MAX_WHOLE_BYTES = 1_024 * 1_024 // 1 MB per side
export const MAX_IMAGE_BYTES = 5 * 1_024 * 1_024 // 5 MB
export const LARGE_LINES = 400
export const CACHE_MAX_BYTES = 8 * 1_024 * 1_024 // 8 MB total
export const CACHE_TTL_MS = 60_000 // 1 minute
export const OPEN_TIMEOUT_MS = 20_000
export const MAX_OPEN_READS = 3
export const RATE_LIMIT = 300

export const SHA_RE = /^[0-9a-f]{40,64}$/
export const QUEST_ID_RE = /^[\w.-]{1,80}$/
export const VIEW_TASK_RE = /^task-([1-9]\d{0,5})$/
export const VIEW_OPEN_RE = /^open-([1-9]\d{0,5})$/
export const VIEW_COMMIT_RE = /^commit-([0-9a-f]{7,64})$/
export const VIEW_REPO_RE = /^repo-([a-z0-9][a-z0-9._-]{0,63})$/
export const PART_RE = /^(\d{1,9})-(\d{1,9})-(\d{1,9})$/
export const ZERO_SHA_RE = /^0{40,64}$/

export const ALLOWED_IMAGES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif", "image/avif"])

export const NO_STORE = { "cache-control": "no-store" }
export const IMMUTABLE_PRIVATE = { "cache-control": "private, max-age=31536000, immutable" }

export type GitMark = { k: "g"; b: string; m?: string; h: string; r?: string }
export type OpenMark = { k: "o"; s: string; br: string; h: string; st: string; r?: string }
export type EmptyMark = { k: "e" }
export type MarkData = GitMark | OpenMark | EmptyMark

// --- Internal summary entry (holds raw paths & sizes for validation and subsequent /file, /text, /image calls) ---

export type FileEntry = {
  file: ChangeFile
  rawPath: string
  rawOld?: string
  oldMode: string
  newMode: string
  oldSha: string
  newSha: string
  oldSize: number
  newSize: number
  untracked?: boolean
  symlink?: boolean
}

export type FullSummary = {
  summary: ChangesSummary
  entries: FileEntry[]
  byShown: Map<string, FileEntry>
}
