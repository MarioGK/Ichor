/**
 * Bounded module-level LRU cache for ChangesView summaries/patches and shared
 * quest summary cache across QuestPage, ChangesView, AgentPage, and MissionControl.
 */
import type { TaskChangeCount } from "../tasks.tsx"
import type { ChangesSummary, ChangesViews, FilePatchState } from "./types.ts"

export const DEFAULT_MAX_VIEWS = 4
export const DEFAULT_MAX_BYTES = 2 * 1024 * 1024 // 2 MB
const MAX_QUEST_SUMMARIES = 32

export type CachedChangesView = {
  key: string
  views: ChangesViews | null
  summary: ChangesSummary | null
  patches: Map<string, FilePatchState>
  foldedMap: Record<string, boolean>
  bytes: number
  touchedAt: number
}

export type ChangesCacheOptions = {
  maxViews?: number
  maxBytes?: number
}

export function estimateViewBytes(
  summary: ChangesSummary | null,
  patches: ReadonlyMap<string, FilePatchState>,
): number {
  let bytes = 0
  if (summary) {
    // Cheap approximate UTF-16 estimate without serializing large file lists.
    bytes += 256 + summary.files.length * 140
  }
  for (const st of patches.values()) {
    bytes += st.bytes > 0 ? st.bytes : 0
  }
  return bytes
}

export function createChangesCache(opts: ChangesCacheOptions = {}) {
  const maxViews = opts.maxViews ?? DEFAULT_MAX_VIEWS
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES
  const entries = new Map<string, CachedChangesView>()
  let totalBytes = 0

  const evict = () => {
    if (entries.size <= maxViews && totalBytes <= maxBytes) return
    // Map preserves insertion/MRU order (get() and set() re-insert at the end).
    for (const [key, entry] of entries) {
      if (entries.size <= maxViews && totalBytes <= maxBytes) break
      entries.delete(key)
      totalBytes -= entry.bytes
    }
  }

  return {
    get(key: string): CachedChangesView | undefined {
      const hit = entries.get(key)
      if (!hit) return undefined
      hit.touchedAt = Date.now()
      // Move to MRU position.
      entries.delete(key)
      entries.set(key, hit)
      return hit
    },
    set(
      key: string,
      value: {
        views: ChangesViews | null
        summary: ChangesSummary | null
        patches: ReadonlyMap<string, FilePatchState>
        foldedMap?: Record<string, boolean>
      },
    ): void {
      const prev = entries.get(key)
      if (prev) {
        entries.delete(key)
        totalBytes -= prev.bytes
      }
      const clonedPatches = new Map(value.patches)
      const bytes = estimateViewBytes(value.summary, clonedPatches)
      if (bytes > maxBytes) {
        evict()
        return
      }
      const entry: CachedChangesView = {
        key,
        views: value.views,
        summary: value.summary,
        patches: clonedPatches,
        foldedMap: value.foldedMap ? { ...value.foldedMap } : {},
        bytes,
        touchedAt: Date.now(),
      }
      entries.set(key, entry)
      totalBytes += bytes
      evict()
    },
    delete(key: string): void {
      const prev = entries.get(key)
      if (!prev) return
      entries.delete(key)
      totalBytes -= prev.bytes
    },
    clear(): void {
      entries.clear()
      totalBytes = 0
    },
    stats(): { count: number; bytes: number; keys: string[] } {
      return { count: entries.size, bytes: totalBytes, keys: [...entries.keys()] }
    },
  }
}

export const changesViewKey = (questId: string, view: string) => `${questId}::${view}`

export const changesCache = createChangesCache()

// --- Shared quest summary cache across QuestPage, ChangesView, AgentPage, MissionControl ---

export type QuestSummaryInfo = {
  files: string[]
  count: TaskChangeCount
}

export const questSummaryCache = new Map<string, QuestSummaryInfo>()
const questSummaryById = new Map<string, QuestSummaryInfo>()
const inFlightQuestSummaries = new Map<string, Promise<QuestSummaryInfo | undefined>>()

export function getQuestSummary(key: string): QuestSummaryInfo | undefined {
  return questSummaryCache.get(key)
}

export function getLatestQuestSummary(questId: string): QuestSummaryInfo | undefined {
  return questSummaryById.get(questId)
}

export function setQuestSummary(key: string, questId: string, info: QuestSummaryInfo): void {
  if (questSummaryCache.size >= MAX_QUEST_SUMMARIES && !questSummaryCache.has(key)) {
    const oldest = questSummaryCache.keys().next().value
    if (oldest !== undefined) questSummaryCache.delete(oldest)
  }
  questSummaryCache.set(key, info)
  if (questSummaryById.size >= MAX_QUEST_SUMMARIES && !questSummaryById.has(questId)) {
    const oldest = questSummaryById.keys().next().value
    if (oldest !== undefined) questSummaryById.delete(oldest)
  }
  questSummaryById.set(questId, info)
}

export function seedQuestSummaryFromChanges(questId: string, summary: ChangesSummary): void {
  const files = summary.files.map(f => f.path)
  const info: QuestSummaryInfo = {
    files,
    count: {
      files: typeof summary.total === "number" ? summary.total : files.length,
      added: typeof summary.added === "number" ? summary.added : 0,
      removed: typeof summary.removed === "number" ? summary.removed : 0,
    },
  }
  questSummaryById.set(questId, info)
}

export function fetchQuestSummary(
  questId: string,
  cacheKey?: string,
  signal?: AbortSignal,
): Promise<QuestSummaryInfo | undefined> {
  const key = cacheKey || questId
  const hit = questSummaryCache.get(key)
  if (hit) return Promise.resolve(hit)
  if (!cacheKey) {
    const byId = questSummaryById.get(questId)
    if (byId) return Promise.resolve(byId)
  }
  const existing = inFlightQuestSummaries.get(key)
  if (existing) return existing
  const promise = fetch(`/changes/${encodeURIComponent(questId)}/quest`, {
    signal,
    credentials: "same-origin",
    cache: "no-store",
  })
    .then(async res => {
      if (!res.ok) return undefined
      const data = await res.json() as { files?: { path: string }[]; total?: number; added?: number; removed?: number }
      const files = Array.isArray(data.files) ? data.files.map(f => f.path) : []
      const info: QuestSummaryInfo = {
        files,
        count: {
          files: typeof data.total === "number" ? data.total : files.length,
          added: typeof data.added === "number" ? data.added : 0,
          removed: typeof data.removed === "number" ? data.removed : 0,
        },
      }
      setQuestSummary(key, questId, info)
      return info
    })
    .catch(() => undefined)
    .finally(() => {
      if (inFlightQuestSummaries.get(key) === promise) {
        inFlightQuestSummaries.delete(key)
      }
    })
  inFlightQuestSummaries.set(key, promise)
  return promise
}
