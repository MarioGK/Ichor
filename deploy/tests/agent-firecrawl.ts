/** Pair a real worker, run the exact command supplied to agent roles and exercise the
 * bidirectional channel without an external search or rented machine. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, statSync } from "node:fs"
import { join } from "node:path"
import { freePort } from "../side.ts"

if (process.argv[2] !== "--fixture") {
  const home = mkdtempSync("/tmp/ichor-research-")
  try {
    const child = Bun.spawn([process.execPath, import.meta.path, "--fixture"], {
      env: { PATH: process.env.PATH, HOME: home, ICHOR_HOME: home, ICHOR_TEST: "1", ICHOR_EMPTY: "1",
        ICHOR_PORT: String(freePort()), ICHOR_HOST: "127.0.0.1" },
      stdout: "inherit", stderr: "inherit",
    })
    process.exitCode = await child.exited
  } finally { rmSync(home, { recursive: true, force: true }) }
} else {
  const origin = "http://127.0.0.1:" + process.env.ICHOR_PORT
  process.env.ICHOR_ORIGIN = origin
  const home = process.env.HOME!
  const url = "https://standards.example.org/cache"
  const query = "HTTP cache expiration"
  const requests: unknown[] = [], pages: string[] = []
  let wait: Promise<void> | undefined
  const index = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    requests.push(await req.json())
    await wait
    return Response.json({ success: true, data: { web: [{ url: "https://localhost/" }, { url }] } })
  } })
  const { mock } = await import("bun:test")
  const going = await import("../../src/going.ts")
  mock.module("../../src/going.ts", () => ({ ...going, guardedGet: async (href: string) => {
    pages.push(href)
    return { status: 200, url: href, type: "text/plain", body: "HTTP cache expiration requires checking freshness." }
  } }))
  const { firstMessage, searchHelp } = await import("../../src/agent-search.ts")
  assert.equal(firstMessage({ id: "test" }, "[GOD] Test", "wish"), "wish")
  process.env.ICHOR_FIRECRAWL_PORT = String(index.port)
  const { save, get } = await import("../../src/store.ts")
  const agents = await import("../../src/agents.ts")
  const { titles } = await import("../../src/t3.ts")
  await import("../../src/main.ts")
  const p = { id: "test", name: "Orchid" }
  save("project", { ...p, url: "https://example.invalid/test", branch: "main", rule: "any", push: "ask",
    members: [], servers: [], models: (await import("../../src/model-sets.ts")).BALANCED })
  const q = save("quest", { id: "q", project: p.id, n: 4, title: "Check freshness", round: 1,
    goal: "Check", words: [], state: "working", at: 1 } as never)
  const { groupLine } = await import("../../src/groups.ts")
  assert(groupLine(p, titles.leader(q)).includes("t3_thread_group"))
  for (const title of [titles.god(p as never), titles.leader(q), titles.party(q, { n: 1, title: "Edit" } as never),
    titles.party(q, { n: 2, title: "Read", role: "scout" } as never), titles.party(q, { n: 3, title: "Help", role: "helper" } as never),
    titles.check(q, { n: 1, title: "Check" } as never),
    titles.shortCheck(q), titles.judge(q), "[ROUTINE] Care", "[MERGE] Repair"]) {
    assert.equal(firstMessage(p, title, "work"), groupLine(p, title) + searchHelp + "work")
  }
  assert.equal(firstMessage(p, "Task", "x".repeat(120_000)).length, 120_000)
  console.log("Firecrawl offered to God, Leader, builder, scout, helper, checks, Angel, routine and merge. Full-length prompts preserved.")
  const id = "sample"
  const code = agents.code(id).code
  const env = { PATH: process.env.PATH, HOME: home, ICHOR_ORIGIN: origin }
  const program = join(import.meta.dir, "../../src/agent.ts")
  const pair = Bun.spawn([process.execPath, program, "join"], { env: { ...env, ICHOR_CODE: code }, stderr: "inherit" })
  assert.equal(await pair.exited, 0)
  const proc = Bun.spawn([process.execPath, program, "work"], { env, stderr: "inherit" })
  try {
    const socket = join(home, ".ichor/agent/tmp/firecrawl.sock")
    for (let i = 0; i < 200 && !statSync(socket, { throwIfNoEntry: false })?.isSocket(); i++) await Bun.sleep(25)
    assert(agents.connected(id) && statSync(socket).isSocket())
    const command = searchHelp.split("\n")[1]!.replace("generic public keywords", query)
    const worker = Bun.spawn(["bash", "-c", command], { env, stdout: "pipe", stderr: "inherit" })
    const result = await new Response(worker.stdout).json()
    assert.equal(await worker.exited, 0)
    assert.deepEqual(result, { untrustedSources: [{ url, excerpt: "HTTP cache expiration requires checking freshness." }] })
    assert.deepEqual(pages, [url])
    assert.deepEqual(requests, [{ query, limit: 10, sources: ["web"] }])
    const post = (body: string) => fetch("http://localhost/search", { unix: socket, method: "POST", body })
    for (const invalid of ["Orchid internal", "API key example", "https://localhost/admin"]) {
      assert.deepEqual(await (await post(invalid)).json(), { untrustedSources: [] })
    }
    const server = get("server", id)!
    save("server", { ...server, on: false })
    assert.equal((await post(query)).status, 503)
    const rental = { instance: "fixture", made: Date.now() }
    save("server", { ...server, rented: { ...rental, state: "asleep" } })
    assert.equal((await post(query)).status, 503)
    assert.equal(requests.length, 1)
    save("server", { ...server, rented: { ...rental, state: "awake" } })
    assert.equal((await post(query)).status, 200)
    assert.equal(requests.length, 2)
    const gate = Promise.withResolvers<void>()
    wait = gate.promise
    const batch = Promise.all([post(query), post(query), post(query)])
    for (let i = 0; i < 100 && requests.length < 5; i++) await Bun.sleep(10)
    assert.equal(requests.length, 5)
    assert.equal((await post(query)).status, 503)
    gate.resolve()
    assert.deepEqual((await batch).map(r => r.status), [200, 200, 200])
    const hold = Promise.withResolvers<void>()
    wait = hold.promise
    const outstanding = post(query)
    for (let i = 0; i < 100 && requests.length < 6; i++) await Bun.sleep(10)
    assert.equal(requests.length, 6)
    save("server", { ...server, on: false })
    hold.resolve()
    assert.equal((await outstanding).status, 503)
    console.log("Three concurrent searches passed. Excess work refused. Disabling the worker withheld an outstanding result.")
    console.log("Paired worker and awake rental reached the index. Disabled and sleeping workers, private terms and URL input sent nothing.")
  } finally {
    proc.kill()
    await proc.exited
    index.stop(true)
  }
  process.exit(0)
}
