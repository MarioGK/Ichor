/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { god, scenario } from "../trial-kit.ts"

await scenario("addition same answer twice makes one quest", async c => {
  const p = c.project({ push: "alone" })
  const q1 = c.store.save("quest", {
    id: c.store.newId(), n: 1, project: p.id, title: "CSV export", goal: "Export CSV.",
    words: ["Export CSV."], state: "working", round: 1, at: Date.now(),
  })
  const m = god.wish(p, { text: "Also add an overdue invoice Slack alert.", about: q1.id })
  const tag = m.id.slice(-6)
  const answer = {
    reply: "Created as the next quest.",
    asks: false,
    notes: [{ id: tag, became: "quest", quest: q1.n }],
    quests: [{ title: "Overdue invoice Slack alert", goal: "Send Slack alert for overdue invoices.", notes: [tag] }],
  }
  const run1 = { server: "alpha", thread: "thr-dup-1", link: "t3://trial/dup-1", model: p.models.god, started: Date.now() }
  const run2 = { server: "alpha", thread: "thr-dup-2", link: "t3://trial/dup-2", model: p.models.god, started: Date.now() + 5_000 }

  // Apply once -> creates Q2 in Q1's campaign at order 2.
  god.apply(p, [m], answer, run1)
  const after1 = c.store.all("quest").filter(x => x.project === p.id)
  need(after1.length === 2, `Expected 2 quests after first apply, got ${after1.length}`)
  const q1After1 = c.store.get("quest", q1.id)!
  const q2After1 = after1.find(x => x.id !== q1.id)!
  need(q1After1.campaign?.order === 1 && q2After1.campaign?.id === q1After1.campaign.id && q2After1.campaign.order === 2,
    `Unexpected campaign after first apply: q1=${JSON.stringify(q1After1.campaign)} q2=${JSON.stringify(q2After1.campaign)}`)

  // Apply exact same answer a second time (fresh run, simulating restart) -> still 2 quests.
  god.apply(p, [c.store.get("message", m.id)!], answer, run2)
  need(c.store.all("quest").filter(x => x.project === p.id).length === 2,
    "Applying the same answer twice must not create a second quest.")

  // Simulate crash between post() and close() (note still open on restart) -> still 2 quests and note closes.
  c.store.save("message", { ...c.store.get("message", m.id)!, note: "open", became: undefined })
  god.apply(p, [c.store.get("message", m.id)!], answer, { ...run2, started: run2.started + 1_000 })
  need(c.store.all("quest").filter(x => x.project === p.id).length === 2,
    "Replaying after crash with note still open must not create a duplicate quest.")
  need(c.store.get("message", m.id)?.note === "done", "Replayed open note must close cleanly.")

  // Applying a steer(add) answer twice on a stopped quest (after restart) must make only ONE follow-up quest.
  const qStopped = c.store.save("quest", {
    id: c.store.newId(), n: 10, project: p.id, title: "Stopped one", goal: "Stopped.",
    campaign: { id: "camp-dup-stop", name: "Stopped Camp", order: 1 },
    state: "stopped", round: 1, at: Date.now(),
  })
  const mSteer = god.wish(p, { text: "Add extra check to stopped quest.", about: qStopped.id })
  const sTag = mSteer.id.slice(-6)
  const steerAnswer = {
    reply: "Added.",
    asks: false,
    notes: [{ id: sTag, became: "steer", quest: qStopped.n }],
    steer: [{ quest: qStopped.n, do: "add", text: "Extra check" }],
  }
  const countBefore = c.store.all("quest").filter(x => x.project === p.id).length
  god.apply(p, [mSteer], steerAnswer, run1)
  god.apply(p, [c.store.get("message", mSteer.id)!], steerAnswer, run2)
  const countAfter = c.store.all("quest").filter(x => x.project === p.id).length
  need(countAfter === countBefore + 1, `Applying steer(add) twice on stopped quest must create 1 follow-up, created ${countAfter - countBefore}`)
})
