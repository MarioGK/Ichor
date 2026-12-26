/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { scenario, passCheck } from "../trial-kit.ts"

await scenario("only-later findings deliver, are kept in full and make exactly one new quest", async c => {
  const p = c.project({ push: "alone" })
  const longLater = `Polish wording in help banner: ${"detail-".repeat(250)}LATER_TAIL_END`
  let judgeCall = 0, repairPrompt = "", judgeRound2Prompt = ""

  c.agent(byRole({
    leader: json({
      summary: "Create feature.txt.",
      hard: 1,
      tasks: [{ n: 1, title: "Write feature", brief: "Write feature.txt", role: "builder", done_means: "feature.txt ok", files: ["feature.txt"], after: [] }],
      tests: ["feature.txt ok"],
      ask: false,
    }),
    builder: t => {
      t.write("feature.txt", "part1\n")
      t.ship("Write feature")
      return json({ done: true, summary: "Wrote feature", checks: [{ what: "cat feature.txt", passed: true, saw: "part1" }] })
    },
    check: passCheck,
    repair: t => {
      repairPrompt = t.message
      t.write("feature.txt", "part1\npart2\n")
      t.ship("Add missing second wish")
      return json({ done: true, summary: "Added part2", checks: [{ what: "cat feature.txt", passed: true, saw: "part1 part2" }] })
    },
    judge: t => {
      judgeCall++
      if (judgeCall === 1) {
        // Passing with a later finding but missing wish #2 in asked -> must be rejected as unusable!
        return json({
          passed: true,
          evidence: ["checked feature.txt"],
          asked: [{ of: 1, what: "feature.txt ok", there: true, saw: "present" }],
          findings: [{ text: "Old tiny nit", stops: "later", was: 0 }],
          gone: [],
        })
      }
      if (judgeCall === 2) {
        // Only a later finding, but wish #2 has there:false -> becomes a must finding ("Asked for and not there"), must NOT pass!
        return json({
          passed: true,
          evidence: ["checked feature.txt"],
          asked: [
            { of: 1, what: "feature.txt ok", there: true, saw: "part1 is there" },
            { of: 2, what: "include part2", there: false, saw: "part2 missing from feature.txt" },
          ],
          findings: [{ text: "Old tiny nit", stops: "later", was: 0 }],
          gone: [],
        })
      }
      // Round 2 after repair: Judge writes passed:false next to ONLY a later finding, with valid asked & evidence, and closes #1 via gone.
      judgeRound2Prompt = t.message
      return json({
        passed: false,
        built: "Added feature.txt with both parts.",
        evidence: ["feature.txt has part1 and part2"],
        asked: [
          { of: 1, what: "feature.txt ok", there: true, saw: "part1 is there" },
          { of: 2, what: "include part2", there: true, saw: "part2 is there" },
        ],
        findings: [{ text: longLater, stops: "later", was: 0 }],
        gone: [1],
      })
    },
  }))

  const q = c.post(p, {
    title: "Feature with later nits",
    goal: "feature.txt has part1",
    words: ["Also include part2"],
    by: "owner-1",
  })
  const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
  need(judgeCall === 3 && done.round === 2, `Expected unusable retry + repair + round 2 pass, saw judgeCall=${judgeCall} round=${done.round}.`)
  need(repairPrompt.includes("Asked for and not there:") && repairPrompt.includes("include part2"),
    `Repair prompt must include missing-asked must finding:\n${repairPrompt}`)
  need(!repairPrompt.includes("Old tiny nit"), `Repair prompt must NOT include later findings:\n${repairPrompt}`)
  need(judgeRound2Prompt.includes("#1 [later, open]: Old tiny nit"), `Round 2 Judge must see earlier open later finding:\n${judgeRound2Prompt}`)

  const f1 = done.findings?.find(f => f.n === 1)
  const f2 = done.findings?.find(f => f.n === 2)
  const f3 = done.findings?.find(f => f.n === 3)
  need(f1 && f1.weight === "later" && !f1.open, `Finding #1 must be closed via gone, got ${JSON.stringify(f1)}`)
  need(f2 && f2.weight === "must" && !f2.open, `Finding #2 must be repaired must, got ${JSON.stringify(f2)}`)
  need(f3 && f3.weight === "later" && f3.open && f3.text === longLater, `Finding #3 must keep full text open, got ${JSON.stringify(f3)}`)

  need(!done.laterQuest && c.store.all("quest").filter(x => x.project === p.id).length === 1, "A suggestion must wait for the owner.")
  c.act(done, "later")
  c.act(done, "later")
  const projQuests = c.store.all("quest").filter(x => x.project === p.id)
  need(projQuests.length === 2, `Expected exactly 1 new quest of what is left, got ${projQuests.length - 1}.`)
  const updatedDone = c.store.get("quest", done.id)!
  const made = projQuests.find(x => x.n === updatedDone.laterQuest)
  need(made && made.title === `Small things left from quest ${done.n}`, `Unexpected later quest: ${JSON.stringify(made)}`)
  need(made.by === "owner-1" && made.hero === done.hero,
    `Later quest must keep by, hero: ${JSON.stringify({ by: made.by, hero: made.hero })}`)
  need(made.goal.includes("LATER_TAIL_END") && made.words?.includes(longLater), "Later quest must include full open later finding text.")
  need(!made.goal.includes("Old tiny nit") && !made.words?.includes("Old tiny nit"), "Closed later finding must not be copied into the new quest.")
  c.store.save("project", { ...c.store.get("project", p.id)!, archived: Date.now() })
})
