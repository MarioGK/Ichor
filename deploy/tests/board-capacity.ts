import assert from "node:assert/strict"
import { WAIT_PLACE, WAIT_SHOP, WORKER_QUEUE } from "../../src/status/shared.ts"
import type { Quest, QuestWait, Server } from "../../src/types.ts"
import { computeBoardTelemetry } from "../../src/web/game/board/model.ts"

const now = 1_800_000_000_000
const full: QuestWait = { key: "server:full", cause: "room", n: 1, at: now }
const memory = "The servers are short of memory. It starts as soon as some is free."
const blocked: Quest = {
  id: "one", project: "p", n: 1, title: "Build", goal: "Build", round: 0, at: now,
  state: "working", wait: full, waitSeq: 1, why: memory,
}
const beta: Quest = { ...blocked, id: "two", n: 2, state: "judging", why: "The God is waiting for room on beta." }
const busy: Server = {
  id: "worker", ssh: null, on: true,
  load: { at: now, online: true, cores: 4, load1: 8, freeGb: 0, totalGb: 16, turns: 4, diskGb: 80 },
}

// Exercise the existing board API so the original checkout fails on the
// missing warning, even before the new helper exists.
function warnings(quests: Quest[], servers: Server[] = []) {
  const result = computeBoardTelemetry({ quests, servers, tasksByQuest: new Map(), notes: [], now })
  return result.items.filter(item => item.key === "capacity").length
}

assert.equal(warnings([blocked]), 1, "worker placement ran out of memory")
assert.equal(warnings([beta]), 1, "dedicated server explicitly lacks room")
assert.equal(warnings([{ ...blocked, state: "planning" }]), 1)
assert.equal(warnings([{ ...blocked, wait: { ...full, key: "place" }, why: WAIT_PLACE }]), 1)
for (const why of [
  "The servers are short of memory or disk. It is tested as soon as some is free.",
  "The own servers are short of memory or disk. It is tested as soon as some is free.",
  "All servers are full.",
]) assert.equal(warnings([{ ...blocked, state: "pushing", why }]), 1, why)

const cleared: Quest = {
  ...blocked, wait: undefined, why: undefined,
  events: [{ at: now - 1, what: "waits", cause: "room", why: memory }, { at: now, what: "on" }],
}
assert.equal(warnings([cleared]), 0, "idle after the wait cleared")
assert.equal(warnings([cleared], [busy]), 0, "high load alone")
assert.equal(warnings([{ ...cleared, why: memory }]), 0, "reason alone")
const offline = { ...blocked, id: "three", n: 3, why: "No server answers." }
assert.equal(warnings([offline, blocked, beta], [busy]), 1, "one warning across mixed waits")
assert.equal(warnings([offline, cleared], [busy]), 0, "only unrelated waits remain")

for (const why of [
  undefined, "Waiting.", offline.why, "The servers are being measured.", WAIT_SHOP, WORKER_QUEUE,
  "The God is waiting for beta to come online.", "Beta is preparing this workspace.",
  "The Angel is waiting. Beta is unavailable or full.",
  "The Angel is waiting. Beta does not currently offer the selected model.",
  "Checking whether the agent started on delta. Waiting for a matching thread before continuing.",
  "No other worker can start this work right now.", "The rented machine still checks whether the model answers there.",
  "The disk is full on every server. Free some space.", "Previous wait: " + memory,
]) assert.equal(warnings([{ ...blocked, why }]), 0, why ?? "no current reason")

for (const state of ["posted", "asking", "push?", "going", "paused", "delivered", "stopped", "stuck"] as const)
  assert.equal(warnings([{ ...blocked, state }]), 0, state)

for (const patch of [
  { waitSeq: 2 }, { joined: 2 }, { ended: now }, { behind: [2] },
  { wants: { tier: "party", model: "busy", models: [] } },
  { questions: [{ id: "q", n: 1, who: "task", thread: "t", server: "worker", at: now,
    parts: [], about: "other", kind: "asked", state: "open" }] },
  { wait: { ...full, owner: true } }, { wait: { ...full, key: "rent:day" } },
  { wait: { ...full, rentWhy: "Daily limit" } }, { wait: { ...full, key: "worker:checking" } },
  { wait: { ...full, cause: "limit" } }, { wait: { ...full, cause: "quest" } },
  { wait: { ...full, key: "place" }, why: undefined },
] satisfies Partial<Quest>[]) assert.equal(warnings([{ ...blocked, ...patch }]), 0, JSON.stringify(patch))

console.log("Board capacity: confirmed waits, mixed waits, clearing and unrelated waits passed")
