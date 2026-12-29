import type { Quest } from "./types.ts"

export type WaitQuest = Pick<Quest, "id" | "n" | "project" | "state" | "help" | "fault" | "repairFor">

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
  | { ok: false; cycle?: WaitCycle; why: string }

export function resolveWaitDependency<Q extends WaitQuest>(
  q: Pick<Quest, "id" | "project" | "help">,
  lookup: WaitLookup<Q>,
): Q | undefined {
  const help = q.help
  if (!help) return
  if (help.afterId !== undefined) {
    const target = lookup.byId(help.afterId)
    if (!target) return
    if (help.repairKey) {
      return target.repairFor?.key === help.repairKey && target.repairFor.sources.includes(q.id)
        && (help.forIchor || target.project === q.project) ? target : undefined
    }
    if (help.forIchor) return target.fault === q.id ? target : undefined
    return target.project === q.project ? target : undefined
  }
  if (help.forIchor || help.after === undefined) return
  const matches = lookup.all().filter(o => o.project === q.project && o.n === help.after)
  return matches.length === 1 ? matches[0] : undefined
}

export function resolveActiveWaitTarget<Q extends WaitQuest>(
  q: WaitQuest,
  lookup: WaitLookup<Q>,
): Q | undefined {
  if (q.state !== "stuck" || q.help?.state !== "waiting") return undefined
  return resolveWaitDependency(q, lookup)
}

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

    const next: Q | undefined = resolveActiveWaitTarget(cur, lookup)
    const { help, project } = cur
    if (!next && cur.state === "stuck" && help?.state === "waiting" && help.afterId !== undefined
      && (lookup.byId(help.afterId) || lookup.all().some(o => o.project === project && o.n === help.after))) {
      return { ok: false, why: "The saved wait conflicts with another quest. Retry after recovery." }
    }
    cur = next
  }

  return { ok: true, visited: [...visited] }
}
