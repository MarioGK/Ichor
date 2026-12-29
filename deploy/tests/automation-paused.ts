/** A web restart for live verification must not restart work or accept queued requests. */
import assert from "node:assert/strict"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { startIchor } from "../page-kit.ts"

const app = await startIchor({
  beforeStart(home) {
    writeFileSync(join(home, "manual-only"), "")
    writeFileSync(join(home, "automation-paused"), "")
  },
  docs: [{ kind: "project", id: "sample", doc: {
    id: "sample", name: "Sample", url: "https://example.invalid/sample", branch: "main",
    rule: "any", servers: [], push: "alone", models: {},
  } }],
})
try {
  const headers = { authorization: "Bearer " + app.key, "content-type": "application/json" }
  const state = await fetch(app.url + "/api/state", { headers })
  assert.equal(state.status, 200)
  // A remote update is still visible, but must not trigger a report to its requester.
  app.ts.seed("project", { id: "requester", name: "Requester", url: "https://example.invalid/requester",
    branch: "main", rule: "any", servers: [], push: "alone", models: {} })
  app.ts.seed("quest", { id: "q1", n: 1, project: "sample", by: "requester", title: "Test",
    goal: "Test", state: "stuck", round: 1, at: 1 })
  const deadline = Date.now() + 5000
  while (true) {
    const data = await (await fetch(app.url + "/api/state", { headers })).json() as { quests: { id: string }[] }
    if (data.quests.some(q => q.id === "q1")) break
    assert.ok(Date.now() < deadline, "Saved quest was not visible")
    await Bun.sleep(50)
  }
  await Bun.sleep(200)
  assert.deepEqual(app.ts.docs("message"), [], "Reading a stuck quest must not notify another workspace")
  const write = await fetch(app.url + "/api/say", {
    method: "POST", headers, body: JSON.stringify({ project: "sample", text: "Please start work" }),
  })
  assert.equal(write.status, 503)
  assert.match(await write.text(), /paused/)
  const health = await (await fetch(app.url + "/health")).json() as { automationPaused?: boolean }
  assert.equal(health.automationPaused, true)
  const session = await fetch(app.url + "/open/" + app.key, { redirect: "manual" })
  const cookie = session.headers.getSetCookie()[0]!.split(";")[0]!
  for (const path of ["/agent/live", "/relay/test", "/changes", "/changes/file", "/add/repos",
    "/github/callback", "/push/key", "/media/up", "/quota", "/quota/login"]) {
    const response = await fetch(app.url + path, { headers: { cookie }, redirect: "manual" })
    assert.equal(response.status, 503, path)
  }
  assert.equal((await fetch(app.url + "/quota", { headers: { cookie, accept: "text/html" } })).status, 200)
  const ws = new WebSocket(app.url.replace(/^http/, "ws") + "/live", { headers: { cookie, origin: app.url } } as never)
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("No pause notice")), 5000)
      ws.onmessage = event => {
        const m = JSON.parse(String(event.data))
        if (m.hello) {
          if (m.readOnlySession !== true) return reject(new Error("No read-only session hint for plan shortcuts"))
          ws.send(JSON.stringify({ order: "brainstorm", action: "resume", include: "unfinished", ticket: "plans", ack: "plans" }))
        }
        if (m.ack === "plans") {
          if (!/paused/.test(m.wrong)) return reject(new Error("Planning orders must stay unavailable while paused"))
          ws.send(JSON.stringify({ order: "look", project: "sample", at: Date.now(), ack: "look" }))
        }
        if (m.ack === "look") {
          if (!/paused/.test(m.wrong)) return reject(new Error("A read receipt could be saved while paused"))
          ws.send(JSON.stringify({ order: "say", project: "sample", text: "Please start work", ack: "test" }))
        }
        if (m.ack === "test") {
          clearTimeout(timer)
          if (/paused/.test(m.wrong)) resolve()
          else reject(new Error("Expected paused order"))
        }
      }
    })
  } finally { ws.close() }
  assert.equal(app.ts.docs("message").length, 0)
  assert.equal(app.ts.docs("quest").length, 1)
  console.log("Paused startup: saved quest readable, no reports or new quests, worker routes and writes refused.")
} finally { await app.close() }
