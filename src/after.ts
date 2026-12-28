/**
 * After it is live: every required whole-project check of a repository runs once in the background against its delivered commit,
 * in declaration order and only while no quest waits for the workshop. Failures are reported privately. No engine here, only
 * what to run and to say.
 */
import type { AfterAttempt } from "./after-attempt.ts"
import { proveKey } from "./proof-scope.ts"
import type { Project, Prove } from "./types.ts"

export type AfterItem = {
  commit: string
  run: Prove
  at: number
}

export type After = {
  /** The version on the main branch that still has to be checked, or was. */
  commit: string
  run: Prove
  at: number
  state: "waits" | "ok" | "bad"
  /** Further checks waiting in order, for this version or a newer one that landed meanwhile. */
  pending?: AfterItem[]
  /** Whether an earlier check of the current commit already failed. */
  failed?: boolean
  /** This suite did not finish. Only the head can wait for a fresh owned run. Never store private logs here. */
  interrupted?: { at: number; server: string; code: number | null; started?: number }
  /** Legacy link to an existing repair. New checks never create quests. */
  quest?: number
  /** Durable worker ownership. Only a matching result can settle this head. */
  attempt?: AfterAttempt
  /** A quest requested cancellation of this attempt. */
  yielding?: boolean
  /** Transient workshop display, independent of ownership. */
  on?: { server: string; since: number }
}

/** Retry grace window for an interrupted head with no active owned attempt. */
export const INTERRUPTED_STALE_MS = 10 * 60_000

/** Drops older duplicate checks, keeping the latest item for each check key in order. */
function coalesceChecks(queue: AfterItem[], key: (what: Prove) => string): AfterItem[] {
  const last = new Map<string, number>()
  queue.forEach((item, i) => last.set(key(item.run), i))
  return queue.filter((item, i) => last.get(key(item.run)) === i)
}

function cleanRun(run: Prove): Prove {
  const { before: _b, files: _f, ...only } = run
  return only
}

/** What stands on the project once new work is on its main branch. */
export function afterLanding(
  p: Pick<Project, "after">,
  commit: string,
  checks: readonly Prove[],
  now = Date.now(),
  key: (what: Prove) => string = what => proveKey(what),
): After | undefined {
  const prev = p.after
  const declared = checks.filter(w => !!w.run?.trim())
  // Without a whole check in these quests, the one that is known goes on.
  const incoming = declared.length ? declared : prev?.run?.run?.trim() ? [prev.run] : []
  const queue: AfterItem[] = []
  const seen = new Map<string, Set<string>>()
  const push = (item: AfterItem) => {
    const run = cleanRun(item.run)
    if (!run.run?.trim()) return
    let keys = seen.get(item.commit)
    if (!keys) {
      keys = new Set()
      seen.set(item.commit, keys)
    }
    const id = key(run)
    if (keys.has(id)) return
    keys.add(id)
    queue.push({ commit: item.commit, run, at: item.at })
  }

  let keptHead = false
  if (prev?.state === "waits") {
    push({ commit: prev.commit, run: prev.run, at: prev.at })
    keptHead = queue.length > 0
  }
  for (const item of prev?.pending ?? []) push(item)
  for (const run of incoming) push({ commit, run, at: now })

  // An interrupted head with no active owned attempt must not stall newer commits behind it.
  let activeQueue = queue
  const canDropHead = Boolean(
    keptHead && prev?.interrupted && !prev.attempt && !prev.on && prev.interrupted.started === undefined,
  )
  if (canDropHead && queue.length > 1) {
    const head0 = queue[0]!
    const headKey = key(head0.run)
    const superseded = queue.slice(1).some(item => item.commit !== head0.commit && key(item.run) === headKey)
    const expired = now - prev!.interrupted!.at > INTERRUPTED_STALE_MS
    if (superseded || expired) {
      const nextQueue = expired && !superseded ? queue.slice(1) : coalesceChecks(queue, key)
      if (nextQueue.length) {
        activeQueue = nextQueue
        keptHead = false
      }
    }
  }

  const [head, ...pending] = activeQueue
  if (!head) return
  const sameHeadCommit = keptHead || (prev?.state === "waits" && head.commit === prev.commit)
  const on = keptHead && prev?.on ? { server: prev.on.server, since: prev.on.since } : undefined
  return {
    commit: head.commit,
    run: head.run,
    at: head.at,
    state: "waits",
    ...(pending.length > 0 && { pending }),
    ...(keptHead && prev?.attempt && { attempt: prev.attempt, yielding: prev.yielding }),
    ...(sameHeadCommit && prev?.failed && { failed: true }),
    ...(keptHead && prev?.interrupted && { interrupted: prev.interrupted }),
    ...(prev?.quest !== undefined && { quest: prev.quest }),
    ...(on && { on }),
  }
}

/** Records one check result and advances atomically to the next waiting item, clearing `on`. */
export function finishAfter(a: After, result: "ok" | "bad", quest?: number): After {
  const anyFailed = Boolean(a.failed || result === "bad")
  const remaining = a.pending ?? []
  const rawNext = remaining[0]
  if (rawNext) {
    const sameCommit = rawNext.commit === a.commit
    const queue = a.interrupted && !sameCommit
      ? coalesceChecks(remaining, what => proveKey(what))
      : remaining
    const [next, ...rest] = queue
    if (next) {
      const nextSame = next.commit === a.commit
      const nextQuest = anyFailed || nextSame ? (quest ?? a.quest) : quest
      return {
        commit: next.commit,
        run: cleanRun(next.run),
        at: next.at,
        state: "waits",
        ...(rest.length > 0 && { pending: rest.map(item => ({ commit: item.commit, run: cleanRun(item.run), at: item.at })) }),
        ...(nextSame && anyFailed && { failed: true }),
        ...(nextQuest !== undefined && { quest: nextQuest }),
      }
    }
  }
  const nextQuest = anyFailed ? (quest ?? a.quest) : undefined
  return {
    commit: a.commit,
    run: cleanRun(a.run),
    at: a.at,
    state: anyFailed ? "bad" : "ok",
    ...(nextQuest !== undefined && { quest: nextQuest }),
  }
}
