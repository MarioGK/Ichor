import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import type { Project } from "../../src/types.ts"

const folder = mkdtempSync("/tmp/ichor-part-refs-")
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
  const { git } = await import("../../src/git.ts")
  const { partRefs } = await import("../../src/engine/part-refs.ts")
  const { byAgent } = await import("../../src/servers.ts")
  const { save } = await import("../../src/store.ts")
  const project: Project = {
    id: "parts", name: "Parts", url: bare, branch: "main", rule: "any", servers: [], push: "ask",
    models: { god: "", leader: "", party: "", judge: "", helper: "" },
  }
  save("server", { id: "own", ssh: null, on: true,
    load: { at: Date.now(), online: true, cores: 4, load1: 0, freeGb: 8, totalGb: 16, diskGb: 100 } })
  mkdirSync(work)
  command("init", "--bare", "-b", "main", bare)
  command("init", "-b", "main")
  command("commit", "--allow-empty", "-qm", "main")
  const base = command("rev-parse", "HEAD")
  command("remote", "add", "origin", bare)
  command("push", "origin", "main", "main:refs/heads/quest")
  const tasks = ["task-1", "task-2", "task-3", "task-4"]
  const commits = tasks.map(branch => {
    command("switch", "-qC", branch, base)
    command("commit", "--allow-empty", "-qm", branch)
    command("push", "origin", branch)
    return command("rev-parse", "HEAD")
  })

  let fetches = 0, calls = 0, unavailable = false
  const fetchDelay = process.env.ICHOR_TIMES ? 80 : 0
  byAgent.run = async (_, script, vars) => {
    calls++
    if (unavailable) return { ok: false, out: "", err: "No connection" }
    if (script.includes("git fetch -q --prune origin")) fetches++
    const local = script.replace("git fetch -q --prune origin", `sleep ${fetchDelay / 1000}; git fetch -q --prune origin`)
    const proc = Bun.spawn(["bash", "-c", local], { env: { ...env, ...vars }, stdout: "pipe", stderr: "pipe" })
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
    return { out, err, ok: code === 0 }
  }
  const expected = commits.map(commit => ({ ready: true, commit, base, qhead: undefined }))
  const before = async () => Promise.all(tasks.map(async T => {
    const result = await git(project, `c=$(git rev-parse -q --verify "refs/remotes/origin/$T")
echo "@commit $c"
echo "@base $(git merge-base "$c" "origin/$B")"`, { T, B: "quest" })
    assert.ok(result.ready && result.ok, result.err)
    return { ready: true, commit: /^@commit (\S+)$/m.exec(result.out)?.[1], base: /^@base (\S+)$/m.exec(result.out)?.[1], qhead: undefined }
  }))
  const after = () => Promise.all(tasks.map(task => partRefs(project, "quest", task)))
  assert.deepEqual(await after(), expected)
  for (let i = 0; i < (fetchDelay ? 3 : 1); i++) {
    const rounds = i % 2 ? [["batched", after, 1], ["individual", before, 4]] as const
      : [["individual", before, 4], ["batched", after, 1]] as const
    for (const [label, resolve, expectedFetches] of rounds) {
      const start = performance.now(), earlier = fetches, earlierCalls = calls
      assert.deepEqual(await resolve(), expected)
      assert.equal(fetches - earlier, expectedFetches)
      assert.equal(calls - earlierCalls, expectedFetches)
      console.log(`${label}: ${expectedFetches} fresh fetches, ${(performance.now() - start).toFixed(1)} ms`)
    }
  }

  // Exercise a changed remote after the first read. An omitted ref is isolated from its peers.
  command("switch", "-q", "task-1")
  command("commit", "--allow-empty", "-qm", "new builder result")
  const newer = command("rev-parse", "HEAD")
  command("push", "origin", "task-1", ":task-2")
  assert.deepEqual(await Promise.all([partRefs(project, "quest", "task-1"), partRefs(project, "quest", "task-2"),
    partRefs(project, "quest", "task-3"), partRefs(project, "missing-quest", "")]), [
    { ready: true, commit: newer, base, qhead: undefined },
    { ready: true, commit: undefined, base: undefined, qhead: base },
    expected[2],
    { ready: true, commit: undefined, base: undefined, qhead: undefined },
  ])
  unavailable = true
  assert.deepEqual(await Promise.all(tasks.map(task => partRefs(project, "quest", task))),
    tasks.map(() => ({ ready: false, err: "No connection" })))
  console.log("Fresh builder commits and merge bases survived batching, deletion and transport failure.")
} finally {
  rmSync(folder, { recursive: true, force: true })
}
