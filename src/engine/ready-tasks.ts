import type { Task } from "../types.ts"

type Step = Pick<Task, "n" | "state" | "after">

/** If worker slots are scarce, start the longest chain of dependent edits first.
 * Never drop a declared dependency or a file lock. For equal chains, prefer scarce workers, then plan order. */
export function readyTasks<T extends Step>(tasks: readonly T[], slots?: (task: T) => number): T[] {
  const done = new Set(tasks.filter(t => t.state === "done").map(t => t.n))
  const ready = tasks.filter(t => t.state === "waiting" && t.after.every(n => done.has(n)))
  if (ready.length < 2) return ready
  const children = new Map<number, number[]>()
  for (const t of tasks) if (t.state === "waiting") {
    for (const n of t.after) {
      const list = children.get(n)
      if (list) list.push(t.n)
      else children.set(n, [t.n])
    }
  }
  const depths = new Map<number, number>()
  function depth(n: number): number {
    if (depths.has(n)) return depths.get(n)!
    depths.set(n, 0) // Bound recursion even for a malformed saved plan.
    let length = 1
    for (const child of children.get(n) ?? []) length = Math.max(length, 1 + depth(child))
    depths.set(n, length)
    return length
  }
  return ready.sort((a, b) => depth(b.n) - depth(a.n) || (slots ? slots(a) - slots(b) : 0))
}
