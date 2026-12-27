import assert from "node:assert/strict"
import { decideLine, type LineQuest } from "../../src/line.ts"

let comparisons = 0
class Pool extends Set<string> {
  override isDisjointFrom(other: ReadonlySetLike<unknown>) {
    comparisons++
    return super.isDisjointFrom(other)
  }
}
const quest = (n: number, project: string): LineQuest => ({
  id: String(n), n, project, at: n, state: "working", tasks: 1, begun: false,
})
const queue = [
  { ...quest(1, "flex"), begun: true },
  ...Array.from({ length: 100 }, (_, i) => quest(i + 2, "west")),
  quest(102, "north"),
  { ...quest(103, "west"), anyway: true },
  quest(104, "east"),
]
const decisions = decideLine(queue, {
  now: 200,
  agentsFit: p => p === "flex" ? { workers: new Pool(["west", "east"]), slots: 2 }
    : { workers: new Pool([p]), slots: 1 },
})
assert.deepEqual(decisions.filter(d => d.action === "admit").map(d => d.id), ["102", "103"])
assert.equal(decisions.filter(d => d.action === "room").length, 101)
console.log("Worker pool comparisons for 100 west waits, independent north, override and east wait:", comparisons)
assert.ok(comparisons <= 5, "a full workspace should not rescan reservations for every wait")
