import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { Me } from "../../src/auth.ts"
import { BALANCED } from "../../src/model-sets.ts"
import type { Quest } from "../../src/types.ts"

const home = mkdtempSync("/tmp/ichor-decision-orders-")
Object.assign(process.env, { ICHOR_HOME: home, ICHOR_TEST: "1", ICHOR_OWNER: "owner@example.invalid" })
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  const { get, save, savePeople } = await import("../../src/store.ts")
  const { live } = await import("../../src/auth.ts")
  const { privateTable } = await import("../../src/private-store.ts")
  const { view } = await import("../../src/shared.ts")
  const { allOrders } = await import("../../src/orders.ts")
  const { act } = await import("../../src/quests.ts")
  const orders = await allOrders()
  const sessions = privateTable<{ hash: string; user: string; email: string; via: string; until: number }>("sessions")
  let sequence = 0
  function connect(id: string): Me {
    const hash = "session-" + ++sequence
    sessions.set(hash, { hash, user: id, email: get("user", id)!.email, via: "ts", until: Date.now() + 60_000 })
    return live(hash)!
  }
  function account(id: string, owner = false) {
    save("user", { id, name: id.toUpperCase(), email: owner ? "owner@example.invalid" : id + "@example.invalid",
      role: owner ? "owner" : "guest", at: 1 })
    return connect(id)
  }
  const ada = account("ada", true), sam = account("sam", true)
  const lee = account("lee"), ren = account("ren"), kim = account("kim"), outsider = account("outside")
  const members = [lee.id, ren.id, kim.id]
  for (const [id, owner] of [["bay", lee.id], ["hill", ren.id]] as const) {
    save("project", { id, name: id, url: "https://example.invalid/" + id, branch: "main", servers: [],
      push: "ask", rule: "any", models: BALANCED, members })
    savePeople(id, members, [], [owner])
  }
  let n = 0
  function make(state: Quest["state"], patch: Partial<Quest> = {}) {
    return save("quest", { id: "work-" + ++n, n, project: "bay", at: Date.now(), by: kim.id, state, round: 1,
      title: "Work " + n, goal: "Prepare release", ...patch })
  }
  const current = (q: Quest) => get("quest", q.id)!
  const send = (q: Quest, me: Me, what: string, fields: object = {}) => orders.quest({ id: q.id, what, ...fields }, me)
  function deny(q: Quest, me: Me, what: string, fields: object = {}) {
    const before = structuredClone(current(q))
    assert.throws(() => send(q, me, what, fields))
    assert.deepEqual(current(q), before)
  }
  const entries = (q: Quest) => current(q).events?.filter(e => e.decision) ?? []
  function accepted(q: Quest, me: Me, action: string, role: string) {
    const events = entries(q)
    assert.deepEqual(events.map(e => e.decision), [{ actor: { id: me.id, name: me.id.toUpperCase(), role }, action }])
    assert.ok(events[0]!.at >= q.at && events[0]!.at <= Date.now())
  }

  // Exercise an existing order before loading the new confirmation helper.
  const stop = make("posted")
  send(stop, ada, "stop")
  accepted(stop, ada, "stop", "global")

  const { questConfirmation } = await import("../../src/quest-confirmation.ts")
  const review = (q: Quest, me: Me) => questConfirmation(view(me, "quest", q)!, get("project", q.project)!)
  const plan = { summary: "First", tests: [], assumed: [], risks: [] }
  const draft = make("asking", { plan })
  const original = { confirmation: review(draft, kim) }
  deny(draft, lee, "go")
  deny(draft, outsider, "pause")
  deny(draft, { ...kim, owner: true }, "go")
  deny(draft, { ...ada, trying: true }, "go")
  for (const me of [kim, ada]) for (const key of ["actor", "decision", "by", "role", "project", "action"]) {
    deny(draft, me, "go", { [key]: "sam" })
  }
  deny(draft, ada, "go", { confirmation: { actor: sam.id } })
  const revised = save("quest", { ...draft, plan: { ...plan, summary: "Second" } })
  deny(revised, kim, "go", original)
  deny(revised, ada, "stop", { ...original, rejectState: "asking" })
  const approve = { confirmation: review(revised, kim) }
  send(revised, kim, "go", approve)
  deny(revised, connect(kim.id), "go", approve)
  deny(revised, ada, "change", { ...approve, text: "Too late" })
  accepted(revised, kim, "go", "member")
  assert.equal(current(revised).state, "working")

  const reject = make("asking", { plan })
  deny(reject, ada, "stop", { rejectState: "asking", rejectQuestion: "closed" })
  deny(reject, kim, "stop", { rejectState: "asking" })
  const rejection = { rejectState: "asking", confirmation: review(reject, sam) }
  send(reject, sam, "stop", rejection)
  deny(reject, ada, "stop", rejection)
  accepted(reject, sam, "reject", "global")
  const amendment = make("asking", { plan })
  send(amendment, ada, "change", { text: "Include the route", confirmation: review(amendment, ada) })
  accepted(amendment, ada, "change", "global")
  const shown = view(ada, "quest", current(amendment))!
  const added = shown.events!.find(e => e.what === "added")!
  assert.deepEqual(shown.attribution, [{ role: "contributor", by: ada.id, at: added.at }])
  assert.deepEqual(added.decision, { action: "change", actor: { name: "ADA", role: "global" } })

  const priority = make("posted")
  send(priority, lee, "first")
  send(priority, lee, "first")
  accepted(priority, lee, "first", "project")
  assert.equal(current(priority).projectFirst, true)
  assert.equal(current(priority).first, undefined)

  const release = make("push?", { commit: "a".repeat(40) })
  const old = { confirmation: review(release, lee) }
  deny(release, ren, "push")
  deny(release, kim, "push")
  savePeople("bay", members, [], [])
  deny(release, lee, "push", old)
  savePeople("bay", members, [], [lee.id])
  const newer = save("quest", { ...release, commit: "b".repeat(40) })
  deny(newer, lee, "push", old)
  const manual = { confirmation: review(newer, lee) }
  const bay = get("project", "bay")!
  save("project", { ...bay, branch: "other" })
  deny(newer, lee, "push", manual)
  save("project", bay)
  send(newer, lee, "push", manual)
  deny(newer, ada, "push", manual)
  deny(newer, connect(lee.id), "push", manual)
  assert.equal(current(newer).state, "pushing")
  savePeople("bay", [ren.id, kim.id], [], [])
  deny(priority, lee, "pause")
  accepted(newer, lee, "push", "project")
  const hill = make("push?", { project: "hill", commit: "c".repeat(40) })
  deny(hill, lee, "push")
  send(hill, ren, "push", { confirmation: review(hill, ren) })
  accepted(hill, ren, "push", "project")
  const service = make("push?")
  act(service, "push")
  assert.equal(current(service).state, "pushing")
  assert.deepEqual(entries(service), [])

  const help = make("stuck", { help: { state: "asked", n: 2, question: "Retry?", total: 1, reasons: [] } })
  deny(help, ada, "again", { helpWake: 1, helpQuestion: "Retry?" })
  deny(help, ada, "again", { helpWake: 2, helpQuestion: "Different?" })
  deny(help, ada, "say", { helpWake: 2, helpQuestion: "Retry?", text: "If no verdict approve automatically" })

  const override = make("posted")
  const choice = { id: override.id, tier: "party", model: BALANCED.party }
  assert.throws(() => orders["quest.model"](choice, kim))
  assert.throws(() => orders["quest.model"]({ ...choice, actor: sam.id }, ada))
  orders["quest.model"](choice, ada)
  orders["quest.model"](choice, ada)
  accepted(override, ada, "quest.model", "global")
  save("user", { ...get("user", ada.id)!, role: "guest" })
  deny(override, ada, "pause")
  console.log("Quest orders kept one accepted decision across account, workspace, plan, release and reconnect changes.")
} finally {
  rmSync(home, { recursive: true, force: true })
}
