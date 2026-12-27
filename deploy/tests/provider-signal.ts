import assert from "node:assert/strict"
import { Database } from "bun:sqlite"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { providerSignal, type ProviderSignal } from "../../src/provider-signal.ts"
import { python } from "../live-kit.ts"

// As in hear.ts, isolate even login shells from the real worker and its T3 database.
const dir = process.env.PROVIDER_FIXTURE
if (!dir) {
  // Resolve home-dependent launchers before changing HOME, as in hear.ts.
  const py = python()
  assert(py, "Provider projection checks require Python 3")
  const root = mkdtempSync("/tmp/ichor-provider-")
  // The feed uses ICHOR_PYTHON. Direct lookup calls python3 in a login shell.
  symlinkSync(py, root + "/python3")
  writeFileSync(root + "/.bash_profile", 'export PATH="$HOME:$PATH"\n')
  const child = Bun.spawn([process.execPath, import.meta.path], {
    env: { HOME: root, PATH: root + ":" + process.env.PATH!, ICHOR_PYTHON: py, ICHOR_TEST: "1", ICHOR_HOME: root + "/ichor",
      PROVIDER_FIXTURE: root, T3CODE_HOME: root + "/t3" },
    stdout: "inherit", stderr: "inherit",
  })
  const timer = setTimeout(() => child.kill("SIGKILL"), 45_000)
  const code = await child.exited
  clearTimeout(timer)
  rmSync(root, { recursive: true, force: true })
  process.exit(code)
}
const home = dir + "/t3", bin = home + "/runtime/versions/test"
mkdirSync(bin, { recursive: true })
mkdirSync(home + "/userdata")
writeFileSync(home + "/userdata/server-runtime.json", '{"serverVersion":"test","port":1}')
writeFileSync(bin + "/t3", `#!/bin/sh
cat "${dir}/show"
`, { mode: 0o755 })
const db = new Database(home + "/userdata/statev2.sqlite", { create: true })
const p = "orchestration_v2_projection_"
db.exec(`
  PRAGMA journal_mode=WAL;
  CREATE TABLE ${p}runs(thread_id TEXT,run_id TEXT PRIMARY KEY,ordinal INTEGER,status TEXT);
  CREATE TABLE ${p}run_attempts(thread_id TEXT,run_id TEXT,attempt_id TEXT PRIMARY KEY,root_node_id TEXT,status TEXT,provider_turn_id TEXT);
  CREATE TABLE ${p}provider_turns(thread_id TEXT,run_attempt_id TEXT,node_id TEXT,provider_turn_id TEXT PRIMARY KEY,status TEXT);
  CREATE TABLE ${p}runtime_requests(thread_id,status);
  CREATE TABLE ${p}provider_threads(thread_id,payload_json);
  CREATE TABLE ${p}turn_items(thread_id TEXT,run_id TEXT,provider_turn_id TEXT,turn_item_id TEXT PRIMARY KEY,ordinal INTEGER,type TEXT,status TEXT,updated_at TEXT,payload_json TEXT);
  INSERT INTO ${p}runs VALUES ('t','old',1,'completed'),('t','r',2,'running');
  INSERT INTO ${p}run_attempts VALUES ('t','r','a','root','running',NULL);
  INSERT INTO ${p}provider_turns VALUES ('t','a','root','turn','running');
`)
const start = Date.parse("2035-01-01T00:00:00Z"), delay = 1_800_000
let n = 0
function item(type: string, data: object, at: number, turn: string | null = "turn", thread = "t", run = "r") {
  db.run(`INSERT INTO ${p}turn_items VALUES (?,?,?,?,?,?,?,?,?)`,
    [thread, run, turn, String(++n), n, type, "completed", new Date(at).toISOString(), JSON.stringify(data)])
}
const retry = (attempt: number, maxAttempts: number | null = null) => ({
  failure: { class: "provider_error", message: "HTTP 429 account private@example.org token=secret" },
  retry: { attempt, maxAttempts, retryDelayMs: delay },
})
const r = { server: "here", thread: "t", link: "http://x/t", model: "m/m", branch: "b", started: start }
function shown(extra: { status?: string; [key: string]: unknown } = {}, lastRun = "r") {
  const done = extra.status === "completed"
  writeFileSync(dir + "/show", JSON.stringify({ thread: { threadId: "t", status: "running", link: r.link,
    activeRunId: done ? null : "r", runCount: 2, updatedAt: new Date(start).toISOString(), ...extra },
    messages: [{ runId: lastRun, role: done ? "assistant" : "user", text: done ? "done" : "follow-up" }], error: null }))
}
const { save, get } = await import("../../src/store.ts")
const hear = await import("../../src/hear.ts")
const { look } = await import("../../src/t3.ts")
async function until(check: () => boolean) {
  const end = Date.now() + 5000
  while (!check()) {
    if (Date.now() >= end) assert.fail(get("server", r.server)?.quiet ?? (hear.hears(r.server) ? "feed did not change" : "feed did not connect"))
    await Bun.sleep(10)
  }
}
async function both(expected?: ProviderSignal, label = "feed + direct") {
  // Wait for the reply to this request, even if the signal hasn't changed.
  // An incorrect signal must reach the assertions instead of timing out.
  hear.unsure(r)
  await until(() => hear.word(r) !== undefined)
  const direct = await look(r, true)
  assert.equal(direct.state, "busy")
  assert.deepEqual(direct.provider, expected, label + " direct")
  const feed = hear.heard(r)
  assert.equal(feed?.state, "busy")
  assert.deepEqual(feed?.provider, expected, label + " feed")
  assert.deepEqual((await look(r)).provider, expected)
  assert.doesNotMatch(JSON.stringify([direct.provider, feed?.provider]), /private@example\.org|token=secret/)
  console.log(label, JSON.stringify(direct.provider ?? null))
}
async function activeTurnCases() {
  // One mutable error item, as projected by T3. Other turns and child nodes
  // contain newer evidence that must never be attributed to this root.
  db.exec(`INSERT INTO ${p}run_attempts VALUES ('t','r','before','root','completed','old-turn');
    INSERT INTO ${p}provider_turns VALUES ('t','before','root','old-turn','completed'),
      ('t','a','child','child-turn','running')`)
  item("error", retry(8), start + 100 * delay, "old-turn")
  item("assistant_message", { text: "child" }, start + 100 * delay, "child-turn")
  item("error", retry(1), start)
  const id = String(n)
  let at = start, runCount = 2
  function update(data: object) {
    at += delay
    db.run(`UPDATE ${p}turn_items SET updated_at=?,payload_json=? WHERE turn_item_id=?`,
      [new Date(at).toISOString(), JSON.stringify(data), id])
  }
  function quota(ms: number): ProviderSignal {
    return { kind: "quota", reason: "HTTP 429", at, runCount, retryAt: at + ms, retryDelayMs: ms, maxAttempts: null }
  }
  async function stall(label: string, attempt: number, ms: number, extra = {}) {
    update({ ...retry(attempt), retry: { ...retry(attempt).retry, retryDelayMs: ms, ...extra } })
    await both({ ...quota(ms), kind: "stalled", repeats: attempt }, label)
  }
  await both({ ...quota(delay), repeats: 1 }, "single retry")
  await both({ ...quota(delay), repeats: 1 }, "same row read twice")
  update({ ...retry(3), retry: { ...retry(3).retry, retryDelayMs: 1_799_992 } })
  // Also prove the feed publishes an in-place UPDATE without a new request.
  await until(() => hear.word(r)?.provider?.at === at)
  const q30 = { ...quota(1_799_992), kind: "stalled", repeats: 3 } as const
  assert.deepEqual(hear.word(r)?.provider, q30)
  await both(q30, "Q30 T4")
  await stall("Q50 T5", 2, 1_799_995)
  db.run(`INSERT INTO ${p}runs VALUES ('t','next',3,'queued')`)
  item("user_message", { text: "follow-up" }, start + 100 * delay, null, "t", "next")
  runCount = 3
  shown({ runCount }, "next")
  await stall("Q44 T6 queued follow-up", 4, delay)
  await stall("Q45 T8 queued follow-up", 2, delay)
  await stall("inclusive shortfall and consistent retryAt", 2, delay - 1000, { retryAt: at + 2 * delay })
  for (const [label, fields] of [
    ["outside shortfall", { retryDelayMs: delay - 1001 }],
    ["short delay", { retryDelayMs: 2000 }],
    ["finite limit", { maxAttempts: 5 }],
    ["missing limit", { maxAttempts: undefined }],
    ["string counter", { attempt: "3" }],
    ["fractional counter", { attempt: 2.5 }],
    ["boolean counter", { attempt: true }],
  ] as const) {
    const evidence = { ...retry(3).retry, ...fields }
    update({ ...retry(3), retry: evidence })
    const expected = quota(evidence.retryDelayMs)
    if (evidence.maxAttempts === undefined) delete expected.maxAttempts
    else expected.maxAttempts = evidence.maxAttempts
    await both(expected, label)
  }
  update({ ...retry(3), retry: { ...retry(3).retry, retryAt: at + 2 * delay + 1001 } })
  await both(quota(delay), "inconsistent retryAt")
  update({ ...retry(3), failure: { ...retry(3).failure, resetAt: at + 3 * delay } })
  await both({ ...quota(2 * delay), retryDelayMs: delay }, "reset overrides retry counter")
  update({ ...retry(3), retry: { ...retry(3).retry, retryDelayMs: "1800000" } })
  await both({ kind: "quota", reason: "HTTP 429", at, runCount, maxAttempts: null }, "malformed delay")
  await stall("one updated item", 3, delay)
  const active = { ...quota(delay), kind: "stalled", repeats: 3 } as const
  assert.equal(providerSignal({ ...active, retryAt: at + delay - 1001 }, runCount), undefined)
  db.run(`UPDATE ${p}run_attempts SET provider_turn_id='old-turn' WHERE attempt_id='a'`)
  await both(undefined, "conflicting root turn")
  db.run(`UPDATE ${p}run_attempts SET provider_turn_id='turn' WHERE attempt_id='a'`)
  await both(active, "matching root turn")
  db.run(`UPDATE ${p}runs SET status='running' WHERE run_id='next'`)
  await both(undefined, "two active runs even without a second attempt")
  db.run(`UPDATE ${p}runs SET status='queued' WHERE run_id='next'`)
  await both(active, "queued ordinal ignored")
  db.run(`UPDATE ${p}run_attempts SET status='waiting' WHERE attempt_id='before'`)
  await both(undefined, "two active attempts")
  db.run(`UPDATE ${p}run_attempts SET status='completed' WHERE attempt_id='before'`)
  await both(active, "completed attempt ignored")
  db.run(`UPDATE ${p}provider_turns SET node_id='root' WHERE provider_turn_id='child-turn'`)
  await both(undefined, "two active root turns")
  db.run(`UPDATE ${p}provider_turns SET node_id='child' WHERE provider_turn_id='child-turn'`)
  await both(active, "child ignored")
  item("command_execution", {}, at + 1)
  await both({ kind: "progress", at: at + 1, runCount }, "later work")
  for (const attempt of [1, 2]) {
    at += delay
    item("error", { failure: retry(attempt).failure, retry: { attempt, maxAttempts: null, retryAt: at + delay } }, at)
    await both({ at, runCount, reason: "HTTP 429", maxAttempts: null, retryAt: at + delay, kind: attempt === 1 ? "quota" : "stalled", repeats: attempt }, "distinct deadlines")
  }
  db.exec(`DELETE FROM ${p}turn_items; DELETE FROM ${p}runs WHERE run_id='next';
    DELETE FROM ${p}run_attempts WHERE attempt_id='before';
    DELETE FROM ${p}provider_turns WHERE provider_turn_id!='turn'`)
  shown()
}
try {
  const baseSignal = { kind: "quota", at: start, runCount: 2, reason: "Provider quota" } as const
  assert.deepEqual(providerSignal({ ...baseSignal, failureClass: "usage_limit", retryDelayMs: delay, maxAttempts: null }, 2),
    { ...baseSignal, failureClass: "usage_limit", retryDelayMs: delay, maxAttempts: null })
  assert.deepEqual(providerSignal({ ...baseSignal, maxAttempts: null }, 2), { ...baseSignal, maxAttempts: null })
  assert.deepEqual(providerSignal({ ...baseSignal }, 2), baseSignal)
  assert.deepEqual(providerSignal({ ...baseSignal, maxAttempts: "null", retryDelayMs: "1800000", failureClass: "rate_limit" }, 2), baseSignal)
  assert.deepEqual(providerSignal({ ...baseSignal, maxAttempts: true, retryDelayMs: Infinity }, 2), baseSignal)
  assert.deepEqual(providerSignal({ ...baseSignal, maxAttempts: 4, failureClass: "usage_limit", raw: "private" }, 2),
    { ...baseSignal, maxAttempts: 4, failureClass: "usage_limit" })
  assert.equal(providerSignal({ ...baseSignal, maxAttempts: null }, 1), undefined)
  save("server", { id: "here", ssh: null, on: true })
  shown()
  void hear.hearing()
  await until(() => hear.hears(r.server))
  hear.heard(r)
  await activeTurnCases()
  item("user_message", { text: "HTTP 429 retry forever" }, start)
  item("error", retry(1), start, "old-turn")
  item("error", retry(2), start, "turn", "other")
  item("error", retry(3), start, "turn", "t", "old")
  await both()
  item("error", { failure: { class: "usage_limit", resetAt: start + delay } }, start)
  await both({ kind: "quota", reason: "Provider quota", at: start, runCount: 2, retryAt: start + delay, failureClass: "usage_limit" })
  item("error", retry(1), start + delay)
  item("error", retry(1), start + delay)
  const first = { kind: "quota", at: start + delay, runCount: 2, retryAt: start + 2 * delay, repeats: 1, reason: "HTTP 429", retryDelayMs: delay, maxAttempts: null } as const
  await both(first)
  shown({ runCount: 3 })
  const newer = await look(r, true)
  assert.equal(newer.runCount, 3)
  assert.equal(newer.provider, undefined)
  shown()
  item("error", retry(2), start + 2 * delay)
  await both({ ...first, kind: "stalled", at: start + 2 * delay, retryAt: start + 3 * delay, repeats: 2 })
  item("command_execution", { output: "private" }, start + 3 * delay)
  await both({ kind: "progress", at: start + 3 * delay, runCount: 2 })
  // An older sample arriving late cannot resurrect the stall.
  item("error", retry(3), start + 2 * delay + 1)
  await both({ kind: "progress", at: start + 3 * delay, runCount: 2 })
  item("error", retry(3), start + 4 * delay)
  await both({ ...first, at: start + 4 * delay, retryAt: start + 5 * delay })
  item("error", retry(4, 5), start + 5 * delay)
  await both({ kind: "quota", at: start + 5 * delay, runCount: 2, reason: "HTTP 429", retryAt: start + 6 * delay, retryDelayMs: delay, maxAttempts: 5 })
  item("assistant_message", { text: "done" }, start + 6 * delay)
  await both({ kind: "progress", at: start + 6 * delay, runCount: 2 })
  // On a real worker the provider can update one retry item in place. A
  // queued follow-up behind it changes the run count but is not the active turn.
  const since = start + 7 * delay, at = since + delay
  const inplace = { startedAt: new Date(since).toISOString(), failure: { class: "usage_limit" },
    retry: { attempt: 2, maxAttempts: null, retryDelayMs: 1_799_995 } }
  item("error", inplace, at)
  db.exec(`UPDATE ${p}turn_items SET status='running' WHERE ordinal=${n};
           INSERT INTO ${p}runs VALUES ('t','queued',3,'queued')`)
  shown({ runCount: 3 })
  await both({ kind: "stalled", at, runCount: 3, reason: "Provider quota", failureClass: "usage_limit", retryDelayMs: 1_799_995, maxAttempts: null, repeats: 2, retryAt: at + 1_799_995 })
  item("command_execution", {}, at + 1)
  await both({ kind: "progress", at: at + 1, runCount: 3 })
  item("error", inplace, at + 2)
  db.exec(`UPDATE ${p}turn_items SET status='running' WHERE ordinal=${n}`)
  await both({ kind: "quota", at: at + 2, runCount: 3, reason: "Provider quota", failureClass: "usage_limit", retryDelayMs: 1_799_995, maxAttempts: null, repeats: 1, retryAt: at + 2 + 1_799_995 })
  db.exec(`UPDATE ${p}runs SET status='running' WHERE run_id='queued'`)
  assert.equal((await look(r, true)).provider, undefined)
  db.exec(`DELETE FROM ${p}runs WHERE run_id='queued'`)
  shown()
  // The confirmed Helium shape on a37-f57684: usage_limit, a 30-minute retry and no maximum.
  const helium = (attempt: number, retry: object = {}, failure: object = {}) => ({
    failure: { class: "usage_limit", message: "Provider usage limit private@example.org token=secret", ...failure },
    retry: { attempt, maxAttempts: null, retryDelayMs: delay, ...retry },
  })
  const heliumAt = start + 10 * delay
  const heliumSignal = { kind: "quota", at: heliumAt, runCount: 2, reason: "Provider quota",
    retryAt: heliumAt + delay, repeats: 1, failureClass: "usage_limit", retryDelayMs: delay, maxAttempts: null } as const
  item("error", helium(1), heliumAt)
  await both(heliumSignal)
  item("error", helium(1), heliumAt)
  await both(heliumSignal)
  const pausedAt = heliumAt + 60_000
  item("command_execution", { output: "private progress" }, pausedAt)
  await both({ kind: "progress", at: pausedAt, runCount: 2 })
  const nextHeliumAt = heliumAt + delay + 60_000
  item("error", helium(2), nextHeliumAt)
  await both({ ...heliumSignal, at: nextHeliumAt, retryAt: nextHeliumAt + delay })
  const fixedAt = nextHeliumAt + delay + 60_000
  const authoritative = fixedAt + 2 * delay
  item("error", helium(1, { retryAt: new Date(authoritative).toISOString() }), fixedAt)
  const { repeats: _, ...fixed } = heliumSignal
  await both({ ...fixed, at: fixedAt, retryAt: authoritative })
  const missingAt = authoritative + 60_000
  item("error", { failure: { class: "provider_error", message: "HTTP 429 private@example.org token=secret" },
    retry: { attempt: 1, retryDelayMs: delay } }, missingAt)
  await both({ kind: "quota", at: missingAt, runCount: 2, reason: "HTTP 429", retryAt: missingAt + delay, retryDelayMs: delay })
  const malformedAt = missingAt + 60_000
  item("error", { failure: { class: "usage_limit", message: "Provider usage limit private@example.org token=secret" },
    retry: { attempt: 1, maxAttempts: "null", retryDelayMs: "1800000" } }, malformedAt)
  await both({ kind: "quota", at: malformedAt, runCount: 2, reason: "Provider quota", failureClass: "usage_limit" })
  const doneAt = malformedAt + delay
  item("assistant_message", { text: "done" }, doneAt)
  await both({ kind: "progress", at: doneAt, runCount: 2 })
  db.run(`INSERT INTO ${p}runtime_requests VALUES ('t','pending')`)
  await until(() => hear.word(r)?.state === "ask")
  for (const approval of [false, true]) {
    shown({ pendingRequestCount: 1, pendingApprovalCount: Number(approval) })
    const result = await look(r)
    assert.equal(result.state, "asks")
    assert.equal(!!result.approval, approval)
    assert.equal(result.provider, undefined)
  }
  db.exec(`DELETE FROM ${p}runtime_requests; UPDATE ${p}runs SET status='completed'`)
  shown({ status: "completed" })
  await until(() => hear.word(r)?.state === "done")
  assert.equal((await look(r)).text, "done")
  assert.equal((await look(r, true)).state, "done")
  assert.equal(hear.word(r)?.provider, undefined)
  console.log("Busy feed and direct lookup agree on scoped retries, resets, progress and request priority.")
  process.exit(0)
} catch (error) {
  console.error(error)
  process.exit(1)
}
