/** Each phase starts with an empty process and only the preceding phase's persisted documents. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Message, Quest, Run } from "../../src/types.ts"
import { fakeTs } from "../fake-ts.ts"

const phase = process.env.ICHOR_ATTRIBUTION_PHASE
const home = phase ? process.env.ICHOR_HOME! : mkdtempSync(join(tmpdir(), "ichor-attribution-"))
if (!phase) {
  const ts = fakeTs()
  try {
    for (const name of ["post", "resume", "reload"]) {
      const child = Bun.spawn([process.execPath, import.meta.path], {
        stdout: "inherit", stderr: "inherit", env: { ...process.env, ...ts.env, ICHOR_HOME: home, ICHOR_ATTRIBUTION_PHASE: name },
      })
      assert.equal(await child.exited, 0, name)
    }
  } finally {
    await ts.close()
    rmSync(home, { recursive: true, force: true })
  }
  process.exit(0)
}
process.env.HOME = process.env.ICHOR_HOME = home
process.env.T3CODE_HOME = join(home, ".t3")
delete process.env.TS_KEY_FILE
const { all, get, save, openStore, settled } = await import("../../src/store.ts")
const { act, add, post } = await import("../../src/quests.ts")
const { applySplit } = await import("../../src/engine/cut.ts")
const { happened } = await import("../../src/engine/record.ts")
const { improve } = await import("../../src/same.ts")
const { view } = await import("../../src/shared.ts")
const { forOwner, forOwnerApi } = await import("../../src/owner-view.ts")
await openStore()

const project = "orchard"
const yes = () => true
const quest = (n: number) => all("quest").find(q => q.project === project && q.n === n)!
const expected = [
  ["requester", "bea", 100], ["creator", "ada", 200],
  ["contributor", "cy", 300], ["contributor", "ada", 300],
  ["contributor", "bea", 310], ["contributor", "bea", 310], ["contributor", "ada", 310],
]
const realNow = Date.now
const at = (value: number) => { Date.now = () => value }
const note = (id: string, by: string, time: number, extra: Partial<Message> = {}) =>
  save("message", { id, by, at: time, project, text: id, from: "you", ...extra })
const base = { title: "Harvest", goal: "Pick the fruit", words: ["Fruit"] }

if (phase === "post") {
  const p = save("project", {
    id: project, name: project, url: "", branch: "main", rule: "any", servers: [], push: "ask",
    members: ["bea", "cy"], models: { god: "", leader: "", party: "", judge: "", helper: "" },
  })
  for (const id of ["ada", "bea", "cy"]) save("user", {
    id, name: id, email: id + "@example.invalid", role: id === "ada" ? "owner" : "guest", at: 1,
  })
  note("wish", "bea", 100)
  note("context", "cy", 110)
  note("private", "ada", 220, { ownerOnly: true })
  note("more", "cy", 240)
  at(200)
  const root = post(p, { ...base, by: "cy", notes: ["context", "wish"], wished: 100 }, "ada")
  at(300)
  const change = { text: "Pick pears", notes: ["more", "private", "more"], privateSource: true, by: "cy" }
  improve(root, change)
  improve(root, change)
  assert.equal(quest(1).better?.length, 1)
  at(310)
  act(quest(1), "say", "Wash", "bea")
  act(quest(1), "say", "Dry", "bea")
  act(quest(1), "say", "Dry", "ada")
  // Exercise the existing outgoing view before loading the new resolver directly.
  const shown = view({ id: "ada", owner: true, session: "fixture" }, "quest", quest(1))
  assert.deepEqual(shown?.attribution?.map(r => [r.role, r.by, r.at]), expected)
}

const { questAttribution } = await import("../../src/quest-attribution.ts")
const rows = (q: Quest, read: (m: Message) => boolean = yes, name: (id: string) => boolean = yes) =>
  questAttribution(q, read, name).map(r => [r.role, r.by, r.at])

if (phase === "post") {
  const p = get("project", project)!, current = quest(1)
  assert.deepEqual(rows(current), expected)
  const last = current.events!.at(-1)!
  assert.deepEqual(rows({ ...current, events: [...current.events!, last] }), expected)
  assert.deepEqual(rows(current, m => !m.ownerOnly), expected.filter((_, i) => i !== 3))
  assert.deepEqual(rows(current, m => m.id !== "wish"), expected.slice(1))
  assert.deepEqual(rows(current, yes, id => id !== "ada"), expected.filter(r => r[1] !== "ada"))
  const leader: Run = { server: "own", thread: "test", started: 320, model: "a/b:low", link: "", branch: "test" }
  const campaign = { id: "fruit", name: "Fruit", order: 1 }
  save("quest", { ...current, state: "planning", campaign, leader })
  at(400)
  // Crash after the second part was saved but before rewriting the parent.
  post(p, { ...base, by: current.by, notes: current.notes, campaign: { ...campaign, order: 2 },
    part: { from: current.id, goal: current.goal, words: current.words!.length } })
  post(p, { ...base, campaign: { ...campaign, order: 3 }, notes: ["context"] })
}
if (phase === "resume") {
  const p = get("project", project)!, parent = quest(1), leader = parent.leader!
  const plan = { campaign: "Fruit", parts: [
    { n: 1, title: "First", goal: "First goal", after: [] },
    { n: 2, title: "Second", goal: "Second goal", after: [1] },
    { n: 3, title: "Third", goal: "Third goal", after: [2] },
  ] }
  at(450)
  assert.equal(applySplit(p, parent, leader, {}, plan), true)
  assert.equal(applySplit(p, parent, leader, {}, plan), false)
  assert.equal(all("quest").length, 4)
  note("late", "cy", 475)
  at(500)
  improve(quest(1), { text: "Pack apples", notes: ["late"], by: "cy" })
  const done = save("quest", { ...quest(2), state: "delivered" })
  at(600)
  act(done, "say", "Send the pears", "cy")
  at(700)
  add(done, "Automatic follow-up")
  note("new", "ada", 750)
  at(800)
  improve(done, { text: "Follow the new instructions", notes: ["new"], by: "ada" })
}
if (phase !== "post") {
  for (const n of [2, 4]) assert.deepEqual(rows(quest(n)), expected)
  assert.deepEqual(rows(quest(1)), [...expected, ["contributor", "cy", 500]])
  assert.deepEqual(rows(quest(3)), [["requester", "cy", 110]])
  assert.deepEqual(rows(quest(5)), [["creator", "cy", 600]])
  assert.deepEqual(rows(quest(6)), [])
  assert.deepEqual(rows(quest(7)), [["requester", "ada", 750]])
  assert.equal(quest(6).by, "cy")
  assert.equal("posting" in forOwner("quest", quest(5)), false)
  assert.equal("posting" in forOwnerApi("quest", quest(5)), false)
  assert(all("quest").every(q => !("attribution" in q)))
  console.log(phase, JSON.stringify(rows(quest(2))), JSON.stringify(rows(quest(5))))
}
if (phase === "reload") {
  const old: Quest = { ...base, n: 99, id: "legacy", project, at: 200, by: "ada", state: "posted", round: 1 }
  const before = structuredClone(old)
  assert.deepEqual(rows(old), [])
  assert.deepEqual(old, before)
  assert.deepEqual(rows({ ...old, events: [{ what: "posted", at: 200, who: "bea" }] }), [["creator", "bea", 200]])
  assert.deepEqual(rows({ ...old, notes: ["wish", "private"], better: quest(1).better }), [
    ["requester", "bea", 100], ["contributor", "cy", 300], ["contributor", "ada", 300], ["contributor", "cy", 500],
  ])
  assert.deepEqual(rows({ ...quest(2), project: "elsewhere" }), [])
  assert.deepEqual(rows({ ...old, notes: ["WISH", "context"], wished: 100 }), [])
  for (const extra of [{ by: "unknown" }, { from: "god" as const }, { project: "other" }, { other: "god" },
    { hops: 1 }, { habit: "daily" }, { wake: { quest: "old", n: 1 } }, { at: -1 }]) {
    note("invalid", "ada", 100, extra)
    assert.deepEqual(rows({ ...old, notes: ["invalid"], better: [{ at: 300, text: "", words: "", by: "ada", notes: ["invalid"] }] }), [])
  }
  const routed = save("quest", { ...quest(3), state: "working" })
  const fallback = act(routed, "say", "Automatically routed")
  assert(fallback?.note)
  assert.deepEqual(rows({ ...old, at: realNow() + 1000, notes: [fallback.note] }), [])
  const q = quest(6)
  for (let i = 0; i < 22; i++) {
    note("edit" + i, "bea", 900 + i)
    at(1000 + i)
    improve(q, { text: "Change " + i, by: "bea", notes: ["edit" + i], privateSource: true })
  }
  const edited = quest(6)
  assert.equal(edited.better?.length, 20)
  assert.deepEqual(rows(edited), Array.from({ length: 20 }, (_, i) => ["contributor", "bea", 1002 + i]))
  const events = happened(edited, ...Array.from({ length: 401 }, () => ({ what: "paused" as const })))
  assert.equal(events.length, 400)
  console.log("Retained amendments and events", edited.better?.length, events.length)
}
Date.now = realNow
await settled()
process.exit(0)
