import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import type { Kept } from "../../src/engine/kept.ts"

const folder = mkdtempSync("/tmp/ichor-delivery-")
const env = {
  PATH: process.env.PATH,
  HOME: folder,
  ICHOR_HOME: join(folder, "ichor"),
  ICHOR_TEST: "1",
  GIT_AUTHOR_NAME: "Ichor test",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "Ichor test",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
}
const work = join(folder, "work")
const bare = join(folder, "bare.git")
const command = (...args: string[]) => {
  const result = Bun.spawnSync(["git", ...args], { cwd: work, env })
  assert.equal(result.exitCode, 0, result.stderr.toString())
  return result.stdout.toString().trim()
}

try {
  process.env.ICHOR_HOME = env.ICHOR_HOME
  process.env.ICHOR_TEST = "1"
  delete process.env.TS_KEY
  delete process.env.TS_KEY_FILE
  const { tick, busy, liveTiming } = await import("../../src/quests.ts")
  const { going } = await import("../../src/engine/live.ts")
  const { probe } = await import("../../src/going.ts")
  const { trying } = await import("../../src/tryout.ts")
  const { byAgent } = await import("../../src/servers.ts")
  const { isWakeActive, wakeNoteId } = await import("../../src/stuck.ts")
  const { save, get, all } = await import("../../src/store.ts")
  const p = save("project", { live: "https://example.invalid/version",
    id: "delivery", name: "Delivery", url: bare, branch: "main", rule: "any", servers: [], push: "ask",
    models: { god: "", leader: "", party: "", judge: "", helper: "" },
  })
  save("server", { id: "own", ssh: null, on: true,
    load: { at: Date.now(), online: true, cores: 4, load1: 0, freeGb: 8, totalGb: 16, diskGb: 100 } })
  mkdirSync(work)
  command("init", "--bare", "-b", "main", bare)
  command("init", "-b", "main")
  command("commit", "--allow-empty", "-qm", "main")
  const base = command("rev-parse", "HEAD")
  command("remote", "add", "origin", bare)
  const change = (name: string) => {
    command("commit", "--allow-empty", "-qm", name)
    return command("rev-parse", "HEAD")
  }
  const first = change("first member")
  const release = change("release")
  const tested = { commit: release, tree: command("rev-parse", "HEAD^{tree}"), with: [19, 26] }
  command("push", "origin", "main")
  const later = change("later")
  command("switch", "-qc", "side", release)
  const side = change("side")
  command("push", "origin", "side")

  let offline = false, reads = 0, pages = 0, proofs = 0, requests = 0
  byAgent.run = async (_, script, vars) => {
    reads++
    if (offline) return { ok: false, out: "", err: "Offline" }
    const r = Bun.spawnSync(["bash", "-c", script], { env: { ...env, ...vars } })
    return { ok: r.exitCode === 0, out: r.stdout.toString(), err: r.stderr.toString() }
  }
  trying.page = async () => {
    pages++
    return { at: Date.now(), how: "browser", checks: [{ what: "page", ok: true, saw: "Opened" }] }
  }
  probe.page = async () => { proofs++; return { status: 200 } }
  let running = base
  probe.running = async () => { requests++; return running ? { commit: running } : { why: "Offline" } }
  liveTiming.pollMs = 0
  const at = Date.now()
  const quest = (n: number, fields: Partial<Kept> = {}) => save("quest", {
    id: "q" + n, n, title: "Release " + n, goal: "Deliver", project: p.id, at, round: 1,
    state: "going", commit: release, pushed: at, reviewOnly: false,
    events: [{ what: "pushing", at }], ...fields,
  } as Kept)
  const current = (q: Kept) => get("quest", q.id)!
  const deliveredOnce = (q: Kept) => {
    assert.equal(current(q).state, "delivered")
    assert.equal(current(q).events?.filter(e => e.what === "delivered").length, 1)
    assert.equal(all("message").filter(m => m.quest === q.id && m.text.includes("is delivered")).length, 1)
  }
  const group = [1, 2].map(n => quest(n, { proofs: [{ id: "page", what: { page: "/" }, state: "none" }] }))
  const poll = () => Promise.all(group.map(q => going(p, current(q))))
  for (running of [base, side, "", later]) {
    await poll()
    for (const q of group) assert.equal(current(q).state, "going")
  }
  assert.equal(pages, 0)
  command("push", "origin", "main")
  await poll()
  for (const q of group) deliveredOnce(q)
  assert.equal(requests, 5)
  assert.equal(reads, 4)
  assert.equal(pages, 1)
  assert.equal(proofs, 2)
  console.log("Same previously unknown version reached main, one grouped page check and one delivery per quest.")

  const old = at - 90 * 86400_000
  const stuck: Partial<Kept> = {
    state: "stuck", pushed: old, at: old, why: "It is on main, but example.invalid still runs abc1234 after 30 minutes.",
    events: [{ what: "pushing", at: old }, { what: "stuck", cause: "live", at: old + 1 }],
    help: { state: "looking", n: 1, total: 0, reasons: [] },
  }
  const send: Partial<Kept> = {
    ...stuck, pushed: undefined, why: "It could not be pushed: connection closed",
    events: [{ what: "pushing", at: old }, { what: "step", step: "send", at: old }, { what: "stuck", cause: "send", at: old + 1 }],
  }
  const a = quest(19, { ...stuck, tip: first, base, tested }), b = quest(26, { ...send, tested })
  const wake = save("message", { id: wakeNoteId(a.id, 1), project: p.id, from: "you", text: "Check", at, note: "open", wake: { quest: a.id, n: 1 } })
  assert.ok(isWakeActive(wake))
  const failed = quest(30, { ...send, commit: side })
  const blocked = [
    failed, quest(31, { ...stuck, undo: { state: "taken", at } }), quest(32, { ...stuck, broke: { saw: ["Broken"], at } }),
    quest(33, { ...send, events: [{ what: "passed", at }, { what: "stuck", cause: "send", at }] }),
    quest(34, { ...stuck, events: [{ what: "stuck", cause: "error", at }] }),
    quest(35, { ...stuck, backWanted: true }),
    quest(38, { ...send, commit: side, passed: release }),
  ]
  // Exercise the clock without running the God, cleanup or a real host.
  busy.add("god " + p.id)
  for (const q of group) busy.add("end " + q.id)
  running = later.slice(0, 10)
  const before = requests
  tick()
  tick()
  for (let i = 0; i < 500 && busy.has("delivery " + p.id); i++) await Bun.sleep(10)
  assert.equal(busy.has("delivery " + p.id), false)
  for (const q of [a, b]) {
    deliveredOnce(q)
    assert.equal(current(q).help, undefined)
  }
  assert.equal(current(a).tip, first)
  assert.equal(current(b).tip, release)
  assert.equal(current(b).base, base)
  assert.equal(get("message", wake.id)?.note, "done")
  assert.equal(requests - before, 1)
  assert.equal(pages, 2)
  for (const q of blocked) assert.equal(current(q).state, "stuck")

  const { recoverDeliveries, recoveryBatch } = await import("../../src/engine/delivery-recovery.ts")
  assert.equal(recoveryBatch(all("quest")).size, 0)
  await recoverDeliveries(p, [a, b])
  assert.equal(requests - before, 1)
  const approval = quest(36, { ...send, questions: [{ id: "approval", n: 1, who: "judge", thread: "review", server: "own",
    at, parts: [], about: "live", kind: "approval", state: "open" }] })
  const waiting = quest(37, { ...send, state: "push?" })
  await recoverDeliveries(p, [approval, waiting])
  assert.equal(current(approval).questions?.[0]?.state, "open")
  assert.equal(current(waiting).state, "push?")
  const { parseCommit } = await import("../../src/going.ts")
  assert.ok("why" in parseCommit(JSON.stringify({ version: later, sha: side })))
  assert.deepEqual(parseCommit(JSON.stringify({ version: later.slice(0, 9), sha: later })), { commit: later })
  const pending = quest(40, stuck)
  offline = true
  await recoverDeliveries(p, [pending])
  offline = false
  for (running of [base, side, "", "deadbeef"]) {
    await recoverDeliveries(p, [pending])
    assert.equal(current(pending).state, "stuck")
  }
  probe.running = async () => {
    save("quest", { ...pending, state: "stopped" })
    return { commit: release }
  }
  await recoverDeliveries(p, [pending])
  assert.equal(current(pending).state, "stopped")
  const replaced = quest(42)
  probe.running = async () => {
    save("quest", { ...replaced, commit: side })
    return { commit: release }
  }
  await going(p, replaced)
  assert.equal(current(replaced).state, "going")
  assert.equal(current(replaced).commit, side)
  const changed = quest(41, stuck)
  probe.running = async () => {
    save("project", { ...p, live: undefined })
    return { commit: release }
  }
  await recoverDeliveries(p, [changed])
  assert.equal(current(changed).state, "stuck")
  await recoverDeliveries(get("project", p.id)!, [changed])
  deliveredOnce(changed)
  assert.equal(pages, 2)
  console.log("Old send and live failures recovered once. Missing evidence, owner decisions and changed targets stayed protected.")
} finally {
  rmSync(folder, { recursive: true, force: true })
}
