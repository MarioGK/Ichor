import { useCallback, useEffect, useRef, useState } from "react"
import { hide } from "../secret.ts"
import type { Project, Quest, User } from "../types.ts"
import { useLiveStore, type LiveStore } from "./live.ts"

export type KeptTextOptions = {
  reader?: string
  role?: User["role"]
  project?: Project
  projectId?: string
  disabled?: boolean
}

const kept = (text: string) => hide(text).slice(0, 20_000)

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

export function clearStoredIfMatches(storageKey: string | undefined, sent: string): void {
  if (!storageKey) return
  if (readStored(storageKey) !== kept(sent)) return
  writeStored(storageKey, "")
}

export function readKeptText(field: string, opts?: KeptTextOptions): string {
  return readStored(resolveKeptKey(field, useLiveStore.getState(), opts))
}

export function writeKeptText(field: string, text: string, opts?: KeptTextOptions): void {
  writeStored(resolveKeptKey(field, useLiveStore.getState(), opts), text)
}

export function clearKeptText(field: string, opts?: KeptTextOptions): void {
  writeStored(resolveKeptKey(field, useLiveStore.getState(), opts), "")
}

export const hasText = (field: string, opts?: KeptTextOptions) =>
  !!readStored(resolveKeptKey(field, useLiveStore.getState(), opts)).trim()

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

  const text = state.scopeId === scopeId ? state.text : readStored(storageKey)

  useEffect(() => {
    setState(cur => (cur.scopeId === scopeId ? cur : { scopeId, text: readStored(storageKey) }))
  }, [scopeId, storageKey])

  const put = useCallback((next: string, sent?: string) => {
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

export function useKeptText(field: string, opts?: KeptTextOptions): [string, (text: string, sent?: string) => void] {
  const [text, put] = useKeptTextState(field, opts)
  return [text, put]
}
