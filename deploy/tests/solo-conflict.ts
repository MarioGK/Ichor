/** A fresh release conflict and a restarted solo turn use a real bare Git remote. */
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Kept, KeptTask } from "../../src/engine/kept.ts"

const home = mkdtempSync(join(tmpdir(), "solo-conflict-"))
const work = join(home, "work"), bare = join(home, "origin.git")
const env = { HOME: home, ICHOR_HOME: join(home, "ichor"), ICHOR_TEST: "1", ICHOR_EMPTY: "1", PATH: process.env.PATH!,
  GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_ALLOW_PROTOCOL: "file",
  GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.invalid", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.invalid" }
try {
  Object.assign(process.env, env)
  delete process.env.TS_KEY
  delete process.env.TS_KEY_FILE
  const { drainEngine } = await import("../../src/quests.ts")
  const { land } = await import("../../src/engine/land.ts")
  const { turnTick } = await import("../../src/engine/turn.ts")
  const { judging } = await import("../../src/engine/judging.ts")
  const { testTick } = await import("../../src/engine/together.ts")
  const { tasksOf } = await import("../../src/engine/kept.ts")
  const { byAgent } = await import("../../src/servers.ts")
  const { get, save } = await import("../../src/store.ts")
  mkdirSync(work)
  const git = (...args: string[]) => execFileSync("git", args, { cwd: work, env, encoding: "utf8" }).trim()
  const refs = () => git("ls-remote", "--refs", "origin")
  const file = "Program.cs"
  const change = (text: string) => {
    writeFileSync(join(work, file), text)
    git("add", "."); git("commit", "-qm", text); git("push", "-q", "origin", "HEAD")
    return git("rev-parse", "HEAD")
  }
  git("init", "-q", "--bare", "-b", "main", bare)
  git("init", "-q", "-b", "main")
  git("remote", "add", "origin", bare)
  const base = change("base")
  git("switch", "-qc", "ichor/q103")
  const passed = change("quest")
  git("switch", "-q", "main")
  const main = change("another release")
  const p = save("project", { id: "p", name: "Test", url: bare, branch: "main", rule: "any", servers: [], push: "ask",
    models: { god: "", leader: "", party: "", judge: "", helper: "" } })
  save("server", { id: "own", ssh: null, on: true, load: { at: Date.now(), online: true, cores: 8, load1: 0, freeGb: 20, totalGb: 32, diskGb: 80 } })
  const id = "q103", current = () => get("quest", id) as Kept
  const repairs = () => (tasksOf(current()) as KeptTask[]).filter(t => t.role === "repair")
  const saveQuest = (q: Kept) => save("quest", q) as Kept
  save("task", { id: id + "-1", quest: id, n: 1, title: "Original", brief: "", state: "done", role: "builder",
    after: [], tries: 1, base, commit: passed, prove: [{ run: "printf checked" }] })
  saveQuest({ id, project: p.id, n: 103, state: "pushing", at: Date.now(), round: 2, title: "Conflict", goal: "Keep both changes",
    commit: passed, provedCommit: passed, passed, events: [{ at: Date.now(), what: "pushing" }] })
  let commands = 0, probes = 0, mode = "ok"
  byAgent.run = async (_, script, vars) => {
    if (vars.CMD) commands++
    if (script.includes("@solo ")) {
      probes++
      if (mode === "pause") saveQuest({ ...current(), state: "paused", before: "judging" })
      if (mode === "lost") return { ok: false, out: "@ready\n", err: "Worker disconnected", lost: true }
      if (mode === "partial") return { ok: true, out: `@ready\n@solo ${passed} ${main}\n${base}\0file\n@merge 1`, err: "" }
      if (mode === "truncated") return { ok: true, out: "@ready\n@solo " + passed, err: "" }
    }
    const worker = Bun.spawn(["bash", "-c", script], { env: { ...env, ...vars }, stdout: "pipe", stderr: "pipe" })
    const [out, err, code] = await Promise.all([new Response(worker.stdout).text(), new Response(worker.stderr).text(), worker.exited])
    return { ok: code === 0, out, err }
  }
  const original = refs()
  await land(p)
  assert.deepEqual(current().clash?.files, [file])
  turnTick(p)
  const held = current()
  assert(held.turn && !held.commit && held.passed === passed)
  await Promise.all([judging(p, held), judging(p, held)])
  testTick(p)
  await drainEngine(3000)
  console.log({ phase: "fresh", state: current().state, probes, commands, repairs: repairs().length, sameRefs: refs() === original })
  assert.equal(current().state, "working")
  assert.equal(commands, 0)
  assert.equal(repairs().length, 1)
  assert.deepEqual(repairs()[0]?.files, [file])
  assert(repairs()[0]?.merge)
  assert.equal(current().round, 2)
  assert.equal(current().provedCommit, undefined)
  assert.equal(refs(), original)
  const { remove } = await import("../../src/store.ts")
  remove("task", repairs()[0]!.id)
  const restart = { ...held, commit: passed, trying: { server: "own", commits: "103 " + passed, join: "" } }
  for (mode of ["lost", "truncated", "partial", "pause", "ok"]) {
    const restored = saveQuest(structuredClone(restart))
    testTick(p)
    await judging(p, restored)
    await drainEngine(3000)
    console.log({ mode, state: current().state, cause: current().wait?.cause, commands, repairs: repairs().length })
    assert.equal(commands, 0)
    assert.equal(current().state, mode === "pause" ? "paused" : mode === "ok" ? "working" : "judging")
    assert.equal(repairs().length, mode === "ok" ? 1 : 0)
    if (mode === "lost" || mode === "truncated" || mode === "partial") assert.equal(current().wait?.cause, "git")
    assert.equal(refs(), original)
  }
  remove("task", repairs()[0]!.id)
  const { soloConflict } = await import("../../src/engine/solo-conflict.ts")
  assert(!soloConflict(p, { ...restart, turn: { ...held.turn, with: [104] } }))
  assert(!soloConflict(p, { ...restart, state: "push?" }))
  assert(!soloConflict(p, { ...restart, state: "paused" }))
  assert(!soloConflict(p, { ...restart, passed: undefined }))
  assert(!soloConflict(p, { ...restart, commit: main }))
  git("switch", "-q", "ichor/q103")
  const replacement = change("replacement")
  const changed = refs()
  await judging(p, saveQuest(structuredClone(restart)))
  assert.equal(current().state, "judging")
  assert.equal(current().commit, replacement)
  assert.equal(current().provedCommit, undefined)
  assert.equal(repairs().length, 0)
  assert.equal(refs(), changed)
  git("switch", "-q", "main")
  change("base")
  const clean = refs()
  await judging(p, saveQuest({ ...restart, commit: replacement, passed: replacement }))
  assert.equal(current().state, "judging")
  assert.equal(current().turn, undefined)
  assert.equal(current().provedCommit, undefined)
  assert.equal(repairs().length, 0)
  assert.equal(refs(), clean)
  console.log("A changed branch and a resolved conflict stayed in review. No release or branch update.")
} finally { rmSync(home, { recursive: true, force: true }) }
