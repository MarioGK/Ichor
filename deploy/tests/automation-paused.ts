/** A web restart for live verification must not restart work or accept queued requests. */
import assert from "node:assert/strict"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { startIchor } from "../page-kit.ts"

const app = await startIchor({
  beforeStart(home) { writeFileSync(join(home, "automation-paused"), "") },
  docs: [{ kind: "project", id: "sample", doc: {
    id: "sample", name: "Sample", url: "https://example.invalid/sample", branch: "main",
    rule: "any", servers: [], push: "alone", models: {},
  } }],
})
try {
  const headers = { authorization: "Bearer " + app.key, "content-type": "application/json" }
  const state = await fetch(app.url + "/api/state", { headers })
  assert.equal(state.status, 200)
  const write = await fetch(app.url + "/api/say", {
    method: "POST", headers, body: JSON.stringify({ project: "sample", text: "Please start work" }),
  })
  assert.equal(write.status, 503)
  assert.match(await write.text(), /paused/)
  const health = await (await fetch(app.url + "/health")).json() as { automationPaused?: boolean }
  assert.equal(health.automationPaused, true)
  const session = await fetch(app.url + "/open/" + app.key, { redirect: "manual" })
  const cookie = session.headers.getSetCookie()[0]!.split(";")[0]!
  const ws = new WebSocket(app.url.replace(/^http/, "ws") + "/live", { headers: { cookie, origin: app.url } } as never)
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("No pause notice")), 5000)
      ws.onmessage = event => {
        const m = JSON.parse(String(event.data))
        if (m.hello) ws.send(JSON.stringify({ order: "say", project: "sample", text: "Please start work", ack: "test" }))
        if (m.ack === "test") {
          clearTimeout(timer)
          if (/paused/.test(m.wrong)) resolve()
          else reject(new Error("Expected paused order"))
        }
      }
    })
  } finally { ws.close() }
  assert.equal(app.ts.docs("message").length, 0)
  assert.equal(app.ts.docs("quest").length, 0)
  console.log("Paused startup: state readable, API and socket refused new work, zero messages and quests.")
} finally { await app.close() }
