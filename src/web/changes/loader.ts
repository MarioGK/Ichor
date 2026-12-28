/**
 * Constants, error type, HTTP loader, preference persistence, and initial patch state builder
 * for the changes view.
 */
import type {
  ChangeFilePatch,
  ChangeFileText,
  ChangesInitial,
  ChangesLayoutPref,
  ChangesLoader,
  ChangesPrefs,
  ChangesSummary,
  ChangesViews,
  FilePatchState,
} from "./types.ts"

export const PREFS_KEY = "ichor.changes.prefs"
export const SPLIT_MIN_WIDTH = 760
export const WIDE_TREE_WIDTH = 860
export const OPEN_POLL_MS = 5_000
export const MAX_LOADED_FILES = 24
export const SOFT_LOADED_FILES = 12
export const MAX_LOADED_BYTES = 4 * 1024 * 1024
export const MAX_TEXT_CACHE_FILES = 6
export const MAX_TEXT_CACHE_BYTES = 3 * 1024 * 1024

export class ChangesLoadError extends Error {
  status: number
  constructor(message: string, status: number) {
    super(message)
    this.name = "ChangesLoadError"
    this.status = status
  }
}

async function fetchJson<T>(url: string, signal?: AbortSignal): Promise<T> {
  let res: Response
  try {
    res = await fetch(url, { signal, credentials: "same-origin", cache: "no-store" })
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") throw err
    throw new ChangesLoadError("No connection. Check your connection and try again.", 0)
  }
  if (!res.ok) {
    let why = ""
    try {
      const body = await res.json() as { wrong?: unknown }
      if (typeof body?.wrong === "string") why = body.wrong.trim()
    } catch {}
    if (!why) {
      if (res.status === 401) why = "Sign in to view these changes."
      else if (res.status === 404) why = "These changes could not be found."
      else if (res.status === 413) why = "This file is too large to load in full."
      else if (res.status === 429) why = "Too many requests. Wait a moment and try again."
      else if (res.status >= 500) why = "Could not reach the server. Try again in a moment."
      else why = "Could not load these changes."
    }
    throw new ChangesLoadError(why, res.status)
  }
  return await res.json() as T
}

export function defaultImageUrl(
  questId: string,
  view: string,
  mark: string,
  path: string,
  side: "old" | "new",
): string {
  return `/changes/${encodeURIComponent(questId)}/${encodeURIComponent(view)}/image?mark=${encodeURIComponent(mark)}&path=${encodeURIComponent(path)}&side=${side}`
}

export const httpChangesLoader: ChangesLoader = {
  views(questId, signal) {
    return fetchJson<ChangesViews>(`/changes/${encodeURIComponent(questId)}/views`, signal)
  },
  summary(questId, view, signal, haveMark) {
    const qs = haveMark ? `?have=${encodeURIComponent(haveMark)}` : ""
    return fetchJson<ChangesSummary | { same: true }>(
      `/changes/${encodeURIComponent(questId)}/${encodeURIComponent(view)}${qs}`,
      signal,
    )
  },
  file(questId, view, mark, path, part, signal) {
    const q = new URLSearchParams({ mark, path })
    if (part) q.set("part", part)
    return fetchJson<ChangeFilePatch>(
      `/changes/${encodeURIComponent(questId)}/${encodeURIComponent(view)}/file?${q.toString()}`,
      signal,
    )
  },
  text(questId, view, mark, path, signal) {
    const q = new URLSearchParams({ mark, path })
    return fetchJson<ChangeFileText>(
      `/changes/${encodeURIComponent(questId)}/${encodeURIComponent(view)}/text?${q.toString()}`,
      signal,
    )
  },
  imageUrl: defaultImageUrl,
}

export function loadPrefs(): ChangesPrefs {
  const fallback: ChangesPrefs = { layout: "auto", wrap: false, hideGenerated: false }
  if (typeof window === "undefined") return fallback
  try {
    const raw = window.localStorage.getItem(PREFS_KEY)
    if (!raw) return fallback
    const parsed = JSON.parse(raw) as Partial<ChangesPrefs>
    const layout: ChangesLayoutPref =
      parsed.layout === "unified" || parsed.layout === "split" || parsed.layout === "auto"
        ? parsed.layout
        : "auto"
    return {
      layout,
      wrap: typeof parsed.wrap === "boolean" ? parsed.wrap : false,
      hideGenerated: typeof parsed.hideGenerated === "boolean" ? parsed.hideGenerated : false,
    }
  } catch {
    return fallback
  }
}

export function savePrefs(prefs: ChangesPrefs) {
  if (typeof window === "undefined") return
  try {
    window.localStorage.setItem(PREFS_KEY, JSON.stringify(prefs))
  } catch {}
}

export function buildInitialStates(initial?: ChangesInitial): Map<string, FilePatchState> {
  const map = new Map<string, FilePatchState>()
  if (!initial?.patches) return map
  const mark = initial.summary?.mark ?? ""
  const now = Date.now()
  for (const [path, val] of Object.entries(initial.patches)) {
    const parts = Array.isArray(val) ? val : [val]
    const bytes = parts.reduce((acc, p) => acc + p.patch.length * 2, 0)
    map.set(path, {
      mark,
      parts,
      loading: false,
      loadingMore: false,
      touchedAt: now,
      bytes,
    })
  }
  return map
}
