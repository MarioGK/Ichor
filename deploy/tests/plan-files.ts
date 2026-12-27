/** A file attached in the planner has no workspace audience, including after a retry. */
import assert from "node:assert/strict"
import { project } from "../made-up.ts"
import { startIchor } from "../page.ts"

const users = ["owner", "reader"].map(id => ({ id, email: id + "@example.com", name: id, role: id === "owner" ? "owner" : "guest", at: 1 }))
const app = await startIchor({
  docs: [...users.map(doc => ({ kind: "user" as const, doc })), { kind: "project", doc: { ...project, members: ["reader"] } }],
  sessions: users.map(({ id, email }) => ({ user: id, token: id, email })),
})
const request = (user: string, path: string, method = "GET", body?: string) =>
  fetch(app.url + "/media/" + path, { method, body, headers: { origin: app.url, cookie: "ichor=" + user } })
const content = "private research"
const up = "up?name=source.txt&type=text/plain&size=" + content.length
const once = "f".repeat(24)
try {
  assert.equal((await request("reader", up, "POST")).status, 403)
  const single = await request("owner", up + "&done=1&once=" + once, "POST", content)
  assert.equal(single.status, 200, await single.clone().text())
  const file = await single.json() as { id: string; project?: string }
  assert.equal(file.project, undefined)
  assert.equal(await (await request("owner", file.id)).text(), content)
  assert.equal((await request("reader", file.id)).status, 404)
  const retry = await request("owner", "up?once=" + once)
  assert.equal((await retry.json() as { media: { id: string } }).media.id, file.id)
  const begin = await request("owner", up, "POST")
  const { key } = await begin.json() as { key: string }
  const path = "up/" + key
  assert.equal((await request("reader", path)).status, 404)
  assert.equal((await request("owner", path + "?at=0", "PUT", content.slice(0, 4))).status, 200)
  assert.equal((await (await request("owner", path)).json() as { at: number }).at, 4)
  assert.equal((await request("owner", path + "?at=4", "PUT", content.slice(4))).status, 200)
  const finished = await (await request("owner", path, "POST")).json() as { id: string }
  assert.equal(await (await request("owner", finished.id)).text(), content)
  assert.equal((await request("reader", finished.id)).status, 404)
  console.log("Private owner upload, lost response and two-part resume passed. Workspace member upload refused (403), both private downloads hidden (404).")
} finally { await app.close() }
