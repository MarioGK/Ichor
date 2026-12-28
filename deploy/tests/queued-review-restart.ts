/** Run with Bun, including on 4035abdfa. Only the remote transports are fixtures. */
import assert from "node:assert/strict"
import { mock } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Kept } from "../../src/engine/kept.ts"
import type { Media, Task } from "../../src/types.ts"

// Owner's Dec 28 UTC timeline. These labels drive events, never elapsed-time assertions.
const ready = ["02:37:54", "03:01:13", "03:21:00", "03:37:43"]
const deployed = ["02:44:37", "03:05:15", "03:21:50", "03:42:26"]
const mode = process.argv[2] === "--review-child" ? process.argv[3] : undefined
if (!mode) {
  console.log("Local Git and engine, simulated worker and Flash responses")
  console.log("Owner timeline UTC Dec 28", { ready, deployed, firstAngel: "04:17:27" })
  for (const rotate of [false, true]) {
    const home = mkdtempSync(join(tmpdir(), "ichor-review-"))
    try {
      const run = (step: string, rotateKey = false) => {
        if (rotateKey) rmSync(home + "/tsc-signing.key", { force: true })
        const child = Bun.spawnSync([process.execPath, import.meta.path, "--review-child", step], {
          env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: tmpdir(),
            ICHOR_HOME: home, ICHOR_TEST: "1",
            ICHOR_EMPTY: "1", ICHOR_REPO: home + "/origin.git", ROTATE: String(rotateKey),
            GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
          stdout: "inherit", stderr: "inherit",
        })
        assert.equal(child.exitCode, 0, "review restart " + step)
      }
      run("seed")
      if (!rotate) {
        // Normal deploys keep the local tsc signing key: receipts and waiting reviews survive 4 restarts with zero recompiles.
        for (const step of ["1", "2", "3", "4"]) run(step, false)
      } else {
        // Rotating the local signing key invalidates prior receipts and exercises checkpoint refresh and negative rejections.
        run("1", true)
        for (const step of ["stale", "malformed", "requirements", "incomplete", "failed"]) run(step, true)
      }
    } finally { rmSync(home, { recursive: true, force: true }) }
  }
  process.exit(0)
}

const home = process.env.ICHOR_HOME!
assert(home && home.startsWith(join(tmpdir(), "ichor-review-")) && process.env.ICHOR_TEST === "1")
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
const rotate = process.env.ROTATE === "true"
const cycle = Number(mode)
const negative = mode !== "seed" && !cycle
const at = Date.now()
const repo = home + "/work"
const origin = home + "/origin.git"
const members = [2]
const command = "bun ordinary.ts"
const { BALANCED, FLASH_ANGEL } = await import("../../src/model-sets.ts")
function shell(args: string[], env: Record<string, string> = {}) {
  const r = Bun.spawnSync(args, { cwd: repo, env: { ...process.env, ...env } })
  assert.equal(r.exitCode, 0, r.stderr.toString())
  return r.stdout.toString()
}
const git = (...args: string[]) => shell(["git", ...args]).trim()
const tree = (head: string) => git("rev-parse", head + "^{tree}")
function commit(file: string) {
  writeFileSync(repo + "/" + file, "export const value = 1\n")
  git("add", file)
  git("commit", "-qm", file)
  git("push", "-q", "origin", "HEAD")
  return git("rev-parse", "HEAD")
}
if (mode === "seed") {
  mkdirSync(repo)
  git("init", "-q", "--bare", "-b", "main", origin)
  git("init", "-q", "-b", "main")
  git("config", "user.email", "test@example.invalid")
  git("config", "user.name", "Fixture")
  git("remote", "add", "origin", origin)
  commit("ordinary.ts")
  writeFileSync(home + "/automation-paused", "")
  writeFileSync(home + "/models.json", JSON.stringify({ v: 1, servers: ["beta-gods", "worker"].map(id => ({
    id, at, ok: true, more: 0, providers: [{ id: "opencode", driver: "opencode", canRun: true, more: 0,
      models: [{ id: FLASH_ANGEL.slice("opencode/".length), key: FLASH_ANGEL, name: "Flash", maker: "DeepSeek", levels: [], favorite: false }] }],
  })) }))
}
const counts = { joins: 0, ordinary: 0, worker: 0, compiler: 0, reviews: 0, pushes: 0 }
const compiled: string[] = []
const gitModule = await import("../../src/git.ts")
// Execute the engine's own join and release scripts against a private bare remote.
const local: typeof gitModule.git = async (_, script, env = {}) => {
  assert.equal(git("remote", "get-url", "origin"), origin)
  git("fetch", "-q", "origin")
  if (env.LIST || env.CARS !== undefined || env.N) counts.joins++
  if (env.BASE && env.COMMIT) {
    counts.pushes++
    assert.equal(compiled.at(-1), env.COMMIT)
    assert(validIchorTypecheck(now().proofs, env.COMMIT, tree(env.COMMIT)))
  }
  return { ok: true, ready: true, out: shell(["bash", "-ec", script], { MAIN: "main", ...env }), err: "" }
}
mock.module("../../src/git.ts", () => ({ ...gitModule, git: local }))
const { busy, fails } = await import("../../src/quests.ts")
const { get, save, all, remove } = await import("../../src/store.ts")
const { byAgent, room } = await import("../../src/servers.ts")
const { judging } = await import("../../src/engine/judging.ts")
const { markMainMoved } = await import("../../src/engine/turn.ts")
const { testTick, testing } = await import("../../src/engine/together.ts")
const { land } = await import("../../src/engine/land.ts")
const { candidate } = await import("../../src/ichor-review-proof.ts")
const { validIchorTypecheck, ICHOR_TSC_ID } = await import("../../src/ichor-typecheck.ts")
const p = save("project", { id: "isolated", name: "Ichor", url: origin, branch: "main", rule: "only",
  servers: ["worker"], push: "alone", fallback: "auto", models: { ...BALANCED, judge: FLASH_ANGEL } })
const load = { at, online: true, cores: 8, load1: 0, freeGb: 16, totalGb: 32, diskGb: 100 }
save("server", { id: "worker", on: true, ssh: "worker", load })
const beta = save("server", { id: "beta-gods", on: true, only: "gods", ssh: "beta-gods", load: { ...load, freeGb: 4, totalGb: 5 } })
const now = (n = 2) => get("quest", "q" + n) as Kept
const put = (q: Kept) => save("quest", q)
const ordinary = (q: Kept) => q.proofs?.find(pr => pr.what.run === command)
const receipt = (q: Kept) => q.proofs?.find(pr => pr.id === ICHOR_TSC_ID)?.now?.key
const order = () => all("quest").map(q => [q.n, q.priority])
const ok = (out = "") => ({ ok: true, out, err: "" })
byAgent.run = async (s, script, env, input) => {
  if (s.id === "worker" && (env.COMMIT || env.CHECKOUT)) {
    counts.worker++
    if (env.COMMIT) {
      const bases = (env.BASES ?? "").split(" ").filter(Boolean).map(b =>
        `@base-sha ${b} ${git("rev-parse", b)}\n@base-tree ${b} ${tree(b)}\n`).join("")
      return ok(`@commit-sha ${env.COMMIT}\n@commit-tree ${tree(env.COMMIT)}\n${bases}@prep-ok\n`)
    }
    const head = env.CHECKOUT!
    if (env.COVERAGE) {
      assert.equal(env.CMD, "bun x tsc --noEmit")
      assert.equal(env.EXPECTED_TREE, tree(head))
      counts.compiler++
      compiled.push(head)
      if (mode === "requirements") put({ ...now(), reviewTask: 2, goal: "Changed during verification" })
      if (mode === "incomplete") return ok("@prov 3\n")
    } else {
      assert.equal(env.CMD, command)
      counts.ordinary++
    }
    const bad = env.COVERAGE && mode === "failed"
    const body = Buffer.from(bad ? "part2.ts(1,1): error TS2322: incompatible type" : "")
    const stages = env.COVERAGE ? `@prepared ${env.KEY}\n@executed ${env.KEY}\n` : ""
    return ok(stages + `@prov 3\n@commit ${head}\n@tree ${tree(head)}\n@code ${bad ? 2 : 0}\n@late 0\n@ms 10\n` +
      `@size ${body.length}\n@all ${body.toString("base64")}\n@proof-done\n`)
  }
  assert(s.id === beta.id || s.id === "worker")
  if (env.INSTANCE) return ok(s.id === beta.id ? "enabled" : "disabled")
  if (script.includes("git clone") || script.includes("thread settle")) return ok()
  if (script.includes("thread list")) return ok("[]")
  if (script.includes("thread start")) {
    counts.reviews++
    assert.equal(`${env.PROVIDER}/${env.MODEL}`, FLASH_ANGEL)
    assert.equal(env.BASE, now().tested?.commit)
    assert(candidate(now()) && input.includes("[ichor-tsc]") && input.includes(command))
    return ok(JSON.stringify({ threadId: "review" }))
  }
  if (script.includes("thread show")) return ok(JSON.stringify({
    thread: { link: "local", status: "completed", runCount: 1 },
    messages: [{ role: "assistant", text: JSON.stringify({ passed: true, evidence: ["ichor-tsc exited 0"] }) }],
  }))
  if (input.includes("interrupt")) return ok()
  throw Error("Unexpected beta transport")
}
async function workshop() {
  testTick(p)
  const deadline = Date.now() + 15_000
  while (testing.size || busy.size) {
    assert(Date.now() < deadline, "workshop did not drain")
    await new Promise<void>(resolve => setImmediate(resolve))
  }
  assert.equal(fails.size, 0)
}
function report(event: string) {
  const { tested, provedCommit, moved } = now()
  console.log("Engine", JSON.stringify({ event, mode, pid: process.pid, tested: tested ?? null,
    provedCommit: provedCommit ?? null, moved: !!moved, queue: order(), ...counts }))
}
type Snapshot = { quests: Kept[]; tasks: Task[]; media: Media[]; totals: typeof counts }
const file = home + "/queue.json"
let totals = { ...counts }
function checkpoint(index: number) {
  for (const key of Object.keys(counts) as (keyof typeof counts)[]) totals[key] += counts[key]
  const expectedCompiler = rotate ? index + 1 : 1
  assert.deepEqual([totals.joins, totals.ordinary, totals.compiler, totals.reviews], [1, 1, expectedCompiler, 0])
  console.log("Queued totals", totals)
  const data = JSON.stringify({ quests: all("quest"), tasks: all("task"), media: all("media"), totals })
  writeFileSync(file, data)
  if (!index) writeFileSync(home + "/first.json", data)
}
async function waitInLine() {
  assert.equal(room(beta), 0)
  for (const n of members) {
    await judging(p, now(n))
    assert(now(n).wait && !now(n).judge && candidate(now(n)), "verified and waiting for beta")
  }
  assert.equal(counts.reviews, 0)
}
async function deploy(index: number) {
  report("ready " + ready[index])
  git("checkout", "-q", "main")
  const main = commit("unrelated" + index + ".ts")
  markMainMoved(p, undefined, "unrelated " + main.slice(0, 10))
  const calls = { ...counts }
  await waitInLine()
  assert.deepEqual(counts, calls)
  assert(now().moved)
  report("main " + main + " at " + deployed[index] + " eligible before restart")
}

if (mode === "seed") {
  put({ id: "q1", n: 1, project: p.id, title: "Earlier", goal: "Earlier", state: "judging", round: 1,
    at: at - 3, priority: "high", judge: { thread: "busy", server: beta.id, model: FLASH_ANGEL, started: at, link: "local" } })
  for (const n of members) {
    git("checkout", "-qb", "ichor/q" + n, "main")
    const file = "part" + n + ".ts"
    const head = commit(file)
    put({ id: "q" + n, n, project: p.id, title: "Quest " + n, goal: "Check", state: "judging", round: 1,
      at: at - 4 + n, priority: n === 2 ? "normal" : "low", files: [file], commit: head })
    save("task", { id: "q" + n + "-1", n: 1, quest: "q" + n, title: "Build", brief: "Check",
      role: "builder", files: [file], state: "done", tries: 1, after: [],
      proofs: [{ id: "P1", state: "waits", what: { run: command } }] })
  }
  await workshop()
  const q = now()
  assert.deepEqual(q.tested?.with, members)
  assert.equal(q.tested?.tree, tree(q.tested!.commit))
  assert.equal(q.tested!.commit, q.commit)
  assert.equal(ordinary(q)?.state, "ok")
  assert.equal(ordinary(q)?.now?.commit, q.tested!.commit)
  await waitInLine()
  await deploy(0)
  checkpoint(0)
} else {
  const saved: Snapshot = JSON.parse(readFileSync(negative ? home + "/first.json" : file, "utf8"))
  totals = saved.totals
  const queue = [[1, "high"], [2, "normal"]]
  for (const q of saved.quests) put(structuredClone(q))
  for (const t of saved.tasks) save("task", t)
  for (const m of saved.media) save("media", m)
  assert.deepEqual(order(), queue)
  const initial = saved.quests.find(q => q.n === 2)!
  const checked = initial.tested!
  if (!rotate) {
    assert(validIchorTypecheck(now().proofs, checked.commit, checked.tree), "persisted local receipt must survive restart")
    assert(candidate(now()))
    await judging(p, now())
    assert(now().wait && !now().judge && candidate(now()))
    await workshop()
    assert.deepEqual(compiled, [])
    assert.equal(counts.worker, 0)
    assert.equal(counts.joins, 0)
    assert.equal(counts.ordinary, 0)
    assert.deepEqual(order(), queue)
    await waitInLine()
    if (cycle < 4) await deploy(cycle)
    checkpoint(cycle)
    if (cycle === 4) {
      put({ ...now(1), state: "delivered", judge: { ...now(1).judge!, ended: Date.now() } })
      assert(room(beta) > 0)
      for (const q of all("quest")) if (q.state === "judging") await judging(p, q as Kept)
      assert.equal(now().judge?.model, FLASH_ANGEL)
      assert.equal(counts.reviews, 1)
      assert.deepEqual(order(), queue)
      report("04:17:27 first Flash admission")
      await judging(p, now())
      assert.equal(now().passed, initial.commit)
      assert.equal(now().state, "pushing")
      const main = git("rev-parse", "origin/main")
      assert.notEqual(main, checked.base)
      await land(p)
      const released = git("rev-parse", "origin/main")
      assert.notEqual(released, checked.commit)
      assert.notEqual(released, main)
      git("merge-base", "--is-ancestor", main, released)
      git("merge-base", "--is-ancestor", initial.commit!, released)
      assert.deepEqual(compiled, [released])
      assert.equal(now().tested?.base, main)
      assert.equal(now().tested?.commit, released)
      assert.equal(now().tested?.tree, tree(released))
      assert.deepEqual([counts.joins, counts.pushes, counts.reviews], [1, 1, 1])
      report("final joined verification and local release")
    }
    process.exit(0)
  }
  assert(!validIchorTypecheck(now().proofs, checked.commit, checked.tree), "rotated key must invalidate prior receipt")
  assert(!candidate(now()))
  if (mode === "stale" || mode === "malformed") {
    const proofs = structuredClone(now().proofs!)
    const proof = proofs.find(pr => pr.what.run === command)!
    if (mode === "stale") proof.now!.commit = checked.base!
    else delete proof.now
    put({ ...now(), proofs })
  }
  await judging(p, now())
  report("first judging tick before workshop")
  if (!negative && !now().tested) {
    assert.equal(now().provedCommit, undefined)
    assert(now().moved)
    assert.deepEqual([counts.worker, counts.joins, counts.reviews], [0, 0, 0])
    assert.fail("Lost tested and provedCommit on key rotation with moved=true and zero worker calls")
  }
  assert(!now().judge && !now().passed && !counts.reviews)
  if (!negative) {
    assert.deepEqual(now().tested, checked)
    assert.equal(now().provedCommit, initial.commit)
    assert(now().moved)
    assert.equal(counts.worker, 0)
    assert(!candidate(now()), "review became eligible without a new receipt")
  }
  if (negative && !["requirements", "incomplete", "failed"].includes(mode)) {
    // Invalid checkpoint must be discarded immediately on judging(), never admitted to compiler-only refresh.
    assert(!now().tested && !now().provedCommit && !now().reviewCheckpoint, "invalid checkpoint was not cleared")
    assert(!candidate(now()) && !now().passed && !now().judge)
    assert.equal(counts.reviews + counts.pushes, 0)
    await workshop()
    // Full sift path ran (joins === 1), proving compiler-only refresh was rejected.
    assert.equal(counts.joins, 1)
    console.log("Rejected invalid checkpoint", mode)
  } else if (negative) {
    await workshop()
    report("after workshop")
    assert.deepEqual(compiled, [checked.commit])
    assert.equal(counts.ordinary + counts.joins, 0)
    if (mode === "requirements") assert.equal(now().reviewTask, 2)
    if (mode === "incomplete") assert.equal(now().round, initial.round)
    if (mode === "failed") assert(now().findings?.some(f => f.text.includes("TS2322")) || now().state === "working")
    assert(!candidate(now()) && !now().passed && !now().judge)
    assert.equal(counts.reviews + counts.pushes, 0)
    console.log("Rejected", mode)
  } else {
    await workshop()
    report("after workshop")
    assert.deepEqual(compiled, [checked.commit])
    for (const n of members) {
      const before = saved.quests.find(q => q.n === n)!
      const q = now(n)
      assert.equal(q.commit, before.commit)
      assert.equal(q.provedCommit, before.commit)
      assert.deepEqual(q.tested, before.tested)
      assert.deepEqual(ordinary(q), ordinary(before))
      assert(receipt(q) !== receipt(before), "compiler receipt was replayed")
      assert(validIchorTypecheck(q.proofs, checked.commit, checked.tree))
      assert(q.moved && candidate(q))
    }
    console.log("Fresh compiler receipt verified after key rotation", checked.commit, "members", members)
    assert.deepEqual(order(), queue)
    await waitInLine()
    checkpoint(cycle)
  }
}
