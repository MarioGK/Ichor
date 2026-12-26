/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { scenario, passCheck } from "../trial-kit.ts"

await scenario("campaign: cut inside an existing campaign keeps id, shifts later orders, and updates after", async c => {
  const p = c.project({ push: "alone" })
  const campId = "camp-existing-1"
  const campName = "Existing Vein"

  // Seed Q1 (order 1, delivered), Q2 (order 2, will be cut), Q3 (order 3, after Q2), Q4 (order 4, after Q3).
  const q1 = c.store.save("quest", {
    id: "q-ex-1", n: 1, project: p.id,
    campaign: { id: campId, name: campName, order: 1 },
    title: "Step One", goal: "Done step one", state: "delivered", round: 1, at: Date.now() - 10_000, ended: Date.now() - 5_000, closed: true, cleaned: true,
  })
  let release2B!: () => void
  const gate2B = new Promise<void>(r => { release2B = r })
  let part2BBuilding = false
  let q3LeaderStarted = false

  c.agent(byRole({
    leader: t => {
      if (t.message.includes("Quest: Step Two Big")) {
        return json({
          campaign: "Leader Suggested Name",
          split: [
            { n: 1, title: "Step 2A", goal: "Write s2a.txt.", after: [] },
            { n: 2, title: "Step 2B", goal: "Write s2b.txt.", after: [1] },
          ],
          tavern: [],
          helped: [],
        })
      }
      if (t.message.includes("Quest: Step 2A")) {
        return json({
          summary: "Write s2a.", hard: 1,
          tasks: [{ n: 1, title: "Write s2a", brief: "Write s2a.txt", role: "builder", done_means: "ok", files: ["s2a.txt"], after: [] }],
          tests: ["ok"], ask: false,
        })
      }
      if (t.message.includes("Quest: Step 2B")) {
        return json({
          summary: "Write s2b.", hard: 1,
          tasks: [{ n: 1, title: "Write s2b", brief: "Write s2b.txt", role: "builder", done_means: "ok", files: ["s2b.txt"], after: [] }],
          tests: ["ok"], ask: false,
        })
      }
      if (t.message.includes("Quest: Step Three")) {
        q3LeaderStarted = true
        return json({
          summary: "Write s3.", hard: 1,
          tasks: [{ n: 1, title: "Write s3", brief: "Write s3.txt", role: "builder", done_means: "ok", files: ["s3.txt"], after: [] }],
          tests: ["ok"], ask: false,
        })
      }
      return json({
        summary: "Write s4.", hard: 1,
        tasks: [{ n: 1, title: "Write s4", brief: "Write s4.txt", role: "builder", done_means: "ok", files: ["s4.txt"], after: [] }],
        tests: ["ok"], ask: false,
      })
    },
    builder: async t => {
      if (t.title.includes("s2b")) {
        part2BBuilding = true
        await gate2B
      }
      const f = /Write (s\w+)/.exec(t.title)?.[1] ?? "s"
      t.write(`${f}.txt`, `${f}\n`)
      t.ship(f)
      return json({ done: true, summary: `Wrote ${f}.txt` })
    },
    check: passCheck,
    judge: json({ passed: true, built: "Done.", evidence: ["ok"], asked: [{ of: 1, what: "ok", there: true, saw: "ok" }], findings: [] }),
  }))

  const q2 = c.post(p, { title: "Step Two Big", goal: "Do big step two", campaign: { id: campId, name: campName, order: 2 } })
  const q3 = c.post(p, { title: "Step Three", goal: "Write s3.txt.", campaign: { id: campId, name: campName, order: 3 }, after: [q2.n] })
  const q4 = c.post(p, { title: "Step Four", goal: "Write s4.txt.", campaign: { id: campId, name: campName, order: 4 }, after: [q3.n] })

  // Wait until Q2 is cut, Q2 (2A) finishes, and 2B starts building.
  await c.waitUntil("Step 2B starts building", () => part2BBuilding, 90_000)

  const allEx = c.store.all("quest").filter(x => x.project === p.id)
  need(allEx.length === 5, `Expected 5 quests in existing campaign after 2-way cut, got ${allEx.length}`)
  const q2Now = c.store.get("quest", q2.id)!
  const q2B = allEx.find(x => x.title === "Step 2B")!
  const q3Now = c.store.get("quest", q3.id)!
  const q4Now = c.store.get("quest", q4.id)!
  need(q2B, "Step 2B must exist.")

  // Keep existing campaign id and name; orders must be 1, 2, 3, 4, 5.
  for (const [label, q, expectedOrder] of [
    ["q1", c.store.get("quest", q1.id)!, 1],
    ["q2A", q2Now, 2],
    ["q2B", q2B, 3],
    ["q3", q3Now, 4],
    ["q4", q4Now, 5],
  ] as const) {
    need(q.campaign?.id === campId && q.campaign?.name === campName && q.campaign?.order === expectedOrder,
      `${label}: expected {id:${campId}, name:${campName}, order:${expectedOrder}}, got ${JSON.stringify(q.campaign)}`)
  }
  need(JSON.stringify(q3Now.after) === JSON.stringify([q2.n, q2B.n].sort((a, b) => a - b)),
    `Q3 must now wait for all parts of Q2 (${q2.n} and ${q2B.n}), got ${JSON.stringify(q3Now.after)}`)
  need(JSON.stringify(q4Now.after) === JSON.stringify([q3.n]), `Q4 after must remain [${q3.n}], got ${JSON.stringify(q4Now.after)}`)
  need(!q3LeaderStarted, "Q3 must still wait while Step 2B is building (even after Step 2A delivered).")

  release2B()
  await c.waitFor(q2.id, x => x.state === "delivered" && !!x.cleaned, 90_000)
  await c.waitFor(q2B.id, x => x.state === "delivered" && !!x.cleaned, 90_000)
  await c.waitFor(q3.id, x => x.state === "delivered" && !!x.cleaned, 90_000)
  await c.waitFor(q4.id, x => x.state === "delivered" && !!x.cleaned, 90_000)
  need(q3LeaderStarted, "Q3 must plan and deliver after both 2A and 2B deliver.")
  need(c.mainFile(p, "s2a.txt") === "s2a\n" && c.mainFile(p, "s2b.txt") === "s2b\n" && c.mainFile(p, "s3.txt") === "s3\n" && c.mainFile(p, "s4.txt") === "s4\n",
    "All parts and following quests must land on main.")
})
