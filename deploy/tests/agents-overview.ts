/** Real cookie/session boundary with a private store and no automation or worker I/O. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import type { AgentOverview, OverviewRow } from "../../src/agents/overview.ts"
import { fakeTs } from "../fake-ts.ts"
import { started } from "../pace.ts"
import { freePort } from "../side.ts"

const home = mkdtempSync("/tmp/ichor-overview-")
writeFileSync(home + "/automation-paused", "")
const ts = fakeTs()
const port = freePort(), origin = "http://127.0.0.1:" + port
const at = Date.now() - 1000
const start = () => Bun.spawn([process.execPath, "src/main.ts"], {
  cwd: import.meta.dir + "/../..", stdout: "ignore", stderr: "inherit",
  env: { PATH: process.env.PATH!, HOME: home, ICHOR_HOME: home, ICHOR_PORT: String(port),
    ICHOR_HOST: "127.0.0.1", ICHOR_OWNER: "owner@example.invalid", ICHOR_ORIGIN: origin,
    ICHOR_EMPTY: "1", ICHOR_DEV: "1", ...ts.env },
})
let app: ReturnType<typeof start> | undefined
const read = (user = "owner", suffix = "") => fetch(origin + "/agents/overview/current" + suffix,
  { headers: user ? { cookie: "ichor=" + user } : {} })
async function snapshot() {
  const response = await read()
  assert.equal(response.status, 200)
  assert.match(response.headers.get("cache-control") ?? "", /no-store/)
  const text = await response.text()
  assert.doesNotMatch(text, /PRIVATE|ghp_|transcript|thread|ssh|\.invalid|branch|picked|size|cut|room|link|why/)
  return JSON.parse(text) as AgentOverview
}

try {
  for (const id of ["owner", "manager", "member", "guest"]) {
    const email = id + "@example.invalid"
    ts.seed("user", { id, name: id, role: id === "owner" ? "owner" : "guest", email, at })
    ts.seedSession({ token: id, user: id, email })
  }
  const run = { thread: "PRIVATE-thread", server: "delta", model: "codex/astra:high", picked: "PRIVATE-picked",
    link: "https://PRIVATE.invalid", started: at - 500, seen: "PRIVATE-reply", branch: "PRIVATE-branch" }
  const kept = { ...run, transcript: "PRIVATE-file", cut: true, size: 98765, why: "PRIVATE-error", state: "done", ended: at }
  const models = { god: "PRIVATE", leader: "PRIVATE", party: "PRIVATE", judge: "PRIVATE", helper: "PRIVATE" }
  const project = { name: "PRIVATE", models, branch: "main", servers: [], rule: "any", push: "ask",
    url: "https://PRIVATE.invalid", members: [], expected: [] }
  ts.seed("project", { ...project, id: "bay", members: ["manager", "member"], owners: ["manager"],
    god: { ...run, ended: at }, memberGod: { ...run, started: at - 100, model: "PRIVATE" },
    godTurns: [kept, { ...kept, started: at - 200, room: "members", model: "PRIVATE" }] })
  ts.seed("project", { ...project, id: "lake" })
  ts.seed("project", { ...project, id: "PRIVATE-old", archived: at, godTurns: [kept] })
  const quest = { n: 7, title: "PRIVATE", goal: "PRIVATE", state: "working", round: 1, at }
  const builder = { ...kept, role: "builder", n: 1 }
  ts.seed("quest", { ...quest, id: "one", project: "bay", agents: [
    { ...builder, started: at - 900, ended: at - 600, state: "failed" },
    { ...builder, state: "running", ended: undefined },
    { ...kept, role: "check", n: 1, thread: "PRIVATE-check", state: "lost" },
    { ...kept, role: "leader", thread: "PRIVATE-leader", state: "stopped" },
  ], events: [
    { what: "again", n: 1, at: at - 650, cause: "limit", why: "PRIVATE-error" },
    { what: "again", n: 2, at: at - 610, cause: "merge" },
  ] })
  ts.seed("quest", { ...quest, id: "two", project: "lake", agents: [builder] })
  ts.seed("quest", { ...quest, id: "PRIVATE-orphan", project: "missing", agents: [builder] })
  ts.seed("quest", { ...quest, id: "PRIVATE-archived", project: "PRIVATE-old", agents: [builder] })
  const task = { quest: "one", title: "PRIVATE", brief: "PRIVATE", after: [], tries: 1, model: "PRIVATE-plan" }
  ts.seed("task", { ...task, id: "t1", n: 1, state: "running", run })
  ts.seed("task", { ...task, id: "t2", n: 2, state: "waiting" })
  ts.seed("task", { ...task, id: "t3", n: 3, state: "stuck", why: "PRIVATE" })
  ts.seed("task", { ...task, id: "t4", n: 4, state: "running", run: { ...run, thread: "PRIVATE-unknown",
    model: "ghp_" + "PRIVATE123456789", server: "root@PRIVATE.invalid", started: 0 } })
  ts.seed("task", { ...task, id: "t5", quest: "missing", n: 1, state: "waiting" })
  const load = { at, online: true, cores: 4, load1: 0, freeGb: 0, totalGb: 16 }
  const server = { ssh: "user@PRIVATE.invalid", on: true, quiet: "PRIVATE", load }
  ts.seed("server", { ...server, id: "delta" })
  ts.seed("server", { ...server, id: "disabled", on: false })
  ts.seed("server", { ...server, id: "stale", load: { ...load, at: at - 120000 } })
  ts.seed("server", { ...server, id: "offline", load: { ...load, online: false, error: "PRIVATE" } })
  ts.seed("server", { ...server, id: "unknown", load: undefined })

  app = start()
  await started(origin + "/health", app.exited)
  assert.equal((await read("")).status, 401)
  for (const user of ["manager", "member", "guest"]) {
    const response = await read(user)
    assert.equal(response.status, 404)
    assert.deepEqual(await response.json(), { wrong: "Nothing here." })
  }
  assert.equal((await read("owner", "/extra")).status, 404)
  const data = await snapshot()
  assert(data.at >= at && data.at <= Date.now())
  assert(!data.partial)
  assert.equal(new Set(data.rows.map(r => r.id)).size, data.rows.length)
  for (const r of data.rows) assert.match(r.id, /^[a-f0-9]{64}$/)
  const actual = data.rows.map(({ id, ...row }) => row)
  const base: Omit<OverviewRow, "id"> = { project: "bay", quest: "one", task: 1, role: "builder",
    state: "completed", model: run.model, provider: "codex", server: "delta", started: run.started, ended: at, reason: null, usage: [] }
  const unknown = { ...base, model: null, provider: null, server: null, started: null, ended: null }
  assert.deepEqual(new Set(actual), new Set([
    { ...base, state: "failed", started: at - 900, ended: at - 600, reason: "Usage limit" },
    { ...base, state: "running", ended: null },
    { ...base, state: "lost", role: "check", reason: "Server unavailable" },
    { ...base, state: "stopped", role: "leader", task: null },
    { ...base, project: "lake", quest: "two" },
    { ...base, role: "god", quest: null, task: null },
    { ...unknown, task: 2, state: "waiting" },
    { ...unknown, task: 4, state: "running" },
  ]))
  const unavailable = { at, online: false, load: null, freeGiB: null, totalGiB: null }
  assert.deepEqual(new Set(data.servers), new Set([
    { id: "delta", at, online: true, load: 0, freeGiB: 0, totalGiB: 16 },
    { ...unavailable, id: "disabled" }, { ...unavailable, id: "offline" },
    { ...unavailable, id: "stale", at: at - 120000 }, { ...unavailable, id: "unknown", at: null },
  ]))
  assert.deepEqual((await snapshot()).rows, data.rows)
  console.log("Owner session only, isolated attempts and waits, safe measurements and stable identities")
} finally {
  if (app) { app.kill(); await app.exited }
  await ts.close()
  rmSync(home, { recursive: true, force: true })
}
