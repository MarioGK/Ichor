/** Detached offer with a failed shared proof and a completed, pushed author. */
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import type { Kept, KeptTask } from "../../src/engine/kept.ts"
import type { WorkerStart } from "../../src/engine/worker-start.ts"

const home = mkdtempSync("/tmp/ichor-unsent-")
Object.assign(process.env, { ICHOR_HOME: home, ICHOR_TEST: "1" })
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  await import("../../src/quests.ts")
  const { save, remove, get } = await import("../../src/store.ts")
  const { byAgent } = await import("../../src/servers.ts")
  const { titles } = await import("../../src/t3.ts")
  const { parkedRef } = await import("../../src/park.ts")
  const { sending } = await import("../../src/thread-sending.ts")
  const { taskBranch } = await import("../../src/engine/kept.ts")
  const { attemptKey } = await import("../../src/engine/worker-start.ts")
  const { pickupHold, preparePickup } = await import("../../src/engine/parked-pickup.ts")
  const { lookupReceipt, originOf } = await import("../../src/engine/legacy-start.ts")
  const { unsentRepairEvidence, repairStamp } = await import("../../src/engine/unsent-repair.ts")
  const root = home + "/ichor/projects/demo", url = home + "/remote.git", work = home + "/source"
  const env = { HOME: home, PATH: process.env.PATH!, GIT_CONFIG_NOSYSTEM: "1" }
  mkdirSync(root, { recursive: true })
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=test@example.invalid",
    ...args], { cwd: root, env, encoding: "utf8" }).trim()
  git("init", "-q", "--bare", url)
  git("init", "-q", "-b", "main")
  git("remote", "add", "origin", url)
  const B = "ichor/q100", branch = B + "-3-abcde", thread = "mcp:source"
  const commit = (name: string) => {
    git("commit", "-qm", name, "--allow-empty")
    return git("rev-parse", "HEAD")
  }
  const before = commit("before"), source = commit("author"), tip = commit("joined")
  git("worktree", "add", "-q", "-b", branch, work, source)
  git("push", "-q", "origin", source + ":refs/heads/" + branch, before + ":refs/heads/" + B)
  const model = "codex/gpt-6.3-astra:medium", at = Date.now() - 10000
  const p = save("project", { id: "demo", name: "Demo", branch: "main", url, rule: "only", servers: ["husk", "delta"],
    push: "ask", models: { party: model, leader: model, judge: model, helper: model, god: model } })
  const host = (id: string) => save("server", { id, on: true, ssh: id + ".invalid",
    load: { at: Date.now(), online: true, cores: 8, freeGb: 8, totalGb: 16, diskGb: 100, load1: 0 } })
  const husk = host("husk"), delta = host("delta")
  const run = { server: delta.id, thread, branch, model, link: "link", started: at + 10, ended: at + 20 }
  const q = save("quest", { id: "q", n: 100, project: p.id, state: "working", at, wished: at - 10,
    title: "Q", goal: "Repair", round: 5, starts: 1, commit: tip, words: ["wish"], threads: [thread],
    proofs: [{ id: "original", what: { run: "false" }, state: "bad" }],
    events: [{ what: "step", step: "start", n: 11, at: at + 30 }],
    agents: [{ ...run, role: "builder", n: 3, state: "done" }] } as Kept) as Kept
  const owner = save("task", { id: "author", quest: q.id, n: 3, title: "Author", brief: "Work", role: "builder",
    state: "done", tries: 1, after: [], run, commit: source, proved: source, result: "Delivered" } as KeptTask) as KeptTask
  const parked = { from: delta.id, branch, thread, said: '{"done":true,"result":"Delivered"}', unsentRepair: true as const }
  const repair: KeptTask = { id: "repair", quest: q.id, n: 11, title: "Repair failing proof", brief: "Fix", role: "repair",
    state: "waiting", after: [], tries: 0, wordsAt: 1, tested: true, why: "Failed proof", parked }
  const x: WorkerStart = { server: husk.id, model, phase: "lookup", origin: originOf(husk, p), key: attemptKey(q, repair),
    token: (at + 40).toString(16).padStart(12, "0") + "abcdef123456", title: titles.party(q, repair),
    branch: taskBranch(B, q, repair), base: "origin/" + B, had: 1 }
  x.lookupReceipt = lookupReceipt(x)
  const pending = { ...repair, workerStart: x, workerRepairs: { key: x.key, count: 2 } }
  const put = (t: KeptTask) => save("task", t) as KeptTask
  const probe = (t: KeptTask, current = () => true, quest = q) =>
    unsentRepairEvidence(p, quest, t, t.collisionRetry?.original ?? t.workerStart!, current)
  let changed = {}, stale = false, calls = 0
  byAgent.run = async (_, script, vars) => {
    calls++
    const ok = (out: string) => ({ ok: true, out, err: "" })
    if (script.includes("thread show")) return ok(JSON.stringify({
      thread: { threadId: thread, status: "completed", branch, activeRunId: null, pendingRequestCount: 0,
        worktreePath: work, latestRunId: "turn", runCount: 1, ...changed },
      messages: [{ role: "assistant", runId: "turn", text: parked.said }] }))
    if (script.includes("@terminal")) return ok("@terminal 1234567890abcdef")
    assert.ok(script.includes("git ls-remote") && !/git (fetch|push|reset|clone)/.test(script))
    const result = Bun.spawnSync(["bash", "-c", script], { cwd: root, env: { ...env, ...vars } })
    if (stale) put({ ...pending, tries: 1 })
    return { ok: result.exitCode === 0, out: result.stdout.toString(), err: result.stderr.toString() }
  }
  // Both refs match the stored receipts but the quest predates the author.
  const first = put(pending), earlier = save("quest", { ...q, commit: before } as Kept) as Kept
  assert.equal(await probe(first, () => true, earlier), undefined)
  assert.ok(calls >= 3, "the negative case reached Git")
  save("quest", q)
  git("push", "-q", "origin", tip + ":refs/heads/" + B)
  const digest = await probe(first)
  assert.match(digest ?? "", /^[0-9a-f]{64}$/)
  assert.equal(await probe(first, () => false), undefined)
  for (const patch of [{ role: "builder" }, { run }, { tries: 1 }, { together: true }, { wordsAt: 0 },
    { providerRecovery: { attempts: 1 } }, { proofTarget: tip }, { workerRepairs: { key: x.key, count: 3 } },
    { workerRepairs: { key: x.key, count: 1, pickup: { retryAt: 0, why: "failed" } } }])
    assert.equal(await probe(put({ ...pending, ...patch } as KeptTask)), undefined)
  for (const patch of [{ unsentRepair: false }, { snapshot: source }, { verifyTerminal: true }, { why: "timeout" },
    { thread: "other" }, { from: "husk" }, { branch: x.branch }, { said: '{"done":true,"result":"Different"}' }])
    assert.equal(await probe(put({ ...pending, parked: { ...parked, ...patch } } as KeptTask)), undefined)
  for (const patch of [{ phase: "submit" }, { lookupReceipt: "wrong" }, { token: "invalid" }, { had: 0 },
    { base: "origin/" + x.branch + "-parked" }, { key: "wrong" }]) {
    const intent = { ...x, ...patch } as WorkerStart
    if (patch.base || patch.key) intent.lookupReceipt = lookupReceipt(intent)
    assert.equal(await probe(put({ ...pending, workerStart: intent })), undefined)
  }
  put(first)
  for (const patch of [{ proved: undefined }, { proved: tip }, { result: "Other" }, { state: "running" }]) {
    put({ ...owner, ...patch } as KeptTask)
    assert.equal(await probe(first), undefined)
  }
  put(owner)
  put({ ...owner, id: "duplicate", n: 7 })
  assert.equal(await probe(first), undefined)
  remove("task", "duplicate")
  sending.set(thread, Promise.resolve())
  assert.equal(await probe(first), undefined)
  sending.delete(thread)
  for (changed of [{ activeRunId: "second" }, { runCount: 2 }, { pendingRequestCount: 1 }, { queuedMessageCount: 1 }])
    assert.equal(await probe(first), undefined)
  changed = {}
  stale = true
  assert.equal(await probe(first), undefined)
  stale = false
  put(first)
  const stamp = repairStamp(p, q, first, x)!
  const next = { ...first, workerStart: undefined, branchRetry: 1 }
  const queued: KeptTask = JSON.parse(JSON.stringify({ ...next, workerRepairs: { key: attemptKey(q, next), count: 3 },
    collisionRetry: { original: x, count: 3, at, wish: q.wished, fingerprint: stamp + ":" + digest + ":" + "a".repeat(64) } }))
  const target = taskBranch(B, q, queued)
  assert.equal(await probe(put(queued)), digest)
  assert.equal(pickupHold(q, queued), undefined)
  const prior = calls
  assert.deepEqual(await preparePickup(p, q, queued, target), { base: x.base, parked: false })
  assert.equal(calls, prior)
  assert.ok(pickupHold(q, { ...queued, providerRecovery: { attempts: 1 } } as KeptTask))
  assert.ok(pickupHold(q, { ...queued, collisionRetry: undefined }))
  assert.ok("wait" in await preparePickup(p, q, put({ ...queued, brief: "changed" }), target))
  const submit: WorkerStart = { ...x, key: attemptKey(q, queued), phase: "submit", branch: target,
    token: x.token.slice(0, 12) + "123456abcdef", lookupReceipt: undefined }
  assert.equal(await probe(put({ ...queued, workerStart: submit })), digest)
  assert.equal(await probe(put({ ...queued, workerStart: x })), undefined)
  put(queued)
  const edited = save("quest", { ...q, proofs: [] }) as Kept
  assert.equal(await probe(queued, () => true, edited), undefined)
  save("quest", q)
  writeFileSync(work + "/unsaved", "keep")
  assert.equal(await probe(queued), undefined)
  rmSync(work + "/unsaved")
  for (const ref of ["refs/heads/" + target + "-parked", parkedRef(parked)]) {
    git("push", "-q", "origin", tip + ":" + ref)
    assert.equal(await probe(queued), undefined)
    git("push", "-q", "origin", ":" + ref)
  }
  assert.equal(await probe(queued), digest)
  assert.equal(get("task", owner.id), owner)
  console.log("Detached repair: verified source and plain base, stable restart, third slot, stale and conflicting evidence blocked")
} finally {
  rmSync(home, { recursive: true, force: true })
}
