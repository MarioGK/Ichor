/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { quests, setPause, scenario } from "../trial-kit.ts"

await scenario("a pause is no end: quiet turn answers after one question across all roles", async c => {
  setPause(150, 40)
  const p = c.project({ push: "alone" })
  const askCount = { leader: 0, builder: 0, scout: 0, judge: 0 }
  let pausedChecked = false, builderPausedThread = ""
  c.agent(byRole({
    leader: t => {
      if (t.turn === 1) return 'Reading repository files... {"files":3}'
      askCount.leader++
      need(/turn ended without the asked answer/i.test(t.message), `Leader follow-up must ask for the answer: ${t.message}`)
      return json({
        summary: "Build two files and scout them.",
        hard: 1,
        tasks: [
          { n: 1, title: "Write alpha", brief: "Write alpha.txt", role: "builder", done_means: "alpha.txt exists", files: ["alpha.txt"], after: [] },
          { n: 2, title: "Write beta", brief: "Write beta.txt", role: "builder", done_means: "beta.txt exists", files: ["beta.txt"], after: [] },
          { n: 3, title: "Inspect output", brief: "Review alpha.txt", role: "scout", done_means: "Report summarizes alpha.txt", files: [], after: [1, 2] },
        ],
        tests: ["alpha.txt and beta.txt exist"],
        ask: false,
      })
    },
    builder: t => {
      if (t.title.includes("Write beta")) {
        t.write("beta.txt", "beta\n")
        t.ship("Write beta.txt")
        return json({ done: true, summary: "Wrote beta.txt" })
      }
      if (t.turn === 1) {
        builderPausedThread = t.thread
        return "Halfway through alpha.txt..."
      }
      askCount.builder++
      need(/turn ended without the asked answer/i.test(t.message), `Builder follow-up must ask for the answer: ${t.message}`)
      t.write("alpha.txt", "alpha\n")
      t.ship("Write alpha.txt")
      return json({ done: true, summary: "Wrote alpha.txt after question" })
    },
    scout: t => {
      if (t.turn === 1) return "Scanning alpha.txt..."
      askCount.scout++
      need(/turn ended without the asked answer/i.test(t.message), `Scout follow-up must ask for the answer: ${t.message}`)
      return json({ done: true, result: "alpha.txt looks good", summary: "Verified alpha.txt.", suggests: [] })
    },
    judge: t => {
      if (t.turn === 1) return "Testing end-to-end..."
      askCount.judge++
      need(/turn ended without the asked answer/i.test(t.message), `Angel follow-up must ask for the answer: ${t.message}`)
      return json({ passed: true, evidence: ["alpha.txt and beta.txt verified"], problems: [] })
    },
  }))

  const q = c.post(p, { title: "Ask once across all roles", goal: "alpha.txt and beta.txt exist" })
  // Verify that pausing the quest holds the question until resumed.
  await c.waitUntil("builder paused on turn 1", () => !!builderPausedThread && c.turns.some(t => t.thread === builderPausedThread))
  c.act(q, "pause")
  for (let i = 0; i < 8; i++) { quests.tick(); await Bun.sleep(40) }
  const askedWhilePaused = askCount.builder
  need(askedWhilePaused === 0, `Paused quest must hold question until resumed, saw ${askedWhilePaused} builder questions while paused.`)
  pausedChecked = true
  c.act(q, "resume")

  const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)
  need(pausedChecked, "Pause guard check must have run.")
  need(askCount.leader === 1, `Expected 1 Leader question, saw ${askCount.leader}.`)
  need(askCount.builder === 1, `Expected 1 builder question, saw ${askCount.builder}.`)
  need(askCount.scout === 1, `Expected 1 scout question, saw ${askCount.scout}.`)
  need(askCount.judge === 1, `Expected 1 Angel question, saw ${askCount.judge}.`)
  const losses = (done.events ?? []).filter(e => e.what === "lost" || e.what === "again")
  need(losses.length === 0, `Expected no lost try across all roles, saw ${JSON.stringify(losses)}.`)
  for (const t of c.tasks(q.id)) need(t.tries === 1, `Task ${t.n} expected tries === 1, saw ${t.tries}.`)
  need(c.mainFile(p, "alpha.txt") === "alpha\n" && c.mainFile(p, "beta.txt") === "beta\n", "Both files must reach main.")
})
