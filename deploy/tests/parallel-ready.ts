import assert from "node:assert/strict"
import { spyOn } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as servers from "../../src/servers.ts"
import { ready } from "../../src/t3.ts"
import type { Project, Server } from "../../src/types.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-ready-"))
const s = { id: "test", ssh: null } as Server
const p = { id: "work", name: "Work", url: home + "/repo" } as Project
const shellQuote = (value: string) => "'" + value.replace(/'/g, "'\\''") + "'"
const outerT3 = join(home, "outer-t3")
const escapedLog = join(home, "escaped.log")
const isolatedLog = join(home, "isolated.log")
const isolatedT3 = join(home, ".t3")
const previousT3Home = process.env.T3CODE_HOME
let runs = 0
const run = spyOn(servers, "run").mockImplementation(async (_, script, env) => {
  runs++
  const child = Bun.spawn(["bash", "-c", script], {
    env: {
      ...process.env, ...env,
      HOME: home,
      T3CODE_HOME: isolatedT3,
      PATH: home + ":" + process.env.PATH,
    },
    stdout: "pipe", stderr: "pipe",
  })
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
  return { ok: !code, out, err }
})
try {
  process.env.T3CODE_HOME = outerT3
  mkdirSync(isolatedT3, { recursive: true })
  writeFileSync(join(home, "t3"), `#!/bin/sh\necho "$*" >> ${shellQuote(isolatedLog)}\nexit 0\n`, { mode: 0o755 })
  writeFileSync(isolatedLog, "")
  mkdirSync(join(outerT3, "userdata"), { recursive: true })
  mkdirSync(join(outerT3, "runtime/versions/probe"), { recursive: true })
  writeFileSync(join(outerT3, "userdata/server-runtime.json"), JSON.stringify({ serverVersion: "probe" }))
  writeFileSync(join(outerT3, "runtime/versions/probe/t3"), `#!/bin/sh\necho "$*" >> ${shellQuote(escapedLog)}\nexit 0\n`, { mode: 0o755 })
  writeFileSync(escapedLog, "")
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
  const escaped = readFileSync(escapedLog, "utf8").trim()
  assert.equal(escaped, "", `T3 runtime escaped the temporary fixture:\n${escaped}`)
  const calls = readFileSync(isolatedLog, "utf8").trim().split("\n").filter(Boolean)
  const additions = calls.filter(line => line.startsWith("project add "))
  assert.equal(additions.length, 3, `expected three isolated Project Add calls, got:\n${calls.join("\n")}`)
  for (const call of additions) {
    assert.ok(call.includes(join(home, "ichor/projects/work")), call)
    assert.ok(call.endsWith("--title Work"), call)
  }
} finally {
  if (previousT3Home === undefined) delete process.env.T3CODE_HOME
  else process.env.T3CODE_HOME = previousT3Home
  run.mockRestore()
  rmSync(home, { recursive: true, force: true })
}
