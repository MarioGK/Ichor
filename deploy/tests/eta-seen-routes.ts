import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { spyOn } from "bun:test"
import type { Project, Quest } from "../../src/types.ts"

// Exercise the registered handlers and middleware without importing the application startup.
const main = await Bun.file(new URL("../../src/main.ts", import.meta.url)).text()
const page = "/eta/seen", api = "/api/eta/seen"
for (const path of [page, api]) assert.ok(main.includes(`"${path}":`), `missing POST ${path}`)
function section(from: string, to: string) {
  const start = main.indexOf(from), end = main.indexOf(to, start)
  assert.ok(start >= 0 && end > start, from)
  return main.slice(start, end)
}
const home = mkdtempSync("/tmp/ichor-eta-routes-")
const origin = "https://ichor.invalid"
process.env.ICHOR_HOME = home
process.env.ICHOR_ORIGIN = origin
process.env.ICHOR_OWNER = "owner@example.invalid"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
const now = Date.now
try {
  const auth = await import("../../src/auth.ts")
  const { all, get, listen, save, savePeople } = await import("../../src/store.ts")
  const { privateTable } = await import("../../src/private-store.ts")
  const { seen, member } = await import("../../src/member.ts")
  const { firstEta } = await import("../../src/first-eta.ts")
  const observation = await import("../../src/eta-observation.ts")
  const observe = spyOn(observation, "observeEta")
  const { etaSeen } = await import("../../src/eta-seen.ts")
  const { resolveQuest } = await import("../../src/quest-ref.ts")
  const { forOwnerApi } = await import("../../src/owner-view.ts")
  const { eta, say, usual } = await import("../../src/status.ts")
  const { agentsFit, running } = await import("../../src/servers.ts")
  const { history } = await import("../../src/history.ts")
  const { compressResponse } = await import("../../src/http-compress.ts")
  const { shownProjects, inTrash, hiddenDoc } = await import("../../src/project-trash.ts")
  const shared = await import("../../src/shared.ts")
  const deps = {
    origin, session: auth.session, bearer: auth.bearer, caller: auth.caller,
    etaSeen, resolveQuest, all, get, listen, forOwnerApi, eta, say, usual, agentsFit, running, history,
    compressResponse, shownProjects, inTrash, hiddenDoc, shared,
    guard: (r: Response) => r, fail: (e: unknown) => { throw e },
    liveNow: () => "test", shopList: () => [], pausedNotice: "paused",
  }
  const source = `function handlers(ready, stopping, automationPaused) {
    ${section("function ours(", "/** What the page can ask")}
    ${section("const OWNER:", "async function body(")}
    ${section("const wrong =", "function ownerSocketTarget(")}
    ${section("const route = <", "/** The app,")}
    return {
      ${section('"/eta/seen":', '"/report":')}
      ${section('"/api/state":', '"/api": route(')}
    }
  }`
  const js = new Bun.Transpiler({ loader: "ts", treeShaking: false }).transformSync(source)
  type Routes = Record<string, Record<string, (r: Request, server: object) => Promise<Response>>>
  const handlers = new Function(...Object.keys(deps), js + "\nreturn handlers")(...Object.values(deps)) as
    (ready: boolean, stopping: boolean, paused: boolean) => Routes
  const routes = handlers(true, false, false)
  const at = Math.floor(now() / 60_000) * 60_000
  Date.now = () => at
  const key = readFileSync(home + "/key", "utf8").trim()
  const owner = { origin, cookie: auth.openKey(key)!.split(";")[0]! }
  const bearer = { authorization: "Bearer " + key }
  const cli = { ...bearer, "X-Ichor-CLI": "1" }
  const trying = auth.openTry().cookie
  const sessions = privateTable("sessions")
  function signed(id: string) {
    const token = auth.token(), hash = auth.sha(token)
    sessions.set(hash, { hash, user: id, email: id + "@example.invalid", via: "ts", until: at + 60_000 })
    return { origin, cookie: "__Host-ichor=" + token }
  }
  for (const [id, name] of [["p", "Harbor"], ["other", "Other"], ["a", "Shared"], ["b", "Shared"]] as const)
    save("project", { id, name, url: "https://example.invalid/" + id, live: origin,
      members: ["member", "local"] } as Project)
  savePeople("p", ["member", "local"], [], ["local"])
  assert.ok(seen({ id: "local" }).owned?.has("p"))
  for (let i = 1; i <= 5; i++) {
    const ended = at - i * 180 * 60_000, pushed = ended - 22.1 * 60_000
    save("quest", { id: "old" + i, project: "p", n: i, title: "History", goal: "", round: 1,
      state: "delivered", at: pushed - 60_000, pushed, ended,
      events: [{ at: pushed - 60_000, what: "posted" }, { at: ended, what: "delivered" }] })
  }
  const q: Quest = { id: "current", project: "p", n: 42, title: "Current", goal: "", state: "going",
    at, pushed: at, round: 1, events: [{ at, what: "posted" }] }
  const stored = JSON.parse(JSON.stringify(save("quest", q)))
  const body = { quest: q.id, form: "short", text: "about 20 min" }
  const json = JSON.stringify(body)
  const server = { requestIP: () => null, timeout() {} }
  type Headers = Record<string, string>
  function request(path: string, headers: Headers, data?: string, table = routes) {
    const method = data === undefined ? "GET" : "POST"
    const r = new Request(origin + path, { method, headers, body: data })
    Object.defineProperty(r, "params", { value: { ref: q.id } })
    return table[path.split("?")[0]!]![method]!(r, server)
  }
  async function post(path: string, headers: Headers, status: number, data = json, table = routes) {
    const response = await request(path, headers, data, table)
    assert.equal(response.status, status, path)
    if (status === 204 || status === 503) assert.equal(await response.text(), "")
  }
  for (const path of [page, api]) {
    assert.deepEqual(Object.keys(routes[path]!), ["POST"])
    const headers = path === api ? bearer : owner
    for (const [ready, stopping, paused] of [[false, false, false], [true, true, false], [true, false, true]] as const)
      assert.equal((await request(path, headers, json, handlers(ready, stopping, paused))).status, 503)
    await post(path, { ...headers, cookie: trying }, 403)
    await post(path, { ...headers, origin: "https://foreign.invalid" }, 403)
    for (const bad of ["{", "null", "[]", "{}", JSON.stringify({ ...body, source: "api" }), JSON.stringify({ ...body, form: "tiny" })])
      await post(path, headers, 400, bad)
    await post(path, headers, 413, json + " ".repeat(5000))
    await post(path + "?project=other", headers, 404)
  }
  await post(page, { cookie: owner.cookie }, 403)
  await post(page, { origin, ...cli }, 401)
  for (const id of ["guest", "member", "local"]) await post(page, signed(id), 403)
  await post(api, owner, 401)
  await post(api, { ...cli, authorization: "Bearer invalid" }, 401)
  await post(api + "?project=missing", cli, 404)
  await post(api + "?project=Shared", cli, 409)
  await post(api + "?project=p&project=p", cli, 400)

  const memberView = seen({ id: "member" })
  async function snapshot() {
    const projection = member(memberView, "quest", get("quest", q.id)!)
    assert.ok(projection)
    const output = [JSON.stringify(projection)]
    for (const path of ["/api/state", "/api/history", "/api/quest/:ref", "/api/quest/:ref"]) {
      const response = await request(path, cli)
      assert.equal(response.status, 200)
      output.push(await response.text())
    }
    return output
  }
  const before = await snapshot()
  const stream = (await request("/api/events", cli)).body!.getReader()
  try {
    assert.equal(new TextDecoder().decode((await stream.read()).value), ": listening\n\n")
    assert.equal(observe.mock.calls.length, 0)
    assert.equal(firstEta(q.id), undefined)
    await post(page, { ...owner, "X-Ichor-CLI": "1" }, 204)
    await post(api + "?project=Harbor", cli, 204)
    await post(api + "?project=p", bearer, 204)
    assert.deepEqual(observe.mock.calls, [[body, "page", undefined], [body, "cli", "p"], [body, "api", "p"]])
    assert.equal(firstEta(q.id)?.source, "page")
    assert.deepEqual(await snapshot(), before)
    assert.equal(observe.mock.calls.length, 3)
    save("quest", { ...q, title: "Stream marker" })
    const event = new TextDecoder().decode((await stream.read()).value)
    assert.deepEqual(JSON.parse(event.slice(6)), { kind: "quest", doc: { ...stored, title: "Stream marker" } })
  } finally { await stream.cancel() }
  observe.mockResolvedValueOnce(false)
  await post(api, bearer, 400)
  observe.mockRejectedValueOnce(new Error("private evidence"))
  await post(page, owner, 503)
  console.log("Owner, CLI and API acknowledgements scoped. Denials, polling, projections and streams checked.")
} finally {
  Date.now = now
  rmSync(home, { recursive: true, force: true })
}
