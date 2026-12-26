/** What is written goes on until it is live, and a new start is a new hour. Quests 14 and 50 of 25 December 2026 were ended in their last repair. */
import { HOUR } from "../../src/clock.ts"
import { act } from "../../src/quests.ts"
import type { Trial } from "../trial.ts"

const plan = (json: Trial["json"]) => json({ summary: "One.", hard: 1, tests: ["ok"], ask: false, tasks: [{ n: 1, title: "Write it", brief: "Write a.txt", role: "builder", done_means: "ok", proof: [{ run: "grep -q right a.txt", before: true }], files: ["a.txt"], after: [] }] })

export default async ({ scenario, need: must, json, byRole, finishFakeThread }: Trial) => {
  const need: Trial["need"] = must
  await scenario("the hour never ends a quest whose parts are all written", async c => {
    const p = c.project({ push: "alone" }), was = { ...HOUR }
    let repairs = 0
    c.agent(byRole({
      leader: plan(json),
      builder: t => {
        const repair = t.message.includes("compiled and tested everything once, and this failed")
        if (repair && ++repairs === 1) { Object.assign(HOUR, { cut: 1, all: 1 }) }
        t.write("a.txt", repair ? "right\n" : "wrong\n"); t.ship("Write a.txt")
        return json({ done: true, summary: "Wrote it" })
      },
      judge: json({ passed: true, evidence: ["ok"], problems: [] }),
    }))
    try {
      const q = c.post(p, { title: "Late but written", goal: "a.txt" })
      const done = await c.waitFor(q.id, x => x.state === "delivered" || x.state === "stuck")
      need(done.state === "delivered" && repairs === 1 && !done.clock?.again, `It goes live after its repair: ${done.state} ${done.why} ${repairs}`)
    } finally { Object.assign(HOUR, was) }
  })

  await scenario("a quest that is started again has a new hour", async c => {
    const p = c.project({ push: "alone" }), was = { ...HOUR }
    let plans = 0
    c.agent(byRole({
      leader: () => { plans++; return plans < 3 ? { status: "running", text: "" } : plan(json) },
      builder: t => { t.write("a.txt", "right\n"); t.ship("Write a.txt"); return json({ done: true, summary: "Wrote it" }) },
      judge: json({ passed: true, evidence: ["ok"], problems: [] }),
    }))
    try {
      const q = c.post(p, { title: "Again", goal: "a.txt" })
      await c.waitUntil("it is planned", () => c.store.get("quest", q.id)?.leader)
      Object.assign(HOUR, { cut: 1, all: 1 })
      const stuck = await c.waitFor(q.id, x => x.state === "stuck")
      need(/second time/.test(stuck.why ?? ""), `Nothing was written in two hours, so it says so: ${stuck.why}`)
      Object.assign(HOUR, was)
      // Its hour began long ago.
      c.store.save("quest", { ...stuck, clock: { ...stuck.clock!, from: Date.now() - 3 * was.all } })
      plans = 2
      act(c.store.get("quest", q.id)!, "again")
      const done = await c.waitFor(q.id, x => x.state === "delivered" || (x.state === "stuck" && plans > 2))
      need(done.state === "delivered", `The new start is not ended by the old hour: ${done.why}`)
    } finally { Object.assign(HOUR, was) }
  })

  await scenario("a plan that has just come gets the time to be written, however late it is", async c => {
    const p = c.project({ push: "alone" }), threads: string[] = []
    c.agent(byRole({
      leader: plan(json),
      builder: t => { threads.push(t.thread); t.write("a.txt", "right\n"); t.ship("Write a.txt"); return { status: "running", text: "" } },
      judge: json({ passed: true, evidence: ["ok"], problems: [] }),
    }))
    const q = c.post(p, { title: "Late plan", goal: "a.txt" })
    await c.waitUntil("it is being written", () => threads.length === 1 && c.tasks(q.id)[0]?.run)
    c.store.save("quest", { ...c.store.get("quest", q.id)!, clock: { from: Date.now() - 1.6 * HOUR.all } })
    await Bun.sleep(1_500)
    await c.waitUntil("the engine has looked at it", () => true)
    const now = c.store.get("quest", q.id)!
    need(now.state === "working" && !now.clock?.again, `It is still being written: ${now.state} ${now.why}`)
    finishFakeThread(threads[0]!, json({ done: true, summary: "Wrote it" }))
    const done = await c.waitFor(q.id, x => x.state === "delivered" || x.state === "stuck")
    need(done.state === "delivered" && threads.length === 1, `It goes live: ${done.state} ${done.why}`)
  })
}
