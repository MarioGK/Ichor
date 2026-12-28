import assert from "node:assert/strict"
import type { FullThreadTree } from "../../src/full-thread.ts"
import { missionRows, snapshot } from "../../src/web/game/mission-model.ts"

const run = { url: "/agents/quest/one/run", title: "Builder", running: true, status: "Running", started: 10 }
const child = "thread:%:1"
const tree: FullThreadTree = {
  root: "run", running: true,
  descendants: [
    { thread: "deep", parent: child, title: "Check", running: true, status: "running" },
    { thread: child, parent: "run", title: "Read", running: true, status: "running" },
  ],
  activity: [
    { thread: child, entry: { i: 1, role: "assistant", at: 12, text: "partial" } },
    { thread: "run", entry: { i: 1, role: "user", at: 14, text: "instruction" } },
  ],
}
const first = snapshot(undefined, tree)
const second = snapshot(first, { ...tree, activity: [
  { thread: child, entry: { i: 1, role: "assistant", at: 18, text: "complete" } },
  { thread: "deep", entry: { i: 2, role: "assistant", at: 16, text: "progress" } },
] })
const { nodes, events } = missionRows([run], new Map([[run.url, second]]))
assert.deepEqual(nodes.map(n => [n.depth, n.title]), [[0,"Builder"],[1,"Read"],[2,"Check"]])
assert.equal(new URL(nodes[1]!.url, "https://example.invalid").searchParams.get("child"), child)
assert.deepEqual(events.map(e => e.entry.text), ["complete", "progress", "instruction"])
const removed = snapshot(second, { ...tree, descendants: [], activity: [] })
const after = missionRows([run], new Map([[run.url, removed]]))
assert.deepEqual(after.nodes.map(n => n.title), ["Builder"])
assert.deepEqual(after.events.map(e => e.entry.text), ["instruction"])
console.log("PASS activity order, streaming edits, nested links, and removal of revoked branches")
