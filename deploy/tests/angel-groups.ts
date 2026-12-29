/** Exercise the production worker scripts against an isolated T3 MCP endpoint. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { Server } from "../../src/types.ts"

const home = mkdtempSync("/tmp/ichor-angel-groups-")
process.env.ICHOR_HOME = home
process.env.ICHOR_TEST = "1"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
const { runMcpSound } = await import("../../src/t3.ts")
const { byAgent } = await import("../../src/servers.ts")
const { groupOf, ensureReviewGroup } = await import("../../src/groups.ts")
const { save } = await import("../../src/store.ts")
const q = save("quest", { id: "quest", project: "shop", n: 14, title: "Check checkout", goal: "Review", at: 1, state: "judging", round: 2 })
const group = groupOf(q), branch = "ichor/q14-judge-flash-2"
const base = { title: "[Q14][ANGEL R2] Check checkout", projectId: "project", branch, threadId: "review" }
let thread: Record<string, unknown> = { ...base }
const writes: unknown[] = []
const endpoint = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  async fetch(request) {
    const { method, params, id } = await request.json() as { method: string; params: { name: string; arguments: unknown }; id: number }
    const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id, result })
    const tool = (structuredContent: unknown) => reply({ structuredContent })
    if (method === "initialize") return reply({ protocolVersion: "2025-06-18", capabilities: {} })
    if (method === "notifications/initialized") return new Response(null, { status: 202 })
    if (params.name === "t3_project_list") return tool({ projects: [{ id: "project", workspaceRoot: home + "/ichor/projects/shop" }] })
    if (params.name === "t3_thread_read") return tool({ thread })
    if (params.name === "t3_thread_group") {
      writes.push(params.arguments)
      thread.group = (params.arguments as { group: unknown }).group
      return tool({ sequence: writes.length })
    }
    return new Response(null, { status: 400 })
  },
})
try {
  for (const python of [false, true]) {
    const server: Server = { id: python ? "beta-gods" : "worker", on: true, ssh: "fake.invalid" }
    byAgent.run = async (_, script, env, input) => {
      const fake = `t3() {
        case "$1 $2 $3" in
          'auth session issue') echo '{"sessionId":"test","token":"fixture"}';;
          'auth session revoke') return 0;;
          'mcp url --json') echo '{"url":"http://127.0.0.1:${endpoint.port}/mcp"}';;
          *) return 1;;
        esac
      }
      ${python ? "bun() { return 1; }; node() { return 1; };" : ""}
      `
      const proc = Bun.spawn(["bash", "-c", fake + script], {
        env: { PATH: process.env.PATH, HOME: home, ...env, ICHOR_RT: python ? "" : process.execPath },
        stdin: new Blob([input]), stdout: "pipe", stderr: "pipe",
      })
      const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
      return { ok: code === 0, out, err }
    }
    const request = { mode: "group", threadId: base.threadId, prefix: "[Q14][ANGEL R2]", branch, group }
    const send = () => runMcpSound(server, { ID: q.project }, request)
    thread = { ...base, title: base.title + (python ? " Seraph 1" : "") }
    writes.length = 0
    assert.equal((await send()).ok, true)
    assert.deepEqual(writes, [{ action: "group", threadId: "review", group }])
    assert.deepEqual(thread.group, group)
    assert.equal((await send()).ok, true)
    thread.group = { id: "manual" }
    assert.equal((await send()).ok, true)
    assert.deepEqual(thread.group, { id: "manual" })
    for (const wrong of [{ projectId: "other" }, { threadId: "other" }, { title: "[Q15][ANGEL R2]" }, { branch: "other" }]) {
      thread = { ...base, ...wrong }
      assert.equal((await send()).ok, false)
    }
    assert.equal(writes.length, 1)
    console.log(server.id, JSON.stringify(writes), "manual preserved, four mismatches rejected")
  }
  const run = { server: "worker", thread: "review", link: "", model: "flash", started: 1, branch }
  const requests: unknown[] = []
  const submit = async (request: unknown) => { requests.push(request); return { ok: requests.length > 1 } }
  const now = Date.now
  try {
    ensureReviewGroup(q, run, submit)
    await Bun.sleep(0)
    ensureReviewGroup(q, run, submit)
    assert.equal(requests.length, 1)
    Date.now = () => now() + 31_000
    ensureReviewGroup(q, run, submit)
    await Bun.sleep(0)
    ensureReviewGroup(q, { ...run, started: 2 }, submit)
    ensureReviewGroup(q, { ...run, server: "beta-gods" }, submit)
    assert.equal(requests.length, 3)
    assert.deepEqual(requests[0], requests[1])
    assert.deepEqual(requests[0], requests[2])
    console.log("Failed call retried, reused thread deduplicated, second server checked independently")
  } finally { Date.now = now }
} finally {
  endpoint.stop(true)
  rmSync(home, { recursive: true, force: true })
}
