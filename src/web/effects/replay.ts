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
) {
  const queue: MomentDetail[] = []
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
    while (queue.length && obsolete(queue[0]!)) queue.shift()
    if (!queue.length) return
    starting = true
    try {
      if (!start(snapshot(queue[0]!))) {
        if (!paused && ready()) wake(50)
        return
      }
      queue.shift()
      next = performance.now() + GAP
    } finally {
      starting = false
    }
    pump()
  }

  return {
    push(detail: MomentDetail) {
      queue.push(snapshot(detail))
      pump()
    },
    resume() {
      paused = false
      pump()
    },
    pause() {
      paused = true
      clearTimeout(timer)
      timer = undefined
    },
    pending: () => queue.length,
  }
}
