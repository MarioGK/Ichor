/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { scenario, passCheck } from "../trial-kit.ts"

await scenario("long plan brief, done_means and test reach builder and Judge whole", async c => {
  const p = c.project({ push: "alone" })
  const makeMarked = (len: number, start: string, end: string) =>
    `${start}${"w ".repeat(Math.floor((len - start.length - end.length) / 2))}${end}`.padEnd(len, "x").slice(0, len - end.length) + end
  const longBrief = makeMarked(9_000, "BRIEF_START_9K ", " BRIEF_END_9K")
  const longDoneMeans = makeMarked(2_000, "DONE_START_2K ", " DONE_END_2K")
  const longTest = makeMarked(1_000, "TEST_START_1K ", " TEST_END_1K")
  const assumedLine = "Assume single-file output stays UTF-8 (ASSUMED_MARK_END)"
  need(longBrief.length === 9_000 && longDoneMeans.length === 2_000 && longTest.length === 1_000,
    `Bad test string lengths: ${longBrief.length}, ${longDoneMeans.length}, ${longTest.length}`)

  let builderPrompt = "", judgePrompt = ""
  c.agent(byRole({
    leader: json({
      summary: "Write whole.txt with long plan fields.",
      hard: 1,
      tasks: [{ n: 1, title: "Write whole", brief: longBrief, role: "builder", done_means: longDoneMeans, files: ["whole.txt"], after: [] }],
      tests: [longTest],
      assumed: [assumedLine],
      ask: false,
    }),
    builder: t => {
      builderPrompt = t.message
      t.write("whole.txt", "whole\n")
      t.ship("Write whole.txt")
      return json({ done: true, summary: "Wrote whole.txt", checks: [{ what: "cat whole.txt", passed: true, saw: "whole" }] })
    },
    check: passCheck,
    judge: t => {
      judgePrompt = t.message
      return json({ passed: true, evidence: ["whole.txt verified"], problems: [] })
    },
  }))

  const q = c.post(p, { title: "Long plan uncut", goal: "whole.txt exists" })
  const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
  need(builderPrompt.includes("BRIEF_START_9K") && builderPrompt.includes("BRIEF_END_9K") && builderPrompt.includes(longBrief),
    "Builder must receive the full 9,000-char brief with its end mark.")
  need(builderPrompt.includes("DONE_START_2K") && builderPrompt.includes("DONE_END_2K") && builderPrompt.includes(longDoneMeans),
    "Builder must receive the full 2,000-char done_means with its end mark.")
  need(judgePrompt.includes("DONE_START_2K") && judgePrompt.includes("DONE_END_2K") && judgePrompt.includes(longDoneMeans),
    "Judge must receive the full 2,000-char done_means with its end mark.")
  need(judgePrompt.includes("TEST_START_1K") && judgePrompt.includes("TEST_END_1K") && judgePrompt.includes(longTest),
    "Judge must receive the full 1,000-char test with its end mark.")
  need(judgePrompt.includes("ASSUMED_MARK_END"), "Judge must receive q.plan.assumed.")
  need(done.plan?.tests[0] === longTest && done.plan?.assumed[0] === assumedLine, "Stored quest.plan must keep tests and assumed uncut.")
  need(c.mainFile(p, "whole.txt") === "whole\n", "whole.txt must be on main.")
})
