import assert from "node:assert/strict"
import { spyOn } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as servers from "../../src/servers.ts"
import { ready } from "../../src/t3.ts"
import type { Project, Server } from "../../src/types.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-ready-"))
const s = { id: "test", ssh: null } as Server
const p = { id: "work", name: "Work", url: home + "/repo" } as Project
let runs = 0
const run = spyOn(servers, "run").mockImplementation(async (_, script, env) => {
  runs++
  const child = Bun.spawn(["bash", "-c", script], {
    env: { ...process.env, ...env, HOME: home, PATH: home + ":" + process.env.PATH },
    stdout: "pipe", stderr: "pipe",
  })
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
  return { ok: !code, out, err }
})
try {
  writeFileSync(home + "/t3", "#!/bin/sh\nexit 0\n", { mode: 0o755 })
  const git = (...args: string[]) => {
    const r = Bun.spawnSync(["git", ...args], { cwd: home })
    assert.equal(r.exitCode, 0, r.stderr.toString())
    return r.stdout.toString().trim()
  }
  git("init", "-q", "-b", "main", "repo")
  const commit = () => git("-C", "repo", "-c", "user.name=test", "-c", "user.email=t@example.org", "commit", "--allow-empty", "-qm", "new")
  commit()
  await ready(s, p)
  const counts = [], times = []
  for (let i = 0; i < 3; i++) {
    commit()
    runs = 0
    const start = performance.now()
    await Promise.all(Array.from({ length: 15 }, () => ready(s, p)))
    times.push(Math.round(performance.now() - start))
    counts.push(runs)
    assert.equal(git("-C", "ichor/projects/work", "rev-parse", "origin/main"), git("-C", "repo", "rev-parse", "HEAD"))
  }
  console.log("15 simultaneous starts: refreshes=" + counts + " elapsed_ms=" + times)
  assert.deepEqual(counts, [1, 1, 1])
  runs = 0
  await Promise.all([ready(s, p), ready(s, p, true), ready(s, p, false, 1)])
  assert.equal(runs, 3)
} finally {
  run.mockRestore()
  rmSync(home, { recursive: true, force: true })
}
