/** Pure save controller and React hook for quest deadline edits (mirrors inbox-priority-save.ts). */
import { useLayoutEffect, useReducer, useState } from "react"
import { change } from "../../live.ts"

export type QuestDeadlineValue = { at: number; zone: string }

export type DeadlineSaveSnapshot = {
  pending: boolean
  pendingAction?: "save" | "clear"
  error?: string
  conflict: boolean
}

type PendingRequest = {
  action: "save" | "clear"
  target: QuestDeadlineValue | null
  expectedRev: number
  cancelWait?: () => void
}

const OFFLINE_ERROR = "No connection. Reconnect and try again."
const CONFLICT_ERROR = "This deadline changed elsewhere. Review the latest deadline before saving."
const UNCONFIRMED_ERROR = "Deadline not confirmed. Try again."

function waitForLive(expire: () => void) {
  const timer = setTimeout(expire, 8_000)
  return () => clearTimeout(timer)
}

export function sameDeadline(a?: QuestDeadlineValue | null, b?: QuestDeadlineValue | null): boolean {
  if (!a && !b) return true
  if (!a || !b) return false
  return a.at === b.at && a.zone === b.zone
}

function isConflictReply(why: string): boolean {
  return /changed|newer|revision|conflict|stale|out of date|mismatch|already updated/i.test(why)
}

export function questDeadlineSave(
  questId: string,
  deadline: QuestDeadlineValue | undefined,
  rev: number,
  connected: boolean,
  redraw: () => void,
  onConfirmed: () => void,
  send: typeof change = change,
  wait = waitForLive,
) {
  let request: PendingRequest | undefined
  let error: string | undefined
  let conflict = false

  function finish(current: PendingRequest, nextError?: string, nextConflict = false, confirmed = false) {
    if (request !== current) return
    current.cancelWait?.()
    request = undefined
    error = nextError
    conflict = nextConflict
    if (confirmed) onConfirmed()
    redraw()
  }

  async function run(current: PendingRequest) {
    try {
      const answer = await send("quest.deadline", {
        id: questId,
        expectedRev: current.expectedRev,
        deadline: current.target,
      })
      if (request !== current) return
      if (!answer.ok) {
        const stale = rev !== current.expectedRev || isConflictReply(answer.why)
        return finish(current, stale ? (answer.why || CONFLICT_ERROR) : answer.why, stale, false)
      }
      if (sameDeadline(deadline, current.target) && rev > current.expectedRev) {
        return finish(current, undefined, false, true)
      }
      // `change` bounds the reply wait; the live quest document can arrive separately.
      current.cancelWait = wait(() => finish(current, UNCONFIRMED_ERROR, false, false))
    } catch {
      finish(current, "Could not save deadline. Try again.", false, false)
    }
  }

  function submit(expectedRev: number, target: QuestDeadlineValue | null): boolean {
    if (request) return false
    error = undefined
    conflict = false
    if (!connected) {
      error = OFFLINE_ERROR
      redraw()
      return false
    }
    if (rev !== expectedRev) {
      error = CONFLICT_ERROR
      conflict = true
      redraw()
      return false
    }
    const current: PendingRequest = {
      action: target === null ? "clear" : "save",
      target,
      expectedRev,
    }
    request = current
    redraw()
    void run(current)
    return true
  }

  function sync(nextQuestId: string, nextDeadline: QuestDeadlineValue | undefined, nextRev: number, online: boolean) {
    if (nextQuestId !== questId) {
      request?.cancelWait?.()
      request = undefined
      questId = nextQuestId
      deadline = nextDeadline
      rev = nextRev
      connected = online
      error = undefined
      conflict = false
      redraw()
      return
    }
    deadline = nextDeadline
    rev = nextRev
    connected = online
    if (!request) return
    if (!online) {
      finish(request, OFFLINE_ERROR, false, false)
      return
    }
    if (request.cancelWait) {
      if (sameDeadline(nextDeadline, request.target) && nextRev >= request.expectedRev) {
        finish(request, undefined, false, true)
      } else if (nextRev > request.expectedRev) {
        finish(request, CONFLICT_ERROR, true, false)
      }
    }
  }

  function clearError() {
    if (!error && !conflict) return
    error = undefined
    conflict = false
    redraw()
  }

  function dispose() {
    request?.cancelWait?.()
    request = undefined
  }

  return {
    submit,
    sync,
    clearError,
    dispose,
    snapshot: (): DeadlineSaveSnapshot => ({
      pending: !!request,
      pendingAction: request?.action,
      error,
      conflict,
    }),
  }
}

export function useQuestDeadlineSave(
  questId: string,
  deadline: QuestDeadlineValue | undefined,
  rev: number,
  connected: boolean,
  onConfirmed: () => void,
): DeadlineSaveSnapshot & {
  save: (expectedRev: number, target: QuestDeadlineValue) => boolean
  clear: (expectedRev: number) => boolean
  clearError: () => void
} {
  const [, redraw] = useReducer(n => n + 1, 0)
  const [controller] = useState(() =>
    questDeadlineSave(questId, deadline, rev, connected, redraw, onConfirmed),
  )
  useLayoutEffect(() => {
    controller.sync(questId, deadline, rev, connected)
  }, [controller, questId, deadline, rev, connected])
  useLayoutEffect(() => controller.dispose, [controller])
  return {
    ...controller.snapshot(),
    save: (expectedRev, target) => controller.submit(expectedRev, target),
    clear: expectedRev => controller.submit(expectedRev, null),
    clearError: controller.clearError,
  }
}
