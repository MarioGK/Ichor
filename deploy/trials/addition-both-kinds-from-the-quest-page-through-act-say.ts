/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { finishFakeThread, scenario, passCheck } from "../trial-kit.ts"

await scenario("addition both kinds from the quest page through act(say)", async c => {
  const p = c.project({ push: "alone" })
  const owner = c.store.save("user", { id: "u-page-owner", name: "Owner", email: "o@trial.invalid", role: "owner", at: Date.now() })
  const builderTurns: string[] = []
  const godPrompts: string[] = []
  let csvThread = ""
  let q1Number = 0
  const clarifyWords = "Sort CSV rows newest first."
  const ownTopicWords = "Also add an automatic Slack alert when an invoice is overdue."

  c.agent(byRole({
    god: t => {
      godPrompts.push(t.message)
      const tags = [...t.message.matchAll(/\[([0-9a-f]{6})\]/g)].map(m => m[1]!)
      if (t.message.includes(ownTopicWords)) {
        // Return quest without explicit `next` as well — `about` alone must link it into Q1's campaign!
        return json({
          reply: "Opened as the next quest.",
          asks: false,
          notes: tags.map(id => ({ id, became: "quest" })),
          quests: [{ title: "Slack overdue alerts", goal: "Write slack.txt.", notes: tags }],
        })
      }
      return json({
        reply: "Added to quest.",
        asks: false,
        notes: tags.map(id => ({ id, became: "steer", quest: q1Number })),
        steer: [{ quest: q1Number, do: "add", text: clarifyWords }],
      })
    },
    leader: t => {
      if (t.message.includes("Quest: Slack overdue alerts")) {
        return json({
          summary: "Write slack.txt.", hard: 1,
          tasks: [{ n: 1, title: "Write slack", brief: "Write slack.txt", role: "builder", done_means: "ok", files: ["slack.txt"], after: [] }],
          tests: ["ok"], ask: false,
        })
      }
      return json({
        summary: "Write csv.txt.", hard: 1,
        tasks: [{ n: 1, title: "Write csv", brief: "Write csv.txt", role: "builder", done_means: "ok", files: ["csv.txt"], after: [] }],
        tests: ["ok"], ask: false,
      })
    },
    builder: t => {
      if (t.title.includes("Write csv")) {
        builderTurns.push(t.message)
        csvThread = t.thread
        if (builderTurns.length === 1) return { text: "", status: "running" }
        t.write("csv.txt", "sorted\n")
        t.ship("csv sorted")
        // Keep thread running until we also send the own-topic addition while Q1 is still working!
        return { text: "", status: "running" }
      }
      t.write("slack.txt", "alert\n")
      t.ship("slack")
      return json({ done: true, summary: "Wrote slack.txt" })
    },
    check: passCheck,
    judge: json({ passed: true, built: "Done.", evidence: ["ok"], asked: [{ of: 1, what: "ok", there: true, saw: "ok" }], findings: [] }),
  }))

  const q1 = c.post(p, { title: "CSV export", goal: "Write csv.txt.", words: ["Export CSV."] })
  q1Number = q1.n
  await c.waitUntil("builder task running", () => c.tasks(q1.id).some(t => t.state === "running" && !!t.run && !t.run.ended), 45_000)

  // 1. Clarification from quest page via act(say)
  const r1 = c.act(q1, "say", clarifyWords, owner.id)
  need(!!r1?.note, "act(say) while working must return { note }")
  const m1Before = c.store.get("message", r1!.note!)!
  need(m1Before.about === q1.id && m1Before.by === owner.id && m1Before.note === "open",
    `Clarification note must carry about and writer: ${JSON.stringify(m1Before)}`)
  await c.waitUntil("clarification note closed", () => c.store.get("message", r1!.note!)?.note === "done", 45_000)
  await c.waitUntil("builder got clarification", () => builderTurns.length >= 2 && builderTurns.some(m => m.includes(clarifyWords)), 45_000)
  const m1After = c.store.get("message", r1!.note!)!
  need(m1After.became?.kind === "steer" && m1After.became.quest === q1.id, `Expected steer on Q1, got ${JSON.stringify(m1After.became)}`)
  need(godPrompts.some(pr => pr.includes(`addition to quest ${q1.n}`)), `formatNotes must label addition to quest ${q1.n}`)
  need(c.store.all("quest").filter(x => x.project === p.id).length === 1, "Clarification must not create a second quest.")

  // 2. Own-topic addition from quest page via act(say)
  const r2 = c.act(q1, "say", ownTopicWords, owner.id)
  need(!!r2?.note, "Second act(say) while working must return { note }")
  await c.waitUntil("own-topic note closed", () => c.store.get("message", r2!.note!)?.note === "done", 45_000)
  const m2After = c.store.get("message", r2!.note!)!
  const allQ = c.store.all("quest").filter(x => x.project === p.id)
  need(allQ.length === 2, `Expected 2 quests after own-topic act(say), got ${allQ.length}`)
  const q1Now = c.store.get("quest", q1.id)!
  const q2 = allQ.find(x => x.id !== q1.id)!
  need(m2After.became?.kind === "quest" && m2After.became.quest === q2.id, `Note must link to new quest Q2: ${JSON.stringify(m2After.became)}`)
  need(q1Now.campaign?.id && q1Now.campaign.order === 1 && q2.campaign?.id === q1Now.campaign.id && q2.campaign.order === 2,
    `Expected campaign order 1 and 2, got q1=${JSON.stringify(q1Now.campaign)} q2=${JSON.stringify(q2.campaign)}`)
  need(!q2.after?.length && q2.words?.includes(ownTopicWords) && !q1Now.words?.includes(ownTopicWords),
    "Q2 must hold own-topic words with no after, and Q1 must not get own-topic words.")

  finishFakeThread(csvThread, json({ done: true, summary: "Sorted csv" }))
  await c.waitFor(q1.id, x => x.state === "delivered" && !!x.cleaned, 90_000)
  await c.waitFor(q2.id, x => x.state === "delivered" && !!x.cleaned, 90_000)
  need(c.mainFile(p, "csv.txt") === "sorted\n" && c.mainFile(p, "slack.txt") === "alert\n", "Both quests must deliver.")
})
