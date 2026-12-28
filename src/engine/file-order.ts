import { cleanPath, touches } from "../leaders.ts"
import type { Task } from "../types.ts"

type Edit = Pick<Task, "n" | "repo" | "role" | "after" | "files">
const pair = (a: number, b: number) => a < b ? `${a}/${b}` : `${b}/${a}`
const start = (deps: number[], ends: Map<number, number>) => Math.max(0, ...deps.map(n => ends.get(n) ?? 0))

function overlap(paths: string[], prior: string[]) {
  for (const x of paths) for (const y of prior) if (touches(x, y)) return x.length >= y.length ? x : y
}

/** Tasks arrive in dependency order. Try filling gaps before adding file locks.
 * For example, edits to A, A+B and B can run as [A, B] then [A+B].
 * Keep the original order unless the longest chain actually gets shorter. */
export function fileOrder<T extends Edit>(ordered: T[]) {
  const paths = new Map<number, { repo: string; files: string[] }>()
  const collisions = new Map<string, string>()
  const sharedPath = (a: number, b: number) => collisions.get(pair(a, b))
  const original = new Map<number, number>(), packed = new Map<number, number>()
  // A writer in a declared chain may expect the file as it stood at that point.
  // Only swap writers when both edits were independently ready in the plan.
  const pinned = new Set(ordered.flatMap(t => t.after.length ? [t.n, ...t.after] : []))
  const waves: T[][] = []
  for (const task of ordered) {
    const conflicts: number[] = []
    if (task.role !== "scout" && task.files?.length) {
      const repo = task.repo ?? ""
      const files = [...new Set(task.files.map(cleanPath).filter(f => f && f !== "."))]
      for (const [other, prior] of paths) {
        if (prior.repo !== repo) continue
        const match = overlap(files, prior.files)
        if (!match) continue
        collisions.set(pair(task.n, other), match)
        conflicts.push(other)
      }
      paths.set(task.n, { repo, files })
    }
    // Both schedules honor every explicit prerequisite, including on replans.
    original.set(task.n, start([...task.after, ...conflicts], original) + 1)
    const fixed = conflicts.filter(n => pinned.has(task.n) || pinned.has(n))
    let wave = start([...task.after, ...fixed], packed)
    while (waves[wave]?.some(other => sharedPath(task.n, other.n))) wave++
    const group = waves[wave] ??= []
    group.push(task)
    packed.set(task.n, wave + 1)
  }
  const order = waves.length < Math.max(0, ...original.values()) ? waves.flat() : ordered
  return { order, sharedPath }
}
