/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { catalogMod, quests, models, defaultModels, scenario, passCheck } from "../trial-kit.ts"

await scenario("model: quest own model overrides Leader, can be taken back, and answers a limit wait", async c => {
  await catalogMod.refreshModels()
  const sonnet = "claudeAgent/claude-sonnet-5-5:medium"
  const neon = "antigravity/gemini-4-neon:high"
  const glm = "opencode/zai-coding-plan/glm-5.4:high"
  const p = c.project({ push: "alone", fallback: "ask", allowed: { party: [sonnet] } })
  const builderModels: string[] = []
  let releaseT1!: () => void
  const t1Hold = new Promise<void>(r => { releaseT1 = r })
  let t1Started = false

  c.agent(byRole({
    leader: json({
      summary: "Two sequential tasks naming sonnet.",
      hard: 1,
      tasks: [
        { n: 1, title: "Part one", brief: "Write one.txt", role: "builder", model: sonnet, done_means: "one.txt exists", files: ["one.txt"], after: [] },
        { n: 2, title: "Part two", brief: "Write two.txt", role: "builder", model: sonnet, done_means: "two.txt exists", files: ["two.txt"], after: [1] },
      ],
      tests: ["one.txt and two.txt exist"],
      ask: false,
    }),
    builder: async t => {
      builderModels.push(t.model)
      if (t.title.includes("Part one")) {
        t1Started = true
        await t1Hold
        t.write("one.txt", "1\n")
        t.ship("Add one.txt")
        return json({ done: true, summary: "Wrote one.txt", checks: [{ what: "ok", passed: true, saw: "1" }] })
      }
      t.write("two.txt", "2\n")
      t.ship("Add two.txt")
      return json({ done: true, summary: "Wrote two.txt", checks: [{ what: "ok", passed: true, saw: "2" }] })
    },
    check: passCheck,
    judge: json({ passed: true, built: "Wrote both files.", evidence: ["both exist"], problems: [] }),
  }))

  const q = c.post(p, { title: "Own model over Leader", goal: "one.txt and two.txt exist" })
  // Set quest's own party model (NOT in workspace allowed list!) before builders run.
  quests.setQuestModel(q, "party", neon)
  await c.waitUntil("T1 started with own model", () => t1Started)
  // Take own model back while T1 is running: T1 keeps going, T2 returns to the selected builder.
  quests.setQuestModel(q, "party", null)
  releaseT1()
  const done1 = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)
  need(builderModels.length === 2 && builderModels[0] === neon && builderModels[1] === defaultModels.party,
    `Expected T1=${neon} (own over Leader), T2=${defaultModels.party} (after null), got ${JSON.stringify(builderModels)}`)
  let finishedErr = ""
  try { quests.setQuestModel(done1, "party", neon) } catch (e) { finishedErr = e instanceof Error ? e.message : String(e) }
  need(finishedErr.includes("finished"), `Finished quest must refuse quest.model, got: ${finishedErr}`)

  // Part B: quest.model answers a limit wait (q.wants) and resumes with the chosen model (even outside allowed).
  try {
    const p2 = c.project({ push: "alone", fallback: "ask", models: { ...defaultModels, judge: neon }, allowed: { party: [sonnet] } })
    const limModels: string[] = []
    c.agent(byRole({
      leader: json({
        summary: "Write ans.txt.",
        hard: 1,
        tasks: [{ n: 1, title: "Write ans", brief: "Write ans.txt", role: "builder", done_means: "ans.txt exists", files: ["ans.txt"], after: [] }],
        tests: ["ans.txt exists"],
        ask: false,
      }),
      builder: [
        t => {
          limModels.push(t.model)
          return { text: "", error: "Claude usage limit reached (429)", status: "failed" }
        },
        t => {
          limModels.push(t.model)
          t.write("ans.txt", "answered\n")
          t.ship("Add ans.txt")
          return json({ done: true, summary: "Wrote ans.txt", checks: [{ what: "ok", passed: true, saw: "ok" }] })
        },
      ],
      check: passCheck,
      judge: json({ passed: true, built: "Wrote ans.txt.", evidence: ["ok"], problems: [] }),
    }))
    const q2 = c.post(p2, { title: "Own answers limit", goal: "ans.txt exists" })
    const waitingQ = await c.waitFor(q2.id, x => x.wants?.tier === "party")
    quests.setQuestModel(waitingQ, "party", glm)
    const cleared = c.store.get("quest", q2.id)!
    need(!cleared.wants && !cleared.why && cleared.own?.party === glm, `quest.model must clear matching wants/why: ${JSON.stringify(cleared)}`)
    await c.waitFor(q2.id, x => x.state === "delivered" && !!x.cleaned)
    need(limModels.length === 2 && limModels[0] === defaultModels.party && limModels[1] === glm,
      `Expected limit recovery with quest own model ${glm}, got ${JSON.stringify(limModels)}`)
  } finally {
    models.clearLimits()
  }
})
