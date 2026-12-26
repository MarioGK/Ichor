/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import type { Quest } from "../../src/types.ts"
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { scenario, passCheck } from "../trial-kit.ts"

await scenario("campaign: a part answering with a split gets no second cut", async c => {
  const p = c.project({ push: "alone" })
  let part1LeaderAttempts = 0
  c.agent(byRole({
    leader: t => {
      if (t.message.includes("Quest: Initial wish to cut")) {
        return json({
          campaign: "One Cut Only",
          split: [
            { n: 1, title: "Cut Part 1", goal: "Write p1.txt.", after: [] },
            { n: 2, title: "Cut Part 2", goal: "Write p2.txt.", after: [] },
          ],
          tavern: [],
          helped: [],
        })
      }
      if (t.message.includes("Quest: Cut Part 1")) {
        part1LeaderAttempts++
        if (part1LeaderAttempts === 1) {
          // Try to cut a part again: Ichor must reject as unusable and create no new quests.
          return json({
            campaign: "Nested Cut",
            split: [
              { n: 1, title: "Sub 1", goal: "Sub 1 goal", after: [] },
              { n: 2, title: "Sub 2", goal: "Sub 2 goal", after: [] },
            ],
            tavern: [],
            helped: [],
          })
        }
        return json({
          summary: "Write p1.txt.",
          hard: 1,
          tasks: [{ n: 1, title: "Write p1", brief: "Write p1.txt", role: "builder", done_means: "ok", files: ["p1.txt"], after: [] }],
          tests: ["ok"],
          ask: false,
        })
      }
      return json({
        summary: "Write p2.txt.",
        hard: 1,
        tasks: [{ n: 1, title: "Write p2", brief: "Write p2.txt", role: "builder", done_means: "ok", files: ["p2.txt"], after: [] }],
        tests: ["ok"],
        ask: false,
      })
    },
    builder: t => {
      const f = t.title.includes("p1") ? "p1.txt" : "p2.txt"
      t.write(f, `${f}\n`)
      t.ship(f)
      return json({ done: true, summary: `Wrote ${f}` })
    },
    check: passCheck,
    judge: json({ passed: true, built: "Done.", evidence: ["ok"], asked: [{ of: 1, what: "ok", there: true, saw: "ok" }], findings: [] }),
  }))

  const orig = c.post(p, { title: "Initial wish to cut", goal: "Write p1 and p2" })
  await c.waitUntil("cut creates 2 parts", () => c.store.all("quest").filter(x => x.project === p.id).length === 2, 30_000)
  const [q1, q2] = c.store.all("quest").filter(x => x.project === p.id).sort((a, b) => a.n - b.n) as [Quest, Quest]
  const done1 = await c.waitFor(q1.id, x => x.state === "delivered" && !!x.cleaned, 90_000)
  const done2 = await c.waitFor(q2.id, x => x.state === "delivered" && !!x.cleaned, 90_000)

  const allProjectQuests = c.store.all("quest").filter(x => x.project === p.id)
  need(allProjectQuests.length === 2, `A part must never be cut again; expected 2 quests total, saw ${allProjectQuests.length}`)
  need(part1LeaderAttempts === 2, `Expected Part 1 Leader to retry after rejected split, saw ${part1LeaderAttempts} attempts`)
  const lostEv = (done1.events ?? []).find(e => e.what === "lost" && e.who === "leader" && e.cause === "answer")
  need(lostEv && /cannot be cut again/i.test(lostEv.why ?? ""), `Rejected split on a part must record clear reason, got: ${JSON.stringify(lostEv)}`)
  need(done1.id === orig.id && done2.state === "delivered", "Both parts must deliver after Part 1 retries with a normal plan.")
})
