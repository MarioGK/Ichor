import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { BALANCED } from "../../src/model-sets.ts"
import type { QuestDecision } from "../../src/quest-decision.ts"
import type { Quest } from "../../src/types.ts"
import { fakeTs } from "../fake-ts.ts"

// The second process loads only persisted documents, with no access to the first store.
async function exercise(reload: boolean) {
  const { openStore, get, save, savePeople, listen, settled } = await import("../../src/store.ts")
  const { act, setQuestModel } = await import("../../src/quests.ts")
  const { EVENTS } = await import("../../src/engine/record.ts")
  await openStore()
  const current = (id: string) => get("quest", id)!
  const entries = (id: string) => current(id).events?.filter(e => e.decision) ?? []
  const actions = (id: string) => entries(id).map(e => e.decision!.action)
  const original = { id: "pat", name: "Pat Lee", role: "project" }
  if (reload) {
    const { decisionActor } = await import("../../src/engine/decision-actor.ts")
    assert.equal(current("release").state, "pushing")
    assert.deepEqual(entries("release"), [{
      what: "pushing", at: Number(process.env.ACCEPTED_AT), decision: { actor: original, action: "push" },
    }])
    assert.deepEqual(decisionActor("p", "pat"), { id: "pat", name: "New name", role: "member" })
    assert.deepEqual(actions("plan"), ["go", "pause", "resume", "pause", "resume"])
    assert.equal(decisionActor("p", "lee"), undefined)
    console.log("Cold reload preserved the release decision, original project role, name and server time.")
    return
  }

  save("project", { id: "p", name: "Park", url: "", branch: "main", rule: "any", push: "ask", servers: [],
    models: BALANCED, members: ["pat", "lee"] })
  for (const [id, name] of [["owner", "Ada"], ["pat", "Pat Lee"], ["lee", "Lee"], ["other", "Other"]] as const) {
    save("user", { id, name, role: id === "owner" ? "owner" : "guest", email: id + "@example.invalid", at: 1 })
  }
  savePeople("p", ["pat", "lee"], [], ["pat"])
  let n = 0
  const quest = (id: string, state: Quest["state"], events?: Quest["events"]) =>
    save("quest", { id, project: "p", n: ++n, by: "lee", title: id, goal: id, state, at: Date.now(), round: 1, events })

  // Exercise the same order on both revisions before loading the new snapshot helper.
  const { orders } = await import("../../src/orders/quest.ts")
  const approval = quest("approval", "asking")
  orders.quest({ id: approval.id, what: "go" }, { id: "owner", owner: true, session: "fixture" })
  assert.equal(current(approval.id).state, "working")
  assert.deepEqual(actions(approval.id), ["go"], "Accepted plan approval must carry a human decision")

  const { decisionActor } = await import("../../src/engine/decision-actor.ts")
  assert.equal(decisionActor("p", "missing"), undefined)
  assert.equal(decisionActor("other", "owner"), undefined)
  assert.equal(decisionActor("p", "other"), undefined)
  assert.deepEqual(decisionActor("p", "pat"), original)
  assert.deepEqual(decisionActor("p", "lee"), { id: "lee", name: "Lee", role: "member" })
  assert.deepEqual(decisionActor("p", "owner"), { id: "owner", name: "Ada", role: "global" })
  const decision = (action: QuestDecision["action"], id = "owner"): QuestDecision => {
    const actor = decisionActor("p", id)
    assert.ok(actor)
    return { actor, action }
  }
  const plan = quest("plan", "asking", Array.from({ length: EVENTS }, () => ({ at: 1, what: "waits" })))
  const writes: Quest[] = []
  const off = listen(c => { if (c.kind === "quest" && "doc" in c && c.doc.id === plan.id) writes.push(c.doc) })
  await Promise.all([
    () => act(plan, "go", "", "lee", decision("go", "lee")),
    () => act(plan, "change", "New plan", "owner", decision("change")),
    () => act(plan, "stop", "", "owner", decision("reject")),
    () => act(current("plan"), "go", "", "owner", decision("go")),
  ].map(submit => Promise.resolve().then(submit)))
  off()
  assert.deepEqual(writes.map(q => [q.state, q.events?.at(-1)?.decision]), [["working", decision("go", "lee")]])
  assert.equal(current("plan").events?.length, EVENTS)
  assert.deepEqual(current("plan").events?.slice(-2).map(e => [e.what, e.who, e.decision?.action]),
    [["on", undefined, undefined], ["go", undefined, "go"]])
  for (const what of ["pause", "resume", "pause", "resume"] as const) {
    for (let i = 0; i < 2; i++) act(current("plan"), what, "", "pat", decision(what, "pat"))
  }
  assert.deepEqual(actions("plan"), ["go", "pause", "resume", "pause", "resume"])

  const release = quest("release", "push?")
  const before = Date.now()
  act(release, "push", "", "pat", decision("push", "pat"))
  act(current("release"), "push", "", "owner", decision("push"))
  assert.deepEqual(actions("release"), ["push"])
  const at = entries("release")[0]!.at
  assert.ok(at >= before && at <= Date.now())
  act(quest("automatic", "push?"), "push", "", "owner")
  assert.equal(current("automatic").state, "pushing")
  assert.deepEqual(actions("automatic"), [])

  act(quest("change", "asking"), "change", "Revise scope", "lee", decision("change", "lee"))
  assert.equal(current("change").state, "planning")
  assert.equal(entries("change")[0]?.who, "lee")
  for (let i = 0; i < 2; i++) act(current("change"), "say", "Keep the map", "lee", decision("say", "lee"))
  assert.deepEqual(actions("change"), ["change", "say"])
  for (const action of ["stop", "reject"] as const) {
    act(quest(action, "asking"), "stop", "", "owner", decision(action))
    assert.deepEqual(entries(action).map(e => [e.what, e.decision?.action]), [["stopped", action]])
  }
  quest("controls", "posted")
  for (const what of ["first", "anyway"] as const) {
    for (let i = 0; i < 2; i++) act(current("controls"), what, "", "owner", decision(what))
  }
  for (const chosen of [null, "example/model", "example/model", null, null]) {
    setQuestModel(current("controls"), "party", chosen, decision("quest.model"))
  }
  assert.deepEqual(actions("controls"), ["first", "anyway", "quest.model", "quest.model"])
  const waiting = save("quest", { ...quest("model", "posted", [{ what: "waits", at: 1 }]),
    wants: { tier: "party", model: "old", models: [{ model: BALANCED.party }] } })
  act(waiting, "model", "unknown", "lee", decision("model", "lee"))
  act(current("model"), "model", BALANCED.party, "lee", decision("model", "lee"))
  act(current("model"), "model", BALANCED.party, "lee", decision("model", "lee"))
  assert.deepEqual(actions("model"), ["model"])
  assert.deepEqual(current("model").events?.map(e => e.what), ["waits", "on", "decision"])
  const queued = act(quest("queued", "working"), "say", "Check the paths", "lee", decision("say", "lee"))
  assert.ok(queued?.note)
  assert.deepEqual(actions("queued"), [])
  save("quest", { ...quest("report", "delivered"), report: { short: "Survey", text: "Survey",
    suggests: [{ title: "Plant trees", goal: "Plant oak trees along the river" }] } })
  for (let i = 0; i < 2; i++) act(current("report"), "make", "0", "lee", decision("make", "lee"))
  assert.ok(current("report").report?.suggests[0]?.quest)
  assert.deepEqual(actions("report"), ["make"])
  save("user", { ...get("user", "pat")!, name: "New name" })
  savePeople("p", ["pat"], [], [])
  assert.equal(decisionActor("p", "lee"), undefined)
  await settled()
  console.log("One accepted plan write, repeated transitions, manual and automatic release, distinct stop and rejection.")
}

if (process.env.DECISION_FIXTURE) {
  await exercise(process.env.DECISION_FIXTURE === "reload")
  process.exit(0)
}
const ts = fakeTs()
try {
  for (const phase of ["write", "reload"]) {
    const home = mkdtempSync(join(tmpdir(), "ichor-decisions-"))
    try {
      const at = ts.docs<Quest>("quest").find(q => q.id === "release")?.events?.at(-1)?.at
      const child = Bun.spawn([process.execPath, import.meta.path], {
        env: { ...ts.env, HOME: home, ICHOR_HOME: home, ICHOR_TEST: "1", PATH: process.env.PATH,
          DECISION_FIXTURE: phase, ACCEPTED_AT: String(at) },
        stdout: "inherit", stderr: "inherit",
      })
      assert.equal(await child.exited, 0, phase)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  }
} finally {
  await ts.close()
}
