import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { Message, Project, Quest } from "../../src/types.ts"

const home = mkdtempSync("/tmp/ichor-project-first-")
process.env.ICHOR_HOME = home
process.env.ICHOR_DEV = process.env.ICHOR_TEST = "1"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE

try {
  const { all, get, save, savePeople, newId } = await import("../../src/store.ts")
  const { orders } = await import("../../src/orders/say.ts")
  const { apply } = await import("../../src/god.ts")
  const { act } = await import("../../src/quests.ts")
  const { member, seen } = await import("../../src/member.ts")
  const { say } = await import("../../src/status.ts")
  const me = { id: "raf", owner: false, session: "test" }
  save("user", { id: me.id, name: "Rafael", email: "raf@example.invalid", role: "guest", at: 1 })
  const model = "a/b:medium"
  const run = { server: "local", thread: "test", link: "", model, started: Date.now() }
  const workspace = (id: string) => save("project", {
    id, name: id, branch: "main", url: "https://example.invalid/" + id, servers: [], push: "ask", rule: "any",
    members: [me.id], models: { god: model, leader: model, party: model, judge: model, helper: model },
  })
  const ichor = workspace("Ichor")
  const bryta = workspace("Bryta")
  savePeople(bryta.id, [me.id], [], [me.id])
  async function send(p: Project, text: string) {
    const id = newId()
    await orders.say({ id, project: p.id, text }, me)
    return get("message", id)!
  }
  async function create(p: Project, title: string, firstRequest?: string) {
    const m = await send(p, title + (firstRequest ? ", " + firstRequest : ""))
    apply(p, [m], { notes: [{ id: m.id, became: "quest" }], quests: [{ title, goal: title, notes: [m.id], first: true, firstRequest }] }, run)
    const q = get("quest", get("message", m.id)!.became!.quest!)!
    assert.equal(q.project, p.id)
    assert.equal(q.by, me.id)
    const reply = all("message").find(x => x.from === "god" && x.id.includes(m.id))?.text
    console.log(p.name, "direct wish created Q" + q.n, q.state, reply ?? "")
    return q
  }
  const other = await create(ichor, "Adjust map labels", "this one first")
  assert.equal(other.projectFirst, undefined)
  assert.equal(other.first, undefined)
  act(other, "first")
  const earlier = await create(bryta, "Corrigir os acentos no celular")
  assert.equal(earlier.projectFirst, undefined)
  const q = await create(bryta, "Export invoices", "coloque esta em primeiro lugar")
  assert.equal(q.projectFirst, true)
  assert.ok(all("message").some(m => m.project === bryta.id && m.text === "Quest 2 is first in this workspace."))
  assert.ok(all("message").some(m => m.project === ichor.id && m.text === "Quest 1 was created in the regular queue."))
  assert.equal(q.first, undefined)
  assert.ok(get("quest", other.id)?.first)
  const steer = (m: Message) => apply(bryta, [m], {
    notes: [{ id: m.id, became: "steer", quest: earlier.n }], steer: [{ do: "first", quest: earlier.n }],
  }, run)
  steer(await send(bryta, "Put quest 1 first"))
  assert.equal(get("quest", earlier.id)?.projectFirst, true)
  assert.equal(get("quest", q.id)?.projectFirst, undefined)
  const view = member(seen(me), "quest", get("quest", earlier.id)!) as Quest
  assert.ok(view.may?.includes("first"))
  assert.equal(view.projectFirst, true)
  const status = say({ ...view, state: "working", behind: [4] })
  assert.match(status.now, /first in this workspace/i)
  assert.equal(status.act, undefined)
  const late = await send(bryta, "Put quest 1 first")
  const fresh = await send(bryta, "Put quest 2 first")
  apply(bryta, [fresh], { notes: [{ id: fresh.id, became: "steer", quest: q.n }], steer: [{ do: "first", quest: q.n }] }, run)
  assert.equal(get("quest", q.id)?.projectFirst, true)
  savePeople(bryta.id, [me.id], [], [])
  steer(late)
  assert.equal(get("quest", q.id)?.projectFirst, true)
  act(q, "stop")
  assert.equal(get("quest", q.id)?.projectFirst, undefined)
  assert.equal(get("quest", earlier.id)?.projectFirst, undefined)
  assert.ok(get("quest", other.id)?.first)
  assert.equal(all("quest").length, 3)
  console.log("Workspace ordering, global override, stop and revocation passed.")
} finally {
  rmSync(home, { recursive: true, force: true })
}
