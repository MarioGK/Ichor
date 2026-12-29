/** What somebody writes to a quest or into the tavern stays when the page loads again or Ichor starts anew, as in the chat. */
import { useCallback, useEffect, useRef, useState } from "react"
import { hide } from "../secret.ts"
import type { Project, Quest, User } from "../types.ts"
import { useLiveStore, type LiveStore } from "./live.ts"

export type KeptTextOptions = {
  /** Explicit reader ID override (pass `undefined` explicitly for anonymous/guest/revoked). */
  reader?: string
  /** Role paired with explicit `reader` (`"guest"` is treated as revoked/no-draft). */
  role?: User["role"]
  /** Project associated with the field (used to decide private-workspace legacy key eligibility). */
  project?: Project
  /** Project ID associated with the field (resolved via live store if `project` is omitted). */
  projectId?: string
  /** Disables persisted draft reads/writes (e.g. before a quest ID is resolved). */
  disabled?: boolean
}

const kept = (text: string) => hide(text).slice(0, 20_000)

/**
 * In-memory fallback used ONLY when `localStorage` is unavailable or throws (e.g. private mode / quota full).
 * Always keyed by the full reader-scoped storage key so two accounts can never share an entry,
 * and anonymous (`undefined`) drafts are never stored here.
 */
const memoryFallback = new Map<string, string>()

function isOwnerOnlyField(field: string): boolean {
  if (field === "teach.try" || field.startsWith("teach.try ")) return true
  if (field.startsWith("quest ")) {
    const suffix = field.split(" ")[2]
    if (suffix === "deadline" || suffix === "repair") return true
  }
  return false
}

function targetProjectId(field: string, quests: readonly Quest[], opts?: KeptTextOptions): string | undefined {
  if (opts?.project) return opts.project.id
  if (opts?.projectId) return opts.projectId
  if (field.startsWith("tavern ")) return field.slice(7) || undefined
  if (field.startsWith("teach.try ")) return field.slice(10) || undefined
  if (field.startsWith("quest ")) {
    const questId = field.slice(6).split(" ")[0]
    if (!questId) return undefined
    return quests.find(q => q.id === questId)?.project
  }
  return undefined
}

type StoreSlice = Pick<LiveStore, "me" | "state" | "seen" | "projectById" | "quest">

function activeReaderOf(store: StoreSlice, opts?: KeptTextOptions): string | undefined {
  if (opts?.disabled) return undefined
  if (opts && "reader" in opts) {
    return opts.reader && opts.role !== "guest" ? opts.reader : undefined
  }
  if (store.state === "locked" || store.state === "nogod") return undefined
  return store.me?.id && store.me.role !== "guest" ? store.me.id : undefined
}

function resolveKeptKey(
  field: string,
  store: StoreSlice,
  opts?: KeptTextOptions,
  knownProjectId?: string,
): string | undefined {
  if (opts?.disabled || !field.trim()) return undefined
  const reader = activeReaderOf(store, opts)
  if (!reader) return undefined

  const projectId = targetProjectId(field, store.quest, opts) ?? knownProjectId
  const hasProjectInStore = projectId ? store.projectById.has(projectId) : false

  // Revocation check: when a live session has loaded workspaces and no longer grants access
  // to this field's workspace (or previously granted it and removed it), hide and block drafts.
  if (projectId && !opts?.project) {
    if (knownProjectId && !hasProjectInStore) return undefined
    if (store.seen && store.projectById.size > 0 && !hasProjectInStore) return undefined
  }

  const project = opts?.project ?? (projectId ? store.projectById.get(projectId) : undefined)
  const allowLegacy =
    reader === "owner" &&
    (isOwnerOnlyField(field) || (!!project && !project.members?.length))

  return allowLegacy ? `text ${field}` : `text ${JSON.stringify([reader, field])}`
}

function readStored(storageKey: string | undefined): string {
  if (!storageKey) return ""
  if (memoryFallback.has(storageKey)) return memoryFallback.get(storageKey)!
  try {
    if (typeof localStorage === "undefined") return ""
    return localStorage.getItem(storageKey) ?? ""
  } catch {
    return memoryFallback.get(storageKey) ?? ""
  }
}

function writeStored(storageKey: string | undefined, next: string): void {
  if (!storageKey) return
  const clean = kept(next)
  if (!clean.trim()) {
    memoryFallback.delete(storageKey)
    try {
      if (typeof localStorage !== "undefined") localStorage.removeItem(storageKey)
    } catch {}
    return
  }
  try {
    if (typeof localStorage === "undefined") {
      memoryFallback.set(storageKey, clean)
      return
    }
    localStorage.setItem(storageKey, clean)
    memoryFallback.delete(storageKey)
  } catch {
    memoryFallback.set(storageKey, clean)
  }
}

/** Clears a specific reader-scoped draft key only if its stored value still matches `sent`. */
export function clearStoredIfMatches(storageKey: string | undefined, sent: string): void {
  if (!storageKey) return
  if (readStored(storageKey) !== kept(sent)) return
  writeStored(storageKey, "")
}

/** Reads the persisted draft for `field` under the current (or explicit) signed-in reader. */
export function readKeptText(field: string, opts?: KeptTextOptions): string {
  return readStored(resolveKeptKey(field, useLiveStore.getState(), opts))
}

/** Writes or clears the persisted draft for `field` under the current (or explicit) signed-in reader. */
export function writeKeptText(field: string, text: string, opts?: KeptTextOptions): void {
  writeStored(resolveKeptKey(field, useLiveStore.getState(), opts), text)
}

/** Clears the persisted draft for `field` under the current (or explicit) signed-in reader. */
export function clearKeptText(field: string, opts?: KeptTextOptions): void {
  writeStored(resolveKeptKey(field, useLiveStore.getState(), opts), "")
}

/** Whether something half written waits there for the current (or explicit) signed-in reader. */
export const hasText = (field: string, opts?: KeptTextOptions) =>
  !!readStored(resolveKeptKey(field, useLiveStore.getState(), opts)).trim()

/** Reactive hook returning `[text, setText, storageKey]` scoped to the active signed-in reader. */
export function useKeptTextState(
  field: string,
  opts?: KeptTextOptions,
): [string, (text: string, sent?: string) => void, string | undefined] {
  const currentReader = useLiveStore(s => activeReaderOf(s, opts))
  const detectedProjectId = useLiveStore(s => targetProjectId(field, s.quest, opts))
  const hadProjectRef = useRef<{ reader: string; field: string; projectId: string } | undefined>(undefined)

  const matchedTracked =
    hadProjectRef.current &&
    hadProjectRef.current.reader === currentReader &&
    hadProjectRef.current.field === field
      ? hadProjectRef.current.projectId
      : undefined
  const trackedProjectId = detectedProjectId ?? matchedTracked
  const hasTrackedProject = useLiveStore(s => !!(trackedProjectId && s.projectById.has(trackedProjectId)))

  useEffect(() => {
    if (currentReader && detectedProjectId && !opts?.project && hasTrackedProject) {
      hadProjectRef.current = { reader: currentReader, field, projectId: detectedProjectId }
    } else if (
      hadProjectRef.current &&
      (hadProjectRef.current.reader !== currentReader || hadProjectRef.current.field !== field)
    ) {
      hadProjectRef.current = undefined
    }
  }, [currentReader, detectedProjectId, field, opts?.project, hasTrackedProject])

  const knownProjectId = matchedTracked
  const storageKey = useLiveStore(s => resolveKeptKey(field, s, opts, knownProjectId))

  // Track both the storage key and the logical identity (reader + field) so anonymous edits
  // (where storageKey is undefined) reset immediately when signing in or switching fields.
  const scopeId = `${storageKey ?? ""}\0${currentReader ?? ""}\0${field}`
  const [state, setState] = useState<{ scopeId: string; text: string }>(() => ({
    scopeId,
    text: readStored(storageKey),
  }))

  const activeRef = useRef({ scopeId, storageKey })
  activeRef.current = { scopeId, storageKey }

  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  // Synchronously resolve text on render so an account switch or revocation never flashes the previous reader's draft.
  const text = state.scopeId === scopeId ? state.text : readStored(storageKey)

  useEffect(() => {
    setState(cur => (cur.scopeId === scopeId ? cur : { scopeId, text: readStored(storageKey) }))
  }, [scopeId, storageKey])

  const put = useCallback((next: string, sent?: string) => {
    // Reject stale callbacks from an earlier account, revoked session, or different field.
    if (activeRef.current.scopeId !== scopeId || activeRef.current.storageKey !== storageKey) {
      if (sent !== undefined && !next.trim() && storageKey) {
        clearStoredIfMatches(storageKey, sent)
      }
      return
    }
    if (!mountedRef.current) {
      if (sent !== undefined && !next.trim() && storageKey) {
        clearStoredIfMatches(storageKey, sent)
      }
      return
    }
    // A panel may have reopened with a new draft before the old save finishes.
    setState(current => {
      const base = current.scopeId === scopeId ? current.text : readStored(storageKey)
      if (sent !== undefined && base !== sent) return current
      return { scopeId, text: next }
    })
    if (!storageKey) return
    if (sent !== undefined && readStored(storageKey) !== kept(sent)) return
    writeStored(storageKey, next)
  }, [scopeId, storageKey])

  return [text, put, storageKey]
}

/** Like `useState("")`, but kept on this device per signed-in reader until it is sent or emptied. A key is never kept. */
export function useKeptText(field: string, opts?: KeptTextOptions): [string, (text: string, sent?: string) => void] {
  const [text, put] = useKeptTextState(field, opts)
  return [text, put]
}
