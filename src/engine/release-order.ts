/** Persist the turn independently of the proof timeline. A Git failure
 * before the workshop opens must let the next eligible batch proceed. */
import type { Kept } from "./kept.ts"
import { candidateCooling, pressureCooling } from "./candidate-backoff.ts"

const FAST_LANE_MS = 5 * 60_000

/** Age the current workshop wait, never the whole quest or an owner pause. */
export function overdueWorkshop(q: Kept, now: number) {
  const w = q.wait
  return w?.cause === "room" && !w.owner && now - w.at >= FAST_LANE_MS ? w.at : now
}

const requested = (q: Kept) => q.events?.findLast(e => e.what === "pushing")?.at ?? q.at

/** Merge dates describe the actual request, in UTC, across worker clocks.
 * Git still fetches, merges and resolves every input on each attempt. */
export function releaseDate(group: readonly Kept[]) {
  if (!group.length || !group.every(q => q.state === "pushing")) return
  const stamp = Math.floor(Math.max(...group.map(requested)) / 1000)
  if (Number.isSafeInteger(stamp) && stamp >= 1_000_000_000 && stamp < 10_000_000_000) return stamp + " +0000"
}

const key = (q: Kept) => JSON.stringify([q.n, q.commit, q.passed, q.reviewTask, requested(q), !!q.small, !!q.alone])
const cohort = (group: readonly Kept[]) => group.map(key).join("\n")

export function lastAttempt(q: Kept) {
  return q.releaseTurn?.key === key(q) ? q.releaseTurn : undefined
}

/** Only the first turn can collect peers, and no later arrival or restart extends it. */
export function collectingRelease(ready: readonly Kept[], windowMs: number, now = Date.now()) {
  return ready.length > 0 && ready.every(q => {
    if (!q.commit || q.small || q.alone || /^urgent\b/i.test(q.title) || lastAttempt(q)) return false
    const age = now - requested(q)
    return age >= 0 && age < windowMs
  })
}

export function releaseAttempts(ready: readonly Kept[], group: readonly Kept[]) {
  const batch = cohort(group)
  const at = ready.reduce((time, q) => Math.max(time, (lastAttempt(q)?.at ?? 0) + 1), Date.now())
  return group.map(q => {
    const turn = lastAttempt(q)
    return { key: key(q), batch, at, errors: turn?.batch === batch ? turn.errors : undefined }
  })
}

function lastTurn(q: Kept) {
  const requestedAt = requested(q)
  const started = q.events?.findLast(e => e.what === "step" && e.step === "test" && e.at >= requestedAt)
  return Math.max(started?.at ?? requestedAt, lastAttempt(q)?.at ?? 0)
}

/** Keep batch membership stable while other batches get a turn. Rotating
 * individual members would force a different Git merge on every retry. */
export function releaseGroup(ready: readonly Kept[], multi: (q: Kept) => boolean, limit: number, now = Date.now()) {
  const batches: Kept[][] = []
  let small: Kept[] = [], regular: Kept[] = []
  const ordered = [...ready].sort((a, b) => a.n - b.n)
  const saved = new Map<string, Kept[]>(), held = new Set<Kept>()
  for (const q of ordered) {
    const turn = lastAttempt(q)
    if ((turn?.until && turn.until > now) || candidateCooling(q, now) || pressureCooling(q, now)) { held.add(q); continue }
    if (q.alone || multi(q)) { batches.push([q]); held.add(q); continue }
    if (!turn) continue
    const parts = saved.get(turn.batch) ?? []
    parts.push(q)
    saved.set(turn.batch, parts)
  }
  // A new arrival, pause or unrelated isolation must not reshuffle a
  // previously attempted group. A changed member invalidates that group.
  for (const [batch, group] of saved) if (group.length <= limit && cohort(group) === batch) {
    batches.push(group)
    for (const q of group) held.add(q)
  }
  for (const q of ordered) {
    if (held.has(q)) continue
    if (q.small) {
      if (!small.length || small.length >= limit) batches.push(small = [])
      small.push(q)
    } else {
      if (!regular.length || regular.length >= limit) batches.push(regular = [])
      regular.push(q)
    }
  }
  const ranked = batches.map(group => {
    const last = Math.min(...group.map(lastTurn))
    const rank = now - last >= FAST_LANE_MS ? 0 : group[0]!.small ? 1 : 2
    return { group, last, rank }
  })
  ranked.sort((a, b) => a.rank - b.rank || a.last - b.last || a.group[0]!.n - b.group[0]!.n)
  return ranked[0]?.group ?? []
}
