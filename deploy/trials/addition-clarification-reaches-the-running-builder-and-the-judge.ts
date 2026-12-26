/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { god, scenario, passCheck } from "../trial-kit.ts"

await scenario("addition clarification reaches the running builder and the judge", async c => {
  const p = c.project({ push: "alone" })
  const builderTurns: string[] = []
  let judgePrompt = ""
  let q1Number = 0
  const clarifyWords = "Format all CSV dates as YYYY-MM-DD and include a UTF-8 BOM."

  c.agent(byRole({
    god: t => {
      const tags = [...t.message.matchAll(/\[([0-9a-f]{6})\]/g)].map(m => m[1]!)
      return json({
        reply: "Added to quest 1.",
        asks: false,
        notes: tags.map(id => ({ id, became: "steer", quest: q1Number })),
        steer: [{ quest: q1Number, do: "add", text: clarifyWords }],
      })
    },
    leader: json({
      summary: "Add export.txt.", hard: 1,
      tasks: [{ n: 1, title: "Write export", brief: "Write export.txt", role: "builder", done_means: "ok", files: ["export.txt"], after: [] }],
      tests: ["ok"], ask: false,
    }),
    builder: t => {
      builderTurns.push(t.message)
      if (builderTurns.length === 1) return { text: "", status: "running" }
      t.write("export.txt", "bom-yyyy-mm-dd\n")
      t.ship("clarified export")
      return json({ done: true, summary: "Added UTF-8 BOM and YYYY-MM-DD" })
    },
    check: passCheck,
    judge: t => {
      judgePrompt = t.message
      return json({
        passed: true, built: "Exported with BOM and YYYY-MM-DD.", evidence: ["ok"],
        asked: [{ of: 1, what: "export", there: true, saw: "ok" }, { of: 2, what: "clarify", there: true, saw: "ok" }],
        findings: [],
      })
    },
  }))

  const q1 = c.post(p, { title: "CSV export", goal: "Write export.txt.", words: ["Export invoices as CSV."] })
  q1Number = q1.n
  await c.waitUntil("builder task running", () => c.tasks(q1.id).some(t => t.state === "running" && !!t.run && !t.run.ended), 45_000)

  const note = god.wish(c.store.get("project", p.id)!, { text: clarifyWords })
  await c.waitUntil("clarification note steered", () => c.store.get("message", note.id)?.note === "done", 45_000)

  const done = await c.waitFor(q1.id, x => x.state === "delivered" && !!x.cleaned, 90_000)
  need(c.store.all("quest").filter(x => x.project === p.id).length === 1, "Clarification must not create a second quest.")
  need(done.words?.includes(clarifyWords), "Clarification words must be saved on Q1.")
  need(builderTurns.length >= 2 && builderTurns.some(m => m.includes(clarifyWords)), `Running builder must receive clarification words: ${JSON.stringify(builderTurns)}`)
  need(judgePrompt.includes(clarifyWords), `Judge must receive clarification words in Wishes:\n${judgePrompt}`)
  need(c.mainFile(p, "export.txt") === "bom-yyyy-mm-dd\n", "Delivered file must reflect clarified work.")
})
