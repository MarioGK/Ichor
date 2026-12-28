/**
 * Regression checks for God wish delivery under beta-gods contention and mixed batches:
 * 1. Product-default wishes ("by default", "opt out", "opt in") stay on the normal coding path.
 * 2. Real admin-candidate notes get isolated single-note lanes so they never poison batched wishes.
 * 3. Starting a God turn via placeGod (fresh start / recoveryOnly audience switch) reserves beta-gods
 *    across async preparation so concurrent Angels cannot steal the slot mid-start.
 * 4. Background Angels yield the last slot on beta-gods to runnable waiting interactive Gods,
 *    without blocking Angels when the waiting God cannot run or when beta-gods has room for both.
 */
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { mock } from "bun:test"

if (!process.env.ICHOR_GOD_WISH_TEST) {
  const dir = mkdtempSync(join(tmpdir(), "ichor-god-wish-"))
  const p = Bun.spawn([process.execPath, import.meta.path], {
    stdout: "inherit",
    stderr: "inherit",
    env: {
      PATH: `${dir}/bin:${process.env.PATH}`,
      HOME: dir,
      ICHOR_HOME: join(dir, "ichor-data"),
      T3CODE_HOME: join(dir, "none"),
      ICHOR_TEST: "1",
      ICHOR_EMPTY: "1",
      ICHOR_GOD_WISH_TEST: dir,
      GIT_CONFIG_NOSYSTEM: "1",
    },
  })
  const code = await p.exited
  rmSync(dir, { recursive: true, force: true })
  process.exit(code)
}

const tmp = process.env.ICHOR_GOD_WISH_TEST
mkdirSync(join(tmp, "bin"))
writeFileSync(join(tmp, "bin", "t3"), `#!/usr/bin/env bash
case "$1 $2" in
  "thread start") echo '{"threadId":"t-god"}' ;;
  "thread send") echo '{}' ;;
  "thread list") echo '[]' ;;
  "thread show") echo '{"thread":{"status":"completed","link":"http://t3/g","branch":"ichor/god-1","runCount":1},"messages":[]}' ;;
  *) echo '{}' ;;
esac
`, { mode: 0o755 })
writeFileSync(join(tmp, ".bash_profile"), `export PATH="${tmp}/bin:$PATH"\n`)
const sh = (cmd: string) => {
  const r = Bun.spawnSync(["bash", "-c", cmd], { env: process.env })
  if (r.exitCode !== 0) throw new Error(`${cmd}: ${r.stderr.toString()}`)
}
sh(`git init -q -b main ${tmp}/repo && git -C ${tmp}/repo -c user.name=a -c user.email=a@b commit -q --allow-empty -m init`)

const store = await import("../../src/store.ts")
await store.openStore()
const { adminCandidate } = await import("../../src/god/admin-discovery.ts")
const { adminRequest } = await import("../../src/god/admin-intent.ts")
const { noteLane } = await import("../../src/god/shared.ts")
const { spent, limited } = await import("../../src/models.ts")
const home = await import("../../src/gods-home.ts")
const servers = await import("../../src/servers.ts")
const { reviewServer } = await import("../../src/engine/angel-place.ts")
const god = await import("../../src/god.ts")
const t3 = await import("../../src/t3.ts")

// --- 1. Product-default wishes stay out of admin interception ---
for (const wish of [
  "Enable all sounds by default and make it opt out instead of opt in",
  "Make notifications opt-out by default",
  "Use the Party model by default for new users",
  "Change sounds to be enabled by default for new users",
]) {
  assert.equal(adminCandidate(wish), false, `adminCandidate false positive: ${wish}`)
  assert.equal(adminRequest(wish), false, `adminRequest false positive: ${wish}`)
}
// Real live setting requests and read-only default questions still classify as admin.
for (const req of [
  "Please mute the sounds on this phone",
  "Turn off sounds on this device",
  "What is the fallback setting by default?",
]) {
  assert.equal(adminCandidate(req), true, `adminCandidate missed: ${req}`)
  assert.equal(adminRequest(req), true, `adminRequest missed: ${req}`)
}
console.log("1. Product-default wishes stay on the coding path while live admin requests still match.")

// --- 2. Admin-candidate notes get isolated lanes and never poison batched wishes ---
const model = "codex/gpt-6.3-astra:high"
const models = { god: model, leader: model, party: model, judge: model, helper: model }
const p1 = store.save("project", {
  id: "ichor", name: "Ichor", url: `${tmp}/repo`, branch: "main", rule: "any", servers: [], push: "ask", models,
} as never) as import("../../src/types.ts").Project
const p2 = store.save("project", {
  id: "bryta", name: "Bryta", url: `${tmp}/repo`, branch: "main", rule: "any", servers: [], push: "ask", models,
} as never) as import("../../src/types.ts").Project

const mkNote = (id: string, text: string, at: number, extra: Record<string, unknown> = {}) =>
  store.save("message", { id, project: p1.id, from: "you", by: "owner", text, note: "open", at, missed: 0, ...extra } as never) as import("../../src/god/shared.ts").Note

const w1 = mkNote("m-wish-1", "There this 2 new even though i am seeting the latest one fix it and make it more reactive", 1000)
const w2 = mkNote("m-wish-2", "I want you make the accent more red and make the theme more oled, i want 4 options, render them for me so i can choose", 1001)
const adm = mkNote("m-admin-1", "Turn off sounds on this device", 1002)
assert.equal(noteLane(w1), "owner")
assert.equal(noteLane(w2), "owner")
assert.equal(noteLane(adm), "admin:m-admin-1")
assert.notEqual(noteLane(adm), noteLane(w1))
console.log("2. Admin-candidate notes stay in isolated lanes, separate from ordinary wishes.")

// --- 3 & 4. Single-slot beta-gods: Angels yield to runnable waiting Gods, and placeGod reserves across async prep ---
const singleSlotLoad = (totalGb = 4.93, freeGb = 3.45) => ({
  at: Date.now(), online: true, cores: 7, load1: 0.5, freeGb, totalGb, diskGb: 200,
})
store.save("server", { id: "beta-gods", ssh: null, on: true, only: "gods", load: singleSlotLoad() })
await home.prepare(store.get("server", "beta-gods")!)

// With runnable open wishes on Ichor and a 1-slot beta-gods, Bryta's Angel must yield to Ichor's God.
const yielded = reviewServer(p2, model, "q-bryta-1")
assert.ok("wait" in yielded && yielded.cause === "room" && /God conversation is waiting/.test(yielded.wait),
  `Angel should yield single-slot beta-gods to waiting God, got: ${JSON.stringify(yielded)}`)

// On a larger beta-gods with room for both an Angel and a God, the Angel does NOT need to yield.
store.save("server", { id: "beta-gods", ssh: null, on: true, only: "gods", load: singleSlotLoad(16, 12) })
const plenty = reviewServer(p2, model, "q-bryta-1")
assert.ok("id" in plenty && plenty.id === "beta-gods", "Angel should not wait when beta-gods has room for both.")

// Back to 1-slot beta-gods: when the waiting God's model is rate-limited, Angels must NOT deadlock.
store.save("server", { id: "beta-gods", ssh: null, on: true, only: "gods", load: singleSlotLoad() })
spent(model, "usage limit")
const unblocked = reviewServer(p2, "claudeAgent/x", "q-bryta-1")
assert.ok("id" in unblocked && unblocked.id === "beta-gods", "Rate-limited God must not block Angels.")
limited.clear()

// When the waiting God is in start-failure backoff, Angels must NOT deadlock.
god.godFailed(store.get("project", p1.id)!, "transient error")
const afterFail = reviewServer(p2, model, "q-bryta-1")
assert.ok("id" in afterFail && afterFail.id === "beta-gods", "Backed-off God must not block Angels.")

// Now simulate the exact live race: Ichor.god has recoveryOnly told (forcing placeGod path) + slow async prep.
// Clear backoff by starting godStep with a mocked slow t3.start and verify beta-gods is reserved BEFORE t3.start runs,
// AND verify only [w1, w2] are batched (not adm!).
store.save("project", {
  ...store.get("project", p1.id)!,
  god: {
    server: "beta-gods", thread: "old-thread", link: "", model, branch: "ichor/god-old",
    started: 100, ended: 200,
    told: { recoveryOnly: true, abilities: [], quests: {}, memory: {}, routines: {}, leaders: {}, gods: {}, routing: "", folder: "" },
  },
} as never)

let crowdDuringStart = -1
let angelDuringStart: ReturnType<typeof reviewServer> | undefined
let releaseStart: (() => void) | undefined
const startEntered = new Promise<void>(r => { releaseStart = r })
let finishStart: (() => void) | undefined
const startGate = new Promise<void>(r => { finishStart = r })

let response: object = {}
let generation = 0
mock.module("../../src/t3.ts", () => ({
  ...t3,
  look: async () => ({ state: "done", text: JSON.stringify(response), link: "", runCount: generation }),
  refresh: async () => true,
  send: async () => { generation++ },
  start: async (s: import("../../src/types.ts").Server, _p: import("../../src/types.ts").Project, x: { branch: string; model: string }) => {
    const free = servers.reserve(s.id)
    try {
      await Promise.resolve() // mirrors `await wave(s.id)` in src/t3.ts after synchronous reserve()
      crowdDuringStart = servers.crowd(s.id).agents
      angelDuringStart = reviewServer(p2, model, "q-bryta-1")
      releaseStart!()
      await startGate
      return { server: s.id, thread: "new-god-thread", link: "http://t3/g", model: x.model, branch: x.branch, started: Date.now() }
    } finally {
      free()
    }
  },
  settle: async () => {},
}))

// Also intercept home.snapshotFor to verify reservation is ALREADY held during async folderFor() before t3.start()!
const homeMod = await import("../../src/home.ts")
let crowdDuringFolder = -1
let angelDuringFolder: ReturnType<typeof reviewServer> | undefined
mock.module("../../src/home.ts", () => ({
  ...homeMod,
  snapshotFor: async () => {
    await Bun.sleep(20)
    crowdDuringFolder = servers.crowd("beta-gods").agents
    angelDuringFolder = reviewServer(p2, model, "q-bryta-1")
    return { on: false, skills: [] }
  },
}))

const stepPromise = god.godStep(store.get("project", p1.id)!)
await startEntered
finishStart!()
await stepPromise

assert.equal(crowdDuringFolder, 1, `beta-gods must be reserved during async folderFor() (got ${crowdDuringFolder})`)
assert.ok(angelDuringFolder && "wait" in angelDuringFolder, "Angel must not steal beta-gods during God async folderFor()")
assert.equal(crowdDuringStart, 1, `beta-gods must stay reserved (not double-counted) during t3.start() (got ${crowdDuringStart})`)
assert.ok(angelDuringStart && "wait" in angelDuringStart, "Angel must not steal beta-gods during God t3.start()")

const updated = store.get("project", p1.id)!
assert.deepEqual(updated.reading, [w1.id, w2.id], `God must batch only the two coding wishes and exclude the admin note, got: ${JSON.stringify(updated.reading)}`)
assert.equal(servers.crowd("beta-gods").agents, 1, "Only the running God thread should occupy beta-gods (no leaked reservation).")
console.log("3. placeGod reserves beta-gods across async prep and t3.start, isolating the admin note from the wish batch.")

const current = () => store.get("project", p1.id)!
const step = () => god.godStep(current())
const forged = { admin: { name: "ichor_execute", arguments: { changes: [{ id: "setting.god.general.branch", value: "develop" }] } } }
async function complete(batch: typeof w1[], titles?: string[]) {
  const ids = batch.map(m => m.id)
  if (!current().reading) await step()
  assert.deepEqual(current().reading, ids)
  const active = current().god!
  response = titles ? {
    notes: batch.map(m => ({ id: m.id, became: "quest" })),
    quests: titles.map((title, i) => ({ title, goal: title, notes: [ids[i]!] })),
  } : forged
  await step()
  assert.equal(current().reading, undefined)
  const outcomes = batch.map(m => store.get("message", m.id)!.became)
  // Replay the original reading after the outcomes have been saved.
  store.save("project", { ...current(), god: active, reading: ids })
  await step()
  assert.equal(current().reading, undefined)
  for (const [i, m] of batch.entries()) {
    const saved = store.get("message", m.id)!
    assert.equal(saved.note, "done")
    assert.equal(saved.by, m.by)
    assert.deepEqual(saved.became, outcomes[i])
    const matches = store.all("quest").filter(q => q.notes?.includes(m.id))
    if (titles) {
      assert.equal(matches.length, 1)
      assert.deepEqual(matches[0]!.notes, [m.id])
      assert.equal(matches[0]!.by, m.by)
      assert.equal(saved.became?.quest, matches[0]!.id)
    } else {
      assert.equal(matches.length, 0)
      assert.equal(saved.became?.kind, "answer")
      assert.equal(store.all("message").filter(r => r.id === saved.became?.replyId).length, 1)
    }
  }
  assert.equal(current().branch, "main")
}

// A forged admin field on the coding batch cannot settle either wish.
response = forged
await step()
for (const m of [w1, w2]) assert.equal(store.get("message", m.id)?.note, "open")
await complete([w1, w2], ["Refresh the latest results", "Offer four OLED palette options"])
await complete([adm])
const first = mkNote("admin-first", "Set the main branch to develop", 1100)
const next = mkNote("wish-export", "Build a CSV export for invoices", 1101)
const last = mkNote("wish-nav", "Fix keyboard navigation on the map", 1102)
await complete([first])
await complete([next, last], ["Export invoices as CSV", "Navigate the map by keyboard"])
assert.equal(store.all("quest").length, 4)
console.log("Both arrival orders and replay preserved four original wishes and two isolated administration answers.")

// An older retained mixed batch can survive a restart. Missing admin
// output must leave the coding note open and release its old lane claim.
const heldWish = mkNote("held-code", "Build an offline receipt printer", 1200)
const heldAdmin = mkNote("held-admin", "Set the main branch to develop", 1201)
const retained = { notes: [heldWish.id, heldAdmin.id], started: Date.now(), reads: 1, saveRetries: 0, done: {}, refused: [] }
store.save("project", { ...current(), reading: retained.notes, turns: { owner: retained },
  god: { ...current().god!, turn: retained, started: retained.started, ended: undefined, seen: undefined } })
response = { reply: "Done", notes: retained.notes.map(id => ({ id, became: "answer" })) }
await step()
assert.equal(store.get("message", heldAdmin.id)?.became?.kind, "answer")
assert.equal(store.get("message", heldWish.id)?.note, "open")
assert.equal(current().turns?.owner, undefined)
await complete([heldWish], ["Print receipts offline"])
assert.equal(store.all("quest").length, 5)

// Verify habits alone do not block Angels on single-slot beta-gods.
mkNote("m-habit-1", "Daily tidy", 2000, { habit: "h1" })
const withHabitOnly = reviewServer(p2, model, "q-bryta-1")
assert.ok("id" in withHabitOnly && withHabitOnly.id === "beta-gods", "Background habit must not preempt an Angel.")
console.log("4. Background routines do not block Angels; interactive wishes take priority cleanly.")
