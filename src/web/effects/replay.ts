import { destinationMoment, latestResult } from "./replay-result.ts"
import type { MomentDetail } from "./types.ts"

const GAP = 700

// Keep a private copy even if the stage changes a launch argument during a failed attempt.
function snapshot(detail: MomentDetail): MomentDetail {
  return {
    ...detail,
    ...(detail.questIds && { questIds: [...detail.questIds] }),
    ...(detail.impact && { impact: { ...detail.impact } }),
  }
}

export function createReplay(
  start: (detail: MomentDetail) => boolean,
  ready: () => boolean,
  // A delivery may already have been seen elsewhere.
  obsolete: (detail: MomentDetail) => boolean = () => false,
  resolve: (detail: MomentDetail, missed: boolean) => MomentDetail | undefined = m => m,
) {
  const queue: { detail: MomentDetail; missed: boolean }[] = []
  function append(detail: MomentDetail, missed: boolean) {
    // A live transition can supersede an unstarted result. Subsequent live
    // occurrences keep their own places, even with identical wording.
    const slot = detail.questId
      ? queue.find(row => row.missed && row.detail.questId === detail.questId &&
          (missed || destinationMoment(detail) || (row.detail.reaction === "arrival" && detail.reaction))) : undefined
    if (slot) {
      slot.detail = latestResult(slot.detail, detail)
      slot.missed = missed
    } else queue.push({ detail, missed })
  }
  let paused = true, starting = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let next = 0

  function wake(delay: number) {
    timer = setTimeout(() => {
      timer = undefined
      pump()
    }, Math.ceil(delay))
  }

  function pump() {
    if (paused || starting || timer !== undefined || !queue.length || !ready()) return
    const delay = next - performance.now()
    if (delay > 0) return wake(delay)
    let detail: MomentDetail | undefined
    while (queue.length) {
      const head = queue[0]!
      detail = resolve(snapshot(head.detail), head.missed)
      if (detail && !obsolete(detail)) break
      queue.shift()
    }
    if (!queue.length || !detail) return
    starting = true
    try {
      // Space launches from their actual start. Synchronous layout and the first
      // painted frame are part of this slot, including after a late wake-up.
      const launched = performance.now()
      if (!start(detail)) {
        if (!paused && ready()) wake(50)
        return
      }
      queue.shift()
      next = launched + GAP
    } finally {
      starting = false
    }
    pump()
  }

  return {
    push(detail: MomentDetail, missed = paused) {
      append(snapshot(detail), missed)
      pump()
    },
    resume() {
      paused = false
      pump()
    },
    pause() {
      if (!paused) for (const row of queue.splice(0)) append(row.detail, true)
      paused = true
      clearTimeout(timer)
      timer = undefined
    },
    pending: () => queue.length,
  }
}
