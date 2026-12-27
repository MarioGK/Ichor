import { TRIES, type Kept } from "./kept.ts"
import { move, withThread, type Event } from "./record.ts"
import { stuck } from "./say.ts"
import { maybeOpenTwiceCase } from "../stuck.ts"
import type { Run } from "../types.ts"

/** One attempt is one independent review thread, including its single correction. */
export function flashStop(q: Kept) {
  const saved = q.flashFailures
  return saved && saved.commit === q.commit ? saved.stop : undefined
}

export function failedFlash(q: Kept, r: Run, image: boolean, what: string, noVerdictFor?: string) {
  const prior = q.flashFailures?.commit === q.commit ? q.flashFailures : undefined
  const count = (prior?.count ?? (q.flashFailures ? 0 : q.tries ?? 0)) + 1
  const images = (prior?.images ?? 0) + Number(image)
  const why = image
    ? "DeepSeek Flash rejected input_image. Angel tools must return text only. Save screenshots by path."
    : what
  const stop = images >= 2 || count >= TRIES
    ? `${why} Stopped after ${count} Flash reviews of this commit. Check the review threads and fix the cause before choosing Try again.`
    : undefined
  const lost: Event = { what: "lost", who: "judge", server: r.server, model: r.model, cause: "answer", why, noVerdictFor }
  const change = {
    flashFailures: { commit: q.commit, count, images, stop },
    threads: withThread(q, r.thread),
    tries: count,
    ...(r.went?.some(w => w.way === "sound") && { soundFailed: { ...q.soundFailed, judge: true } }),
  }
  if (stop) return stuck(q, stop, "answer", { ...change, judge: r }, lost)
  const saved = move(q, { ...change, judge: undefined, why }, lost)
  if (saved) maybeOpenTwiceCase(saved.id, { step: "judge", run: r })
}
