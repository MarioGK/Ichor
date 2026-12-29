import { useLayoutEffect, useReducer, useState } from "react"
import type { InboxSnooze } from "../../inbox-snooze.ts"
import type { Need } from "../../needs.ts"
import { change, type Answer } from "../live.ts"

export type SnoozeValue = number | null | { kind: "quest"; questId: string }

type Desired = {
  person: string
  project: string
  key: string
  at: number
  trigger: InboxSnooze["trigger"] | null
}
type Request = Desired & { acked: boolean; cancelWait?: () => void }
type Snapshot = { pending: boolean; error?: string }

const OFFLINE = "No connection. Reconnect and try again."
const NO_ACCOUNT = "This account is unavailable. Refresh and try again."
const UNAVAILABLE = "This question is unavailable."
const FUTURE = "Choose a future time."
const NO_ANSWER = "Ichor did not confirm the reminder. Try again."
const NOT_CONFIRMED = "Reminder not confirmed. Try again."
const FAILED = "Could not save reminder. Try again."
const MAX_EPOCH = 8_640_000_000_000_000

function waitForLive(expire: () => void) {
  const timer = setTimeout(expire, 8_000)
  return () => clearTimeout(timer)
}

function matches(records: readonly InboxSnooze[] | undefined, target: Desired): boolean {
  const sameTarget = (r: InboxSnooze) =>
    r.project === target.project && r.key === target.key && r.at === target.at
  const { trigger } = target
  if (trigger === null) return !records?.some(sameTarget)
  return !!records?.some(r => sameTarget(r) &&
    (trigger.kind === "time"
      ? r.trigger.kind === "time" && r.trigger.until === trigger.until
      : r.trigger.kind === "quest" && r.trigger.questId === trigger.questId))
}

function refusal(answer: Extract<Answer, { ok: false }>): string {
  if (answer.why === "No connection.") return OFFLINE
  if (answer.why === "Ichor does not answer.") return NO_ANSWER
  return answer.why || (answer.offline ? OFFLINE : FAILED)
}

export function inboxSnoozeSave(
  initialPerson: string | undefined, initialRecords: readonly InboxSnooze[] | undefined, initialConnected: boolean,
  redraw: () => void, send: typeof change = change, wait = waitForLive, now = Date.now,
) {
  let person = initialPerson
  let records = initialRecords
  let connected = initialConnected
  let active: Request | undefined
  let error: string | undefined
  let last: Desired | undefined
  let disposed = false
  let reportedPending = false
  let reportedError: string | undefined

  function publish() {
    const pending = active !== undefined
    if (pending === reportedPending && error === reportedError) return
    reportedPending = pending
    reportedError = error
    if (!disposed) redraw()
  }

  function stopWait(request: Request) {
    const cancel = request.cancelWait
    request.cancelWait = undefined
    cancel?.()
  }

  function finish(request: Request, reason?: string) {
    if (active !== request) return
    stopWait(request)
    active = undefined
    error = reason
    publish()
  }

  function armWait(request: Request, reason: string) {
    stopWait(request)
    let cancel: (() => void) | undefined
    cancel = wait(() => {
      if (cancel) cancel()
      if (disposed || active !== request || request.cancelWait !== cancel) return
      request.cancelWait = undefined
      finish(request, reason)
    })
    if (disposed || active !== request) cancel?.()
    else if (cancel) request.cancelWait = cancel
  }

  async function submit(request: Request) {
    try {
      const answer = await send("inbox.snooze", {
        project: request.project,
        key: request.key,
        at: request.at,
        trigger: request.trigger,
      })
      if (disposed || active !== request || person !== request.person) return
      stopWait(request)
      if (!answer.ok) return finish(request, refusal(answer))
      request.acked = true
      if (matches(records, request)) return finish(request)
      // The acknowledgement and live user document can arrive in either order.
      armWait(request, NOT_CONFIRMED)
    } catch {
      if (disposed || active !== request || person !== request.person) return
      finish(request, FAILED)
    }
  }

  function save(need: Need, value: SnoozeValue) {
    if (disposed || active) return
    error = undefined
    last = undefined
    if (!person) {
      error = NO_ACCOUNT
      return publish()
    }
    if (!need.project || !need.key || !Number.isFinite(need.at)) {
      error = UNAVAILABLE
      return publish()
    }
    if (typeof value === "number" && (!Number.isInteger(value) || value <= now() || value > MAX_EPOCH)) {
      error = FUTURE
      return publish()
    }
    if (value !== null && typeof value !== "number" &&
      (value?.kind !== "quest" || typeof value.questId !== "string" || !value.questId.trim())) {
      error = "Choose a linked quest."
      return publish()
    }
    const desired: Desired = {
      person, project: need.project, key: need.key, at: need.at,
      trigger: value === null ? null : typeof value === "number"
        ? { kind: "time", until: value }
        : { kind: "quest", questId: value.questId },
    }
    last = desired
    if (matches(records, desired)) return publish()
    if (!connected) {
      error = OFFLINE
      return publish()
    }
    const request: Request = { ...desired, acked: false }
    active = request
    publish()
    armWait(request, NO_ANSWER)
    void submit(request)
  }

  function sync(nextPerson: string | undefined, nextRecords: readonly InboxSnooze[] | undefined, online: boolean) {
    // Strict-mode effects can clean up and mount again with the same controller.
    disposed = false
    const previous = records
    const changedPerson = nextPerson !== person
    person = nextPerson
    records = nextRecords
    connected = online
    if (changedPerson) {
      if (active) {
        stopWait(active)
        active = undefined
      }
      error = undefined
      last = undefined
      return publish()
    }
    if (active) {
      if (active.acked && matches(records, active)) return finish(active)
      if (!online) return finish(active, OFFLINE)
      return
    }
    if (error && last && matches(records, last) && !matches(previous, last)) {
      error = undefined
      publish()
    }
  }

  function dispose() {
    if (disposed) return
    disposed = true
    if (active) {
      stopWait(active)
      active = undefined
    }
    error = undefined
    last = undefined
    reportedPending = false
    reportedError = undefined
  }

  return {
    save,
    sync,
    dispose,
    snapshot: (): Snapshot => ({
      pending: active !== undefined,
      ...(error !== undefined && { error }),
    }),
  }
}

// Mount one instance per question control, outside the list renderer.
export function useInboxSnoozeSave(
  person: string | undefined, records: readonly InboxSnooze[] | undefined, connected: boolean,
): Snapshot & { save: (need: Need, value: SnoozeValue) => void } {
  const [, redraw] = useReducer(n => n + 1, 0)
  const [controller] = useState(() => inboxSnoozeSave(person, records, connected, redraw))
  useLayoutEffect(() => controller.sync(person, records, connected), [controller, person, records, connected])
  useLayoutEffect(() => controller.dispose, [controller])
  return { ...controller.snapshot(), save: controller.save }
}
