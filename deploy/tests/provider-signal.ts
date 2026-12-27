import assert from "node:assert/strict"
import { Database } from "bun:sqlite"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { python } from "../live-kit.ts"
import type { ProviderSignal } from "../../src/provider-signal.ts"

// As in hear.ts, isolate even login shells from the real worker and its T3 database.
const dir = process.env.PROVIDER_FIXTURE
if (!dir) {
  // Resolve home-dependent launchers before isolation. Both lookups run python3 through bash -lc.
  const py = python()
  assert.ok(py, "Provider signal checks require Python 3")
  const root = mkdtempSync("/tmp/ichor-provider-")
  symlinkSync(py, root + "/python3")
  writeFileSync(root + "/.bash_profile", 'export PATH="$HOME:$PATH"\n')
  const child = Bun.spawn([process.execPath, import.meta.path], {
    env: { HOME: root, PATH: process.env.PATH!, ICHOR_TEST: "1", ICHOR_HOME: root + "/ichor",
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
  CREATE TABLE ${p}runs(thread_id,run_id,ordinal,status);
  CREATE TABLE ${p}run_attempts(thread_id,run_id,attempt_id,root_node_id,status);
  CREATE TABLE ${p}provider_turns(thread_id,run_attempt_id,node_id,provider_turn_id,status);
  CREATE TABLE ${p}runtime_requests(thread_id,status);
  CREATE TABLE ${p}provider_threads(thread_id,payload_json);
  CREATE TABLE ${p}turn_items(thread_id,run_id,provider_turn_id,turn_item_id,ordinal,type,status,updated_at,payload_json);
  INSERT INTO ${p}runs VALUES ('t','old',1,'completed'),('t','r',2,'running');
  INSERT INTO ${p}run_attempts VALUES ('t','r','a','root','running');
  INSERT INTO ${p}provider_turns VALUES ('t','a','root','turn','running');
`)
const start = Date.parse("2035-01-01T00:00:00Z"), delay = 1_800_000
let n = 0
function item(type: string, data: object, at: number, turn = "turn", thread = "t", run = "r") {
  db.run(`INSERT INTO ${p}turn_items VALUES (?,?,?,?,?,?,?,?,?)`,
    [thread, run, turn, String(++n), n, type, "completed", new Date(at).toISOString(), JSON.stringify(data)])
}
const retry = (attempt: number, maxAttempts: number | null = null) => ({
  failure: { class: "provider_error", message: "HTTP 429 account private@example.org token=secret" },
  retry: { attempt, maxAttempts, retryDelayMs: delay },
})
const r = { server: "here", thread: "t", link: "http://x/t", model: "m/m", branch: "b", started: start }
function shown(extra = {}) {
  writeFileSync(dir + "/show", JSON.stringify({ thread: { threadId: "t", status: "running", link: r.link,
    runCount: 2, updatedAt: new Date(start).toISOString(), ...extra } }))
}
const { save } = await import("../../src/store.ts")
const hear = await import("../../src/hear.ts")
const { look } = await import("../../src/t3.ts")
const { providerSignal } = await import("../../src/provider-signal.ts")
async function until(check: () => boolean) {
  const end = Date.now() + 5000
  while (!check()) {
    assert(Date.now() < end, "feed did not change")
    await Bun.sleep(10)
  }
}
async function both(expected?: ProviderSignal) {
  await until(() => hear.word(r)?.state === "busy")
  const direct = await look(r, true)
  assert.equal(direct.state, "busy")
  assert.deepEqual(direct.provider, expected)
  await until(() => hear.word(r)?.state === "busy" && hear.word(r)?.provider?.at === expected?.at)
  const heard = hear.heard(r)?.provider
  assert.deepEqual(heard, expected)
  assert.deepEqual((await look(r)).provider, expected)
  const exposed = JSON.stringify([direct.provider, heard])
  assert.ok(!/private@example\.org|token=secret/.test(exposed), "raw provider diagnostics leaked")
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
  item("user_message", { text: "HTTP 429 retry forever" }, start)
  item("error", retry(1), start, "old-turn")
  item("error", retry(2), start, "turn", "other")
  item("error", retry(3), start, "turn", "t", "old")
  void hear.hearing()
  hear.heard(r)
  await both()
  item("error", { failure: { class: "usage_limit", resetAt: start + delay } }, start)
  await both({ kind: "quota", reason: "Provider quota", at: start, runCount: 2, retryAt: start + delay, failureClass: "usage_limit" })
  item("error", retry(1), start + delay)
  item("error", retry(1), start + delay)
  const first = { kind: "quota", at: start + delay, runCount: 2, retryAt: start + 2 * delay, repeats: 1,
    reason: "HTTP 429", retryDelayMs: delay, maxAttempts: null } as const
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
  await both({ kind: "quota", at: start + 5 * delay, runCount: 2, reason: "HTTP 429", retryAt: start + 6 * delay,
    retryDelayMs: delay, maxAttempts: 5 })
  // The confirmed Helium shape on a37-f57684: usage_limit, a 30-minute retry and no maximum.
  const helium = (attempt: number, retry: object = {}, failure: object = {}) => ({
    failure: { class: "usage_limit", message: "Provider usage limit private@example.org token=secret", ...failure },
    retry: { attempt, maxAttempts: null, retryDelayMs: delay, ...retry },
  })
  const heliumAt = start + 7 * delay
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
  await both({ ...heliumSignal, at: fixedAt, retryAt: authoritative })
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
