/**
 * Iterative dependency-chain walk for stuck quest waits.
 * Follows stored `afterId` first, then falls back to `after` by quest number consistently with `stuckTick`,
 * respecting cross-project `forIchor` links and stopping at inactive, completed, stopped, missing or timed-only links.
 */
import type { Quest } from "./types.ts"

export type WaitQuest = Pick<Quest, "id" | "n" | "project" | "state" | "help">

export type WaitLookup<Q extends WaitQuest = WaitQuest> = {
  byId: (id: string) => Q | undefined
  all: () => readonly Q[]
}

export type WaitCycle = {
  kind: "self" | "requester" | "existing"
  repeatedId: string
  chain: number[]
}

export type WaitWalkResult =
  | { ok: true; visited: string[] }
  | { ok: false; cycle: WaitCycle; why: string }

/**
 * Resolves `q.help.afterId` / `q.help.after` for a waiting quest, matching `stuckTick` semantics.
 * Follows `afterId` whenever resolvable (including cross-project `forIchor` links);
 * otherwise resolves `after` by quest number (preferring the same project for non-`forIchor` links,
 * falling back across all quests consistently with `stuckTick`).
 */
export function resolveWaitDependency<Q extends WaitQuest>(
  q: Pick<Quest, "project" | "help">,
  lookup: WaitLookup<Q>,
): Q | undefined {
  const help = q.help
  if (!help || help.after === undefined) return undefined
  if (help.afterId) {
    const byId = lookup.byId(help.afterId)
    if (byId) return byId
  }
  const quests = lookup.all()
  if (!help.forIchor) {
    const sameProject = quests.find(o => o.project === q.project && o.n === help.after)
    if (sameProject) return sameProject
  }
  return quests.find(o => o.n === help.after)
}

/**
 * Resolves the next active stuck waiting dependency from `q`, or `undefined` when `q` is not
 * an active stuck wait with a quest dependency (stopping at inactive, completed, stopped,
 * missing, or timed-only links).
 */
export function resolveActiveWaitTarget<Q extends WaitQuest>(
  q: WaitQuest,
  lookup: WaitLookup<Q>,
): Q | undefined {
  if (q.state !== "stuck" || q.help?.state !== "waiting") return undefined
  return resolveWaitDependency(q, lookup)
}

/**
 * Checks whether making `requester` wait on `target` would create or enter a circular wait.
 * Iterative visited-ID walk seeded with `requester.id`.
 */
export function checkWaitChain<Q extends WaitQuest>(
  requester: Q,
  target: Q,
  lookup: WaitLookup<Q>,
): WaitWalkResult {
  const visited = new Set<string>([requester.id])
  const chain: number[] = [requester.n]

  let cur: Q | undefined = target
  while (cur) {
    if (visited.has(cur.id)) {
      chain.push(cur.n)
      const kind: WaitCycle["kind"] =
        cur.id === requester.id
          ? (chain.length === 2 ? "self" : "requester")
          : "existing"
      const path = chain.map(n => `#${n}`).join(" -> ")
      const why = kind === "self"
        ? `Quest ${requester.n} cannot wait for itself.`
        : kind === "requester"
          ? `Quest ${requester.n} cannot wait for quest ${target.n}: circular wait (${path}).`
          : `Quest ${requester.n} cannot wait for quest ${target.n}: leads into a circular wait (${path}).`
      return { ok: false, cycle: { kind, repeatedId: cur.id, chain }, why }
    }

    visited.add(cur.id)
    chain.push(cur.n)

    cur = resolveActiveWaitTarget(cur, lookup)
  }

  return { ok: true, visited: [...visited] }
}
