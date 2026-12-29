/**
 * Proves all three Angel isolation fixes end-to-end across a real process restart:
 * 1. One quest = one branch: independent quests test and review on their own branches without pre-Angel main joins or batching.
 * 2. Persistent local TypeScript signing key: deploys/restarts keep running Angels alive and keep valid receipts intact.
 * 3. Parallel Angels on eligible owned workers + beta-gods (never rented machines), even when beta-gods is full.
 */
import assert from "node:assert/strict"
import { mock } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Kept } from "../../src/engine/kept.ts"
import type { Media, Task } from "../../src/types.ts"

const mode = process.argv[2] === "--child" ? process.argv[3] : undefined
if (!mode) {
  const home = mkdtempSync(join(tmpdir(), "ichor-angel-isolation-"))
  try {
    for (const step of ["seed", "restart"]) {
      const child = Bun.spawnSync([process.execPath, import.meta.path, "--child", step], {
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          TMPDIR: tmpdir(),
          ICHOR_HOME: home,
          ICHOR_TEST: "1",
          ICHOR_EMPTY: "1",
          ICHOR_REPO: home + "/origin.git",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_NOSYSTEM: "1",
        },
        stdout: "inherit",
        stderr: "inherit",
      })
      assert.equal(child.exitCode, 0, "angel-branch-isolation " + step)
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
  process.exit(0)
}

const home = process.env.ICHOR_HOME!
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
const at = Date.now()
const repo = home + "/work"
const origin = home + "/origin.git"
const { BALANCED, FLASH_ANGEL } = await import("../../src/model-sets.ts")
function shell(args: string[], env: Record<string, string> = {}) {
  const r = Bun.spawnSync(args, { cwd: repo, env: { ...process.env, ...env } })
  assert.equal(r.exitCode, 0, r.stderr.toString())
  return r.stdout.toString()
}
const git = (...args: string[]) => shell(["git", ...args]).trim()
const tree = (head: string) => git("rev-parse", head + "^{tree}")
function commit(file: string, content = "export const value = 1\n") {
  writeFileSync(repo + "/" + file, content)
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
  commit("base.ts")
  writeFileSync(home + "/automation-paused", "")
  writeFileSync(home + "/models.json", JSON.stringify({
    v: 1,
    servers: ["beta-gods", "delta", "husk", "a37-rented"].map(id => ({
      id, at, ok: true, more: 0,
      providers: [{
        id: "opencode", driver: "opencode", canRun: true, more: 0,
        models: [{ id: FLASH_ANGEL.slice("opencode/".length), key: FLASH_ANGEL, name: "Flash", maker: "DeepSeek", levels: [], favorite: false }],
      }],
    })),
  }))
}

const gitModule = await import("../../src/git.ts")
let mainMergesInJudging = 0
const localGit: typeof gitModule.git = async (_, script, env = {}) => {
  git("fetch", "-q", "origin")
  if (script.includes("git merge -q --no-edit")) mainMergesInJudging++
  return { ok: true, ready: true, out: shell(["bash", "-ec", script], { MAIN: "main", ...env }), err: "" }
}
mock.module("../../src/git.ts", () => ({ ...gitModule, git: localGit }))

const { busy, fails } = await import("../../src/quests.ts")
const { get, save, all } = await import("../../src/store.ts")
const { byAgent } = await import("../../src/servers.ts")
const { judging } = await import("../../src/engine/judging.ts")
const { markMainMoved } = await import("../../src/engine/turn.ts")
const { testTick, testing } = await import("../../src/engine/together.ts")
const { looks } = await import("../../src/engine/threads.ts")
const { validIchorTypecheck } = await import("../../src/ichor-typecheck.ts")
const { currentReview } = await import("../../src/ichor-review-proof.ts")

const p = save("project", {
  id: "isolated", name: "Ichor", url: origin, branch: "main", rule: "any",
  servers: [], push: "alone", fallback: "auto", models: { ...BALANCED, judge: FLASH_ANGEL },
})
const load = { at, online: true, cores: 16, load1: 0, freeGb: 20, totalGb: 32, diskGb: 100 }
const beta = save("server", { id: "beta-gods", on: true, only: "gods", ssh: "beta-gods", load: { ...load, cores: 7, freeGb: 3.5, totalGb: 4.93 } })
const delta = save("server", { id: "delta", on: true, ssh: "delta", load })
const husk = save("server", { id: "husk", on: true, ssh: "husk", load })
save("server", {
  id: "a37-rented", on: true, ssh: "rented.invalid", load: { ...load, cores: 4, freeGb: 6, totalGb: 8 },
  rented: { instance: "a37-rented", project: p.id, made: at, state: "awake", shop: true, answers: { [FLASH_ANGEL]: at } },
})
const now = (id: string) => get("quest", id) as Kept
const ok = (out = "") => ({ ok: true, out, err: "" })
const angelStarts: { server: string; base: string; branch: string }[] = []
let compilerRuns = 0
let retiredCount = 0
let reviewState: "running" | "completed" = "running"

byAgent.run = async (s, script, env, input) => {
  if (env.COMMIT) {
    const bases = (env.BASES ?? "").split(" ").filter(Boolean).map(b =>
      `@base-sha ${b} ${git("rev-parse", b)}\n@base-tree ${b} ${tree(b)}\n`).join("")
    return ok(`@commit-sha ${env.COMMIT}\n@commit-tree ${tree(env.COMMIT)}\n${bases}@prep-ok\n`)
  }
  if (env.COVERAGE) {
    compilerRuns++
    return ok(`@prepared ${env.KEY}\n@executed ${env.KEY}\n@prov 3\n@commit ${env.CHECKOUT}\n@tree ${tree(env.CHECKOUT!)}\n@code 0\n@late 0\n@ms 10\n@size 0\n@all \n@proof-done\n`)
  }
  if (env.CHECKOUT) {
    assert.equal(env.CMD, "bun deploy/tests/admin-coverage.ts")
    return ok(`@prov 3\n@commit ${env.CHECKOUT}\n@tree ${tree(env.CHECKOUT)}\n@code 0\n@late 0\n@ms 10\n@size 0\n@all \n@proof-done\n`)
  }
  if (env.INSTANCE) return ok("enabled")
  if (script.includes("git clone") || script.includes("thread settle")) return ok()
  if (script.includes("thread list")) return ok("[]")
  if (script.includes("thread start")) {
    assert.notEqual(s.id, "a37-rented", "Rented machine must never run an Angel")
    angelStarts.push({ server: s.id, base: env.BASE!, branch: env.BRANCH! })
    return ok(JSON.stringify({ threadId: `angel-${s.id}-${angelStarts.length}` }))
  }
  if (script.includes("thread show")) {
    return ok(JSON.stringify({
      thread: { link: "local", status: reviewState, runCount: 1 },
      messages: reviewState === "completed"
        ? [{ role: "assistant", text: JSON.stringify({ passed: true, evidence: ["ichor-tsc exited 0"] }) }]
        : [],
    }))
  }
  if (input.includes("interrupt") || script.includes("interrupt")) {
    retiredCount++
    return ok()
  }
  throw Error(`Unexpected command on ${s.id}: ${script.slice(0, 120)}`)
}

const snapshotFile = home + "/state.json"

if (mode === "seed") {
  // Beta-gods is full with another quest's Angel (4.93 GB home caps beta-gods at 1 turn).
  save("quest", {
    id: "q0", n: 0, project: p.id, title: "Busy on beta", goal: "Busy", state: "judging", round: 1, at: at - 10,
    judge: { thread: "busy-beta", server: beta.id, model: FLASH_ANGEL, branch: "ichor/q0-judge-flash-1", started: at, link: "local" },
  } as Kept)

  // Two independent quests on their own branches, with a newer unrelated commit already on main.
  git("checkout", "-qb", "ichor/q1", "main")
  const c1 = commit("feat1.ts")
  git("checkout", "-q", "main")
  git("checkout", "-qb", "ichor/q2", "main")
  const c2 = commit("feat2.ts")
  git("checkout", "-q", "main")
  commit("unrelated-main.ts")

  save("quest", { id: "q1", n: 1, project: p.id, title: "Quest 1", goal: "One", state: "judging", round: 1, at: at - 2, files: ["feat1.ts"] } as Kept)
  save("quest", { id: "q2", n: 2, project: p.id, title: "Quest 2", goal: "Two", state: "judging", round: 1, at: at - 1, files: ["feat2.ts"] } as Kept)

  // 1. judging() resolves each quest's own branch commit directly — ZERO merges with origin/main.
  await judging(p, now("q1"))
  await judging(p, now("q2"))
  assert.equal(now("q1").commit, c1)
  assert.equal(now("q2").commit, c2)
  assert.equal(mainMergesInJudging, 0, "judging() must not merge origin/main into quest branches")

  // Unrelated main movement does not block or reset either quest.
  markMainMoved(p, undefined, "unrelated deploy")
  await judging(p, now("q1"))
  await judging(p, now("q2"))
  assert.equal(now("q1").commit, c1)
  assert.equal(now("q2").commit, c2)

  // 2. testTick() starts BOTH quests independently in parallel across owned workers, each on its own branch commit.
  testTick(p)
  assert.deepEqual([...testing].sort(), ["q1", "q2"])
  const deadline = Date.now() + 15_000
  while ((testing.size || busy.size) && Date.now() < deadline) await Bun.sleep(5)
  assert.equal(fails.size, 0)
  assert.equal(now("q1").tested?.commit, c1)
  assert.deepEqual(now("q1").tested?.with, [1])
  assert.equal(now("q2").tested?.commit, c2)
  assert.deepEqual(now("q2").tested?.with, [2])
  assert.equal(compilerRuns, 2)

  // Key file persisted locally with 0600 permissions.
  const keyPath = join(home, "tsc-signing.key")
  assert.ok(existsSync(keyPath))
  assert.equal(statSync(keyPath).mode & 0o777, 0o600)

  // 3. Even though beta-gods is full, BOTH Angels start immediately in parallel on owned workers (delta/husk) on their own branch commits!
  await judging(p, now("q1"))
  await judging(p, now("q2"))
  assert.ok(now("q1").judge && [delta.id, husk.id].includes(now("q1").judge!.server))
  assert.ok(now("q2").judge && [delta.id, husk.id].includes(now("q2").judge!.server))
  assert.equal(angelStarts.length, 2)
  assert.equal(angelStarts[0]!.base, c1)
  assert.equal(angelStarts[1]!.base, c2)

  writeFileSync(snapshotFile, JSON.stringify({ quests: all("quest"), tasks: all("task"), media: all("media") }))
  console.log("seed OK: 2 quests tested & started Angels in parallel on owned workers", angelStarts)
} else {
  // Fresh process (simulating ichor-app deploy/restart): persisted key keeps receipts valid and running Angels alive!
  const saved: { quests: Kept[]; tasks: Task[]; media: Media[] } = JSON.parse(readFileSync(snapshotFile, "utf8"))
  for (const m of saved.media) save("media", m)
  for (const t of saved.tasks) save("task", t)
  for (const q of saved.quests) save("quest", q)

  for (const id of ["q1", "q2"]) {
    const q = now(id)
    assert.ok(validIchorTypecheck(q.proofs, q.tested?.commit, q.tested?.tree), `${id} tsc receipt must survive restart`)
    assert.ok(currentReview(q), `${id} active Angel must survive restart`)
    // Running judging() on the restarted process must NOT retire the active Angel or re-run tsc.
    await judging(p, q)
    assert.equal(now(id).judge?.thread, q.judge?.thread, `${id} Angel was killed across restart`)
  }
  assert.equal(retiredCount, 0)
  assert.equal(compilerRuns, 0)

  // Now complete both Angels after restart and verify both advance to pushing cleanly.
  reviewState = "completed"
  looks.clear()
  await judging(p, now("q1"))
  await judging(p, now("q2"))
  assert.equal(now("q1").state, "pushing")
  assert.equal(now("q2").state, "pushing")
  assert.equal(compilerRuns, 0)
  console.log("restart OK: both active Angels and tsc receipts survived restart and passed cleanly.")
}
