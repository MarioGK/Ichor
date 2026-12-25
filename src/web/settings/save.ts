/** Honest saving for settings: pure state machine + localStorage verifier + React hook `useSave`. */
import { useCallback, useEffect, useRef, useState } from "react"

export const SAVED_MS = 2_000
export const NUMBER_DELAY_MS = 500

export type SaveKind = "text" | "choice" | "number" | "time"

export type SaveOutcome =
  | { ok: true }
  | { ok: false; why: string }
  | { ok: true; local: "stored" | "session" }

export type SaveStatus =
  | "idle"
  | "saving"
  | "saved"
  | "saved-device"
  | "session-only"
  | "error"

export type SaveState<T> = {
  /** Latest value confirmed by Ichor or local storage. */
  server: T
  /** Value shown in the control right now. */
  draft: T
  /** True while text/number/time has unsaved edits in `draft`. */
  dirty: boolean
  status: SaveStatus
  /** Plain human status text for the UI. */
  label: string
  /** Refusal or failure reason when status === "error". */
  why: string
  /** Monotonic sequence counter; older answers never overwrite newer edits or saves. */
  seq: number
  /** Active in-flight save, if any. */
  sending?: { seq: number; value: T; revertOnFail: boolean }
  /** Last failed save so `retry()` can try sending it again. */
  failed?: { value: T; revertOnFail: boolean }
}

export type SaveEvent<T> =
  | { type: "edit"; value: T; kind: SaveKind }
  | { type: "commit"; kind: SaveKind; force?: boolean }
  | { type: "debounce-fire"; kind: SaveKind }
  | { type: "save-now"; value: T; revertOnFail?: boolean }
  | { type: "retry" }
  | { type: "reset-draft" }
  | { type: "sync"; value: T; kind: SaveKind }
  | { type: "result"; seq: number; outcome: SaveOutcome }
  | { type: "saved-expired"; seq: number }

export type SaveEffect<T> =
  | { type: "send"; seq: number; value: T }
  | { type: "schedule-debounce" }
  | { type: "cancel-debounce" }
  | { type: "schedule-saved-clear"; seq: number }
  | { type: "cancel-saved-clear" }

/** Deep structural equality for primitives, arrays and plain objects. */
export function same(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) {
      if (!same(a[i], b[i])) return false
    }
    return true
  }
  const ao = a as Record<string, unknown>
  const bo = b as Record<string, unknown>
  const aKeys = Object.keys(ao).filter(k => ao[k] !== undefined)
  const bKeys = Object.keys(bo).filter(k => bo[k] !== undefined)
  if (aKeys.length !== bKeys.length) return false
  for (const k of aKeys) {
    if (!Object.hasOwn(bo, k) || !same(ao[k], bo[k])) return false
  }
  return true
}

/** Whether `value` differs from `usual` (false when `usual` is undefined). */
export function isChanged<T>(value: T, usual: T | undefined): boolean {
  return usual !== undefined && !same(value, usual)
}

export function createSaveState<T>(value: T): SaveState<T> {
  return {
    server: value,
    draft: value,
    dirty: false,
    status: "idle",
    label: "",
    why: "",
    seq: 0,
  }
}

function startSend<T>(
  state: SaveState<T>,
  value: T,
  revertOnFail: boolean,
): { state: SaveState<T>; effects: SaveEffect<T>[] } {
  const seq = state.seq + 1
  return {
    state: {
      ...state,
      draft: value,
      dirty: false,
      status: "saving",
      label: "Saving...",
      why: "",
      seq,
      sending: { seq, value, revertOnFail },
      failed: undefined,
    },
    effects: [
      { type: "cancel-debounce" },
      { type: "cancel-saved-clear" },
      { type: "send", seq, value },
    ],
  }
}

/** Pure transition function for honest saving. Testable without React or a browser. */
export function reduceSave<T>(
  state: SaveState<T>,
  event: SaveEvent<T>,
): { state: SaveState<T>; effects: SaveEffect<T>[] } {
  switch (event.type) {
    case "edit": {
      if (event.kind === "choice") {
        if (same(event.value, state.server) && state.status !== "saving" && !state.failed) {
          return {
            state: {
              ...state,
              draft: event.value,
              dirty: false,
              why: "",
              failed: undefined,
            },
            effects: [],
          }
        }
        return startSend(state, event.value, true)
      }

      // Text, number, or time: buffer locally without sending on every key.
      if (same(event.value, state.draft) && state.dirty) {
        return { state, effects: [] }
      }
      // Bumping seq invalidates any older in-flight answer so it can never say "Saved" for this newer edit.
      const seq = state.sending ? state.seq + 1 : state.seq
      const next: SaveState<T> = {
        ...state,
        draft: event.value,
        dirty: true,
        status: state.status === "session-only" ? "session-only" : "idle",
        label: state.status === "session-only" ? state.label : "",
        why: "",
        seq,
        sending: undefined,
        failed: undefined,
      }
      const effects: SaveEffect<T>[] = [{ type: "cancel-saved-clear" }]
      if (event.kind === "number" || event.kind === "time") {
        effects.push({ type: "schedule-debounce" })
      }
      return { state: next, effects }
    }

    case "debounce-fire": {
      if (!state.dirty) return { state, effects: [] }
      if (same(state.draft, state.server) && !state.failed) {
        return {
          state: { ...state, dirty: false },
          effects: [],
        }
      }
      return startSend(state, state.draft, false)
    }

    case "commit": {
      if (event.kind === "choice") return { state, effects: [] }
      if (!state.dirty && !(event.force && state.failed)) {
        return { state, effects: [{ type: "cancel-debounce" }] }
      }
      if (same(state.draft, state.server) && !state.failed) {
        return {
          state: { ...state, dirty: false, status: "idle", label: "", why: "" },
          effects: [{ type: "cancel-debounce" }],
        }
      }
      return startSend(state, state.draft, false)
    }

    case "save-now": {
      const revertOnFail = Boolean(event.revertOnFail)
      if (same(event.value, state.server) && same(event.value, state.draft) && !state.dirty && state.status !== "saving" && !state.failed) {
        return { state, effects: [{ type: "cancel-debounce" }] }
      }
      return startSend(state, event.value, revertOnFail)
    }

    case "retry": {
      const target = state.failed
        ? state.failed
        : !same(state.draft, state.server)
          ? { value: state.draft, revertOnFail: false }
          : undefined
      if (!target) return { state, effects: [] }
      return startSend(state, target.value, target.revertOnFail)
    }

    case "reset-draft": {
      const seq = state.sending ? state.seq + 1 : state.seq
      return {
        state: {
          ...state,
          draft: state.server,
          dirty: false,
          status: "idle",
          label: "",
          why: "",
          seq,
          sending: undefined,
          failed: undefined,
        },
        effects: [{ type: "cancel-debounce" }, { type: "cancel-saved-clear" }],
      }
    }

    case "sync": {
      if (same(event.value, state.server)) return { state, effects: [] }
      // For text/number/time, never overwrite what the user typed while editing, saving or not saved.
      const keepDraft =
        event.kind !== "choice" &&
        (state.dirty || state.status === "saving" || state.status === "error")
      // For choice while saving, keep optimistic draft until the save settles (reverts to latest `server` on fail).
      const keepChoiceInFlight = event.kind === "choice" && state.status === "saving"
      return {
        state: {
          ...state,
          server: event.value,
          draft: keepDraft || keepChoiceInFlight ? state.draft : event.value,
        },
        effects: [],
      }
    }

    case "result": {
      // Ignore stale answers from superseded saves or after newer edits.
      if (!state.sending || event.seq !== state.seq || state.sending.seq !== event.seq) {
        return { state, effects: [] }
      }
      const { value, revertOnFail } = state.sending
      if (event.outcome.ok) {
        if ("local" in event.outcome) {
          if (event.outcome.local === "stored") {
            return {
              state: {
                ...state,
                server: value,
                draft: value,
                dirty: false,
                status: "saved-device",
                label: "Saved on this device",
                why: "",
                sending: undefined,
                failed: undefined,
              },
              effects: [{ type: "schedule-saved-clear", seq: event.seq }],
            }
          }
          return {
            state: {
              ...state,
              server: value,
              draft: value,
              dirty: false,
              status: "session-only",
              label: "Kept only until you close this page",
              why: "",
              sending: undefined,
              failed: undefined,
            },
            effects: [{ type: "cancel-saved-clear" }],
          }
        }
        return {
          state: {
            ...state,
            server: value,
            draft: value,
            dirty: false,
            status: "saved",
            label: "Saved",
            why: "",
            sending: undefined,
            failed: undefined,
          },
          effects: [{ type: "schedule-saved-clear", seq: event.seq }],
        }
      }

      // Refused, offline, or timed out.
      return {
        state: {
          ...state,
          // Choices and switches revert to what Ichor has; typed values stay so nothing is lost.
          draft: revertOnFail ? state.server : value,
          dirty: false,
          status: "error",
          label: "Not saved",
          why: event.outcome.why || "Could not save that change.",
          sending: undefined,
          failed: { value, revertOnFail },
        },
        effects: [{ type: "cancel-saved-clear" }],
      }
    }

    case "saved-expired": {
      if (state.seq !== event.seq) return { state, effects: [] }
      if (state.status !== "saved" && state.status !== "saved-device") return { state, effects: [] }
      return {
        state: { ...state, status: "idle", label: "" },
        effects: [],
      }
    }
  }
}

// --- Honest localStorage persistence helpers ---

export type StorageLike = Pick<Storage, "getItem" | "setItem" | "removeItem">

/** Reads back `key` from storage and confirms it matches `expected`. */
export function verifyLocal<T>(
  key: string,
  expected: T,
  read: (raw: string | null) => T = raw => (raw === null ? undefined : JSON.parse(raw)) as T,
  storage?: StorageLike,
): SaveOutcome {
  try {
    const store = storage ?? (typeof localStorage !== "undefined" ? localStorage : undefined)
    if (!store) return { ok: true, local: "session" }
    const back = store.getItem(key)
    if (back === null) return { ok: true, local: "session" }
    return same(read(back), expected) ? { ok: true, local: "stored" } : { ok: true, local: "session" }
  } catch {
    return { ok: true, local: "session" }
  }
}

/** Builds a `send` function for device-local settings: says "Saved on this device" only when read-back matches. */
export function localStore<T>(
  key: string,
  opts: {
    storage?: StorageLike
    write?: (value: T) => string
    read?: (raw: string | null) => T
  } = {},
): (value: T) => SaveOutcome {
  const write = opts.write ?? ((v: T) => JSON.stringify(v))
  const read = opts.read ?? ((raw: string | null) => (raw === null ? undefined : JSON.parse(raw)) as T)
  return (value: T): SaveOutcome => {
    try {
      const store = opts.storage ?? (typeof localStorage !== "undefined" ? localStorage : undefined)
      if (!store) return { ok: true, local: "session" }
      store.setItem(key, write(value))
      return verifyLocal(key, value, read, store)
    } catch {
      return { ok: true, local: "session" }
    }
  }
}

// --- React hook ---

export type UseSaveOptions<T> = {
  value: T
  usual?: T
  kind?: SaveKind
  delayMs?: number
  savedMs?: number
  send: (value: T) => SaveOutcome | Promise<SaveOutcome>
}

export type UseSaveResult<T> = {
  value: T
  savedValue: T
  status: SaveStatus
  label: string
  why: string
  saving: boolean
  changed: boolean
  canRetry: boolean
  set: (next: T) => void
  commit: (force?: boolean) => void
  save: (next: T) => void
  retry: () => void
  reset: () => void
  back: () => void
}

export function useSave<T>({
  value,
  usual,
  kind: rawKind,
  delayMs = NUMBER_DELAY_MS,
  savedMs = SAVED_MS,
  send,
}: UseSaveOptions<T>): UseSaveResult<T> {
  const kind: SaveKind = rawKind ?? (typeof value === "boolean" ? "choice" : "text")
  const [state, setState] = useState<SaveState<T>>(() => createSaveState(value))
  const stateRef = useRef(state)
  stateRef.current = state

  const sendRef = useRef(send)
  sendRef.current = send
  const kindRef = useRef(kind)
  kindRef.current = kind
  const delayRef = useRef(delayMs)
  delayRef.current = delayMs
  const savedMsRef = useRef(savedMs)
  savedMsRef.current = savedMs

  const debounceTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const savedTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const mounted = useRef(true)

  const dispatch = useCallback((event: SaveEvent<T>) => {
    const { state: next, effects } = reduceSave(stateRef.current, event)
    stateRef.current = next
    if (mounted.current) setState(next)

    for (const fx of effects) {
      if (fx.type === "cancel-debounce") {
        clearTimeout(debounceTimer.current)
        debounceTimer.current = undefined
      } else if (fx.type === "schedule-debounce") {
        clearTimeout(debounceTimer.current)
        debounceTimer.current = setTimeout(() => {
          debounceTimer.current = undefined
          if (mounted.current) dispatch({ type: "debounce-fire", kind: kindRef.current })
        }, delayRef.current)
      } else if (fx.type === "cancel-saved-clear") {
        clearTimeout(savedTimer.current)
        savedTimer.current = undefined
      } else if (fx.type === "schedule-saved-clear") {
        clearTimeout(savedTimer.current)
        savedTimer.current = setTimeout(() => {
          savedTimer.current = undefined
          if (mounted.current) dispatch({ type: "saved-expired", seq: fx.seq })
        }, savedMsRef.current)
      } else if (fx.type === "send") {
        const { seq, value: payload } = fx
        void Promise.resolve()
          .then(() => sendRef.current(payload))
          .catch((e: unknown): SaveOutcome => ({
            ok: false,
            why: e instanceof Error && e.message ? e.message : "Could not save that change.",
          }))
          .then(outcome => {
            if (mounted.current) dispatch({ type: "result", seq, outcome })
          })
      }
    }
  }, [])

  useEffect(() => {
    dispatch({ type: "sync", value, kind })
  }, [value, kind, dispatch])

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      clearTimeout(debounceTimer.current)
      clearTimeout(savedTimer.current)
    }
  }, [])

  const set = useCallback((next: T) => {
    dispatch({ type: "edit", value: next, kind: kindRef.current })
  }, [dispatch])

  const commit = useCallback((force = false) => {
    dispatch({ type: "commit", kind: kindRef.current, force })
  }, [dispatch])

  const save = useCallback((next: T) => {
    dispatch({ type: "save-now", value: next, revertOnFail: kindRef.current === "choice" })
  }, [dispatch])

  const retry = useCallback(() => {
    dispatch({ type: "retry" })
  }, [dispatch])

  const reset = useCallback(() => {
    dispatch({ type: "reset-draft" })
  }, [dispatch])

  const back = useCallback(() => {
    if (usual === undefined) return
    dispatch({ type: "save-now", value: usual, revertOnFail: kindRef.current === "choice" })
  }, [usual, dispatch])

  return {
    value: state.draft,
    savedValue: state.server,
    status: state.status,
    label: state.label,
    why: state.why,
    saving: state.status === "saving",
    changed: isChanged(state.draft, usual),
    canRetry: state.status === "error" && Boolean(state.failed),
    set,
    commit,
    save,
    retry,
    reset,
    back,
  }
}
