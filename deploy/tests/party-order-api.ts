import assert from "node:assert/strict"
import { BALANCED } from "../../src/model-sets.ts"
import { noteProjectWrite, unchangedPolicyChoices } from "../../src/project-revision.ts"
import type { Project } from "../../src/types.ts"
import { startIchor, type IchorServer } from "../page-kit.ts"

const first: Project = {
  id: "north", name: "North Bay", url: "https://example.invalid/north.git", branch: "main",
  rule: "any", servers: [], push: "ask", models: { ...BALANCED, party: "codex/sample:high" },
  allowed: { party: ["codex/other:low"] }, fallback: "ask", members: ["member", "local"], owners: ["local"],
}
const projects = [first, ...["east", "west"].map(id => ({
  ...first, id, name: "Twin", url: `https://example.invalid/${id}.git`, members: [], owners: [],
}))]
function open(rows: Project[]) {
  return startIchor({
    env: { ICHOR_OWNER: "global@example.invalid" },
    beforeStart(_, ts) {
      for (const p of rows) ts.seed("project", p)
      for (const id of ["global", "member", "local"]) {
        const email = id + "@example.invalid"
        ts.seed("user", { id, email, name: id, role: id === "global" ? "owner" : "guest", at: 1 })
        ts.seedSession({ token: id, user: id, email })
      }
    },
  })
}

function order(app: IchorServer, user: string, patch: object, refused = false) {
  return new Promise<void>((resolve, reject) => {
    const ws = new WebSocket(app.url.replace(/^http/, "ws") + "/live", {
      headers: { cookie: "ichor=" + user, origin: app.url },
    } as never)
    const timer = setTimeout(() => { ws.close(); reject(new Error("No project acknowledgement")) }, 5000)
    ws.onclose = () => { clearTimeout(timer); reject(new Error("Disconnected before acknowledgement")) }
    ws.onmessage = e => {
      try {
        const frame = JSON.parse(String(e.data))
        if (frame.docs) {
          const p = frame.docs.project.find((p: Project) => p.id === first.id)
          assert.ok(p)
          if (user !== "global") assert.ok(!Object.hasOwn(p, "partyOrder"))
          ws.send(JSON.stringify({ order: "project", ack: "edit", id: first.id, ...patch }))
        }
        if (frame.ack !== "edit") return
        assert.equal(!!frame.wrong, refused, frame.wrong)
        resolve()
        ws.close()
      } catch (error) { reject(error); ws.close() }
    }
  })
}

let app = await open(projects)
async function request(query: string, data?: unknown, headers: Record<string, string> = { authorization: "Bearer " + app.key }) {
  return fetch(app.url + "/api/party-order" + query, {
    headers: { "content-type": "application/json", ...headers },
    ...(data !== undefined && { method: "POST", body: JSON.stringify(data) }),
  })
}
async function check(project: string, partyOrder: string, data?: object, ref = project) {
  const response = await request("?project=" + encodeURIComponent(ref), data)
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), { project, partyOrder })
}
async function persisted(expected: Project) {
  for (let i = 0; i < 250; i++) {
    if (app.ts.get<Project>("project", expected.id)?.partyOrder === expected.partyOrder) break
    await Bun.sleep(20)
  }
  assert.deepEqual(app.ts.get("project", expected.id), expected)
}

const configured = { partyOrder: "configured" } as const
const auto = { partyOrder: "auto" } as const
const target = "?project=north"
try {
  await check("north", "auto")
  await check("north", "configured", configured, first.name)
  await persisted({ ...first, ...configured })
  await check("east", "auto")
  noteProjectWrite(first, { ...first, ...configured }, 10, 11)
  assert.equal(unchangedPolicyChoices(first.id, 10, 11), false)

  const saved = app.ts.docs<Project>("project")
  await app.close()
  app = await open(saved)
  await check("north", "configured")
  for (const headers of [{}, { authorization: "Bearer invalid" }, { cookie: "ichor=member" }, { cookie: "ichor=local" }] as Record<string, string>[]) {
    for (const data of [undefined, auto]) assert.equal((await request(target, data, headers)).status, 401)
  }
  assert.equal((await request(target, auto, { authorization: "Bearer " + app.key, origin: "https://other.invalid" })).status, 403)
  for (const [query, status] of [["", 400], ["?project=", 400], [target + "&project=east", 400], ["?project=missing", 404], ["?project=Twin", 409]] as const) {
    for (const data of [undefined, auto]) assert.equal((await request(query, data)).status, status)
  }
  for (const data of [null, [], {}, { ...auto, id: "east" }, { ...auto, fallback: "auto" },
    ...[null, false, 1, "", "Auto", "unknown", [], {}].map(partyOrder => ({ partyOrder }))]) {
    assert.equal((await request(target, data)).status, 400)
  }
  for (const user of ["member", "local"]) await order(app, user, { ...auto, fallback: "auto" }, true)
  await order(app, "global", { partyOrder: null, fallback: "auto" }, true)
  await check("north", "configured")
  assert.deepEqual(app.ts.docs("project"), saved)
  await order(app, "global", { fallback: "auto" })
  await order(app, "global", { models: BALANCED })
  await check("north", "configured")
  const edited = { ...first, models: BALANCED, fallback: "auto" } as const
  await check("north", "auto", auto)
  await persisted({ ...edited, ...auto })
  await order(app, "global", configured)
  await check("north", "configured")
  await persisted({ ...edited, ...configured })
  for (const p of projects.slice(1)) assert.deepEqual(app.ts.get("project", p.id), p)
  console.log("Party order: legacy Auto, owner API and project order, reload, presets, reset, isolation and denied writes passed.")
} finally {
  await app.close()
}
