/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { god, scenario, passCheck } from "../trial-kit.ts"

// --- Additions become the next quest (scenarios a to f) ---

await scenario("addition own topic during working becomes the next quest of the campaign", async c => {
  const p = c.project({ push: "alone" })
  let releaseQ1!: () => void
  const gateQ1 = new Promise<void>(r => { releaseQ1 = r })
  let q1Building = false
  const additionWords = "Also build a webhook retry dashboard on a separate settings tab."
  let q1Number = 0

  c.agent(byRole({
    god: t => {
      const tags = [...t.message.matchAll(/\[([0-9a-f]{6})\]/g)].map(m => m[1]!)
      return json({
        reply: "Created as the next quest in the campaign.",
        asks: false,
        notes: tags.map(id => ({ id, became: "quest", quest: q1Number })),
        quests: [{
          title: "Webhook retry dashboard",
          goal: "Add a webhook retry dashboard tab in settings.",
          notes: tags,
        }],
      })
    },
    leader: t => {
      if (t.message.includes("Quest: Webhook retry dashboard")) {
        return json({
          summary: "Add retry.txt.", hard: 1,
          tasks: [{ n: 1, title: "Write retry", brief: "Write retry.txt", role: "builder", done_means: "ok", files: ["retry.txt"], after: [] }],
          tests: ["ok"], ask: false,
        })
      }
      return json({
        summary: "Add export.txt.", hard: 1,
        tasks: [{ n: 1, title: "Write export", brief: "Write export.txt", role: "builder", done_means: "ok", files: ["export.txt"], after: [] }],
        tests: ["ok"], ask: false,
      })
    },
    builder: async t => {
      if (t.title.includes("Write export")) {
        q1Building = true
        await gateQ1
        t.write("export.txt", "csv\n")
        t.ship("export")
        return json({ done: true, summary: "Wrote export.txt" })
      }
      t.write("retry.txt", "retry\n")
      t.ship("retry")
      return json({ done: true, summary: "Wrote retry.txt" })
    },
    check: passCheck,
    judge: json({ passed: true, built: "Done.", evidence: ["ok"], asked: [{ of: 1, what: "ok", there: true, saw: "ok" }], findings: [] }),
  }))

  const q1 = c.post(p, { title: "CSV export", goal: "Write export.txt.", words: ["Export invoices as CSV."] })
  q1Number = q1.n
  await c.waitUntil("Q1 builder running", () => q1Building, 45_000)

  const wordsBefore = [...(c.store.get("quest", q1.id)?.words ?? [])]
  const tasksBefore = c.tasks(q1.id).length

  const note = god.wish(c.store.get("project", p.id)!, { text: additionWords })
  await c.waitUntil("addition note handled", () => c.store.get("message", note.id)?.note === "done", 45_000)

  const allQuests = c.store.all("quest").filter(x => x.project === p.id)
  need(allQuests.length === 2, `Expected 2 quests after own-topic addition, got ${allQuests.length}`)
  const q1Now = c.store.get("quest", q1.id)!
  const q2 = allQuests.find(x => x.id !== q1.id)!
  need(q1Now.campaign?.id && q1Now.campaign.name === "CSV export" && q1Now.campaign.order === 1,
    `Q1 must get campaign {name:"CSV export", order:1}, got ${JSON.stringify(q1Now.campaign)}`)
  need(q2.campaign?.id === q1Now.campaign.id && q2.campaign.name === q1Now.campaign.name && q2.campaign.order === 2,
    `Q2 must join Q1's campaign at order 2, got ${JSON.stringify(q2.campaign)}`)
  need(!q2.after?.length, `Q2 must not have after set by itself, got ${JSON.stringify(q2.after)}`)
  need(q2.words?.includes(additionWords), `Q2 must carry the exact person words, got ${JSON.stringify(q2.words)}`)
  need(JSON.stringify(q1Now.words) === JSON.stringify(wordsBefore), `Running Q1 must get no new words, got ${JSON.stringify(q1Now.words)}`)
  need(c.tasks(q1.id).length === tasksBefore, `Running Q1 must get no new task, got ${c.tasks(q1.id).length} vs ${tasksBefore}`)

  releaseQ1()
  await c.waitFor(q1.id, x => x.state === "delivered" && !!x.cleaned, 90_000)
  await c.waitFor(q2.id, x => x.state === "delivered" && !!x.cleaned, 90_000)
  need(c.mainFile(p, "export.txt") === "csv\n" && c.mainFile(p, "retry.txt") === "retry\n", "Both quests must deliver to main.")
})
