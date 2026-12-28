import type { Kept } from "./kept.ts"

/** Keep saved joins intact even if priorities changed while the engine was down.
 * A missing or changed member requires the normal join path. */
export function proofBatches(ready: Kept[], limit: number): Kept[][] {
  const saved = new Map<string, Kept[]>()
  for (const q of ready) if (q.trying) {
    const key = q.trying.commits
    const group = saved.get(key)
    if (group) group.push(q)
    else saved.set(key, [q])
  }
  const batches: Kept[][] = []
  const reserved = new Set<string>()
  const solo = (q: Kept) => !!q.clash || !!q.turn?.with?.length
  for (const [commits, group] of saved) {
    const lines = commits.split("\n")
    if (lines.length !== group.length || group.length > limit || (group.length > 1 && group.some(solo))) continue
    const positions = new Map(lines.map((line, i) => [line, i]))
    const key = (q: Kept) => `${q.n} ${q.commit}`
    if (positions.size !== lines.length || !group.every(q => positions.has(key(q)) && q.trying?.join === group[0]!.trying!.join)) continue
    batches.push(group.sort((a, b) => positions.get(key(a))! - positions.get(key(b))!))
    for (const q of group) reserved.add(q.id)
  }
  const rest = ready.filter(q => !reserved.has(q.id))
  if (rest.length) batches.push(solo(rest[0]!) ? [rest[0]!] : rest.filter(q => !solo(q)).slice(0, limit))
  return batches
}
