/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { quests, scenario, passCheck } from "../trial-kit.ts"

await scenario("campaign: Leader and Angel only judge own part, later addition counts, normal quest keeps same Judge prompt", async c => {
  c.rawAnswers(true)
  const p = c.project({ name: "CampScope", push: "alone" }, { "norm.txt": "0\n", "alpha.txt": "0\n", "beta.txt": "0\n", "nit.txt": "0\n" })
  const seen = {
    normJudge: "",
    alphaLeader: "", alphaParty: "", alphaJudge: "",
    betaLeader: "", betaJudge: "",
  }
  const wholeWish = "Build alpha widget in alpha.txt AND build beta widget in beta.txt (also mentions builds on quest 1)"
  // The normal quest's later finding starts its own quest before the campaign.
  const fileFor = (message: string) => {
    if (message.includes("Quest: Normal quest\n")) return "norm.txt"
    if (message.includes("Quest: Alpha widget\n")) return "alpha.txt"
    if (message.includes("Quest: Beta widget\n")) return "beta.txt"
    need(message.includes("Quest: Small things left from quest "), `Unexpected quest:\n${message}`)
    return "nit.txt"
  }

  c.agent(byRole({
    leader: t => {
      if (t.message.includes("Quest: Alpha widget\n")) seen.alphaLeader = t.message
      if (t.message.includes("Quest: Beta widget\n")) seen.betaLeader = t.message
      const file = fileFor(t.message)
      return json({
        summary: `Update ${file}`,
        hard: 1,
        tasks: [{
          n: 1, title: `Edit ${file}`, brief: `Write done to ${file}`, role: "builder", done_means: `${file} says done`,
          proof: [{ run: `grep -q '^done$' ${file}`, before: true }],
          files: [file], after: [],
        }],
        tests: [`grep -q '^done$' ${file}`],
        ask: false,
      })
    },
    builder: t => {
      if (t.message.includes("Quest: Alpha widget\n")) seen.alphaParty = t.message
      const file = fileFor(t.message)
      t.write(file, "done\n")
      t.ship(`Update ${file}`)
      return json({ done: true, result: `Updated ${file}.`, summary: `Updated ${file}.` })
    },
    check: passCheck,
    judge: t => {
      if (fileFor(t.message) === "nit.txt") return json({ passed: true, built: "Style nit fixed.", evidence: ["P1"], findings: [] })
      if (t.message.includes("Quest: Normal quest\n")) {
        seen.normJudge = t.message
        return json({
          passed: true, built: "Norm done.", evidence: ["P1"],
          asked: [
            { of: 1, what: "Write done to norm.txt", there: true, saw: "verified", proof: ["P1"] },
            { of: 2, what: "Normal user words", there: true, saw: "verified", proof: ["P1"] },
          ],
          findings: [{ text: "Minor style nit", plain: "Minor style nit", stops: "later", was: 0 }],
        })
      }
      if (t.message.includes("Quest: Alpha widget\n")) {
        seen.alphaJudge = t.message
        // With a later finding, askedUsable() runs: passing ONLY wish 1 proves wishesOf skipped the whole campaign wish!
        return json({
          passed: true, built: "Alpha done.", evidence: ["P1"],
          asked: [{ of: 1, what: "Build alpha widget in alpha.txt", there: true, saw: "verified", proof: ["P1"] }],
          findings: [{ text: "Alpha nit", plain: "Alpha nit", stops: "later", was: 0 }],
        })
      }
      seen.betaJudge = t.message
      // Beta got a later addition: both wish 1 (goal) and wish 2 (later addition) must be checked!
      return json({
        passed: true, built: "Beta done.", evidence: ["P1"],
        asked: [
          { of: 1, what: "Build beta widget in beta.txt", there: true, saw: "verified", proof: ["P1"] },
          { of: 2, what: "Also add beta keyboard shortcut", there: true, saw: "verified", proof: ["P1"] },
        ],
        findings: [{ text: "Beta nit", plain: "Beta nit", stops: "later", was: 0 }],
      })
    },
  }))

  // 1. Normal quest keeps exact same Judge prompt as before (no Campaign section, includes words as wish 2).
  const qNorm = c.post(p, { title: "Normal quest", goal: "Write done to norm.txt", words: ["Normal user words"] })
  await c.waitFor(qNorm.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
  need(!seen.normJudge.includes("Campaign:") && seen.normJudge.includes("1. Write done to norm.txt") && seen.normJudge.includes("2. Normal user words"),
    `Normal quest Judge prompt changed unexpectedly:\n${seen.normJudge}`)

  // 2. Campaign quests: Alpha (part 1) and Beta (part 2, after Alpha) with wholeWish in words & whole=1.
  const campId = c.store.newId()
  const qAlpha = c.post(p, {
    title: "Alpha widget", goal: "Build alpha widget in alpha.txt",
    words: [wholeWish], whole: 1, campaign: { id: campId, name: "Widgets", order: 1 },
  })
  const qBeta = c.post(p, {
    title: "Beta widget", goal: "Build beta widget in beta.txt",
    words: [wholeWish], whole: 1, campaign: { id: campId, name: "Widgets", order: 2 }, after: [qAlpha.n],
  })
  // Add a later owner addition to Beta while it waits behind Alpha.
  quests.add(qBeta, "Also add beta keyboard shortcut")

  await c.waitFor(qAlpha.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
  await c.waitFor(qBeta.id, x => x.state === "delivered" && !!x.cleaned, 45_000)

  // Alpha Leader: Campaign section names part 1 of 2, lists Beta, says Plan ONLY this quest's goal, gives wholeWish for orientation only, and no "The person's own words:".
  need(seen.alphaLeader.includes('part 1 of 2 in campaign "Widgets"') && seen.alphaLeader.includes(`Quest ${qBeta.n}: Beta widget`) && seen.alphaLeader.includes("Plan ONLY this quest's goal.") && seen.alphaLeader.includes("orientation only") && !seen.alphaLeader.includes("The person's own words:"),
    `Unexpected Alpha Leader prompt:\n${seen.alphaLeader}`)
  // Alpha Party: only part + other title + not to do them, NOT the whole wish.
  need(seen.alphaParty.includes('Part 1 of 2 in campaign "Widgets"') && seen.alphaParty.includes("Beta widget") && !seen.alphaParty.includes("AND build beta widget"),
    `Unexpected Alpha Party prompt:\n${seen.alphaParty}`)
  // Alpha Judge: Campaign note says no finding for other part, and Wishes section has ONLY goal (not wholeWish).
  need(seen.alphaJudge.includes("no finding") && seen.alphaJudge.includes("1. Build alpha widget in alpha.txt") && !seen.alphaJudge.includes("AND build beta widget"),
    `Unexpected Alpha Judge prompt:\n${seen.alphaJudge}`)

  // Beta Leader & Judge: include later addition, still exclude wholeWish from Wishes.
  need(seen.betaLeader.includes("The person's own words:") && seen.betaLeader.includes("Also add beta keyboard shortcut"),
    `Beta Leader must see later addition under The person's own words:\n${seen.betaLeader}`)
  need(seen.betaJudge.includes("1. Build beta widget in beta.txt") && seen.betaJudge.includes("2. Also add beta keyboard shortcut") && !seen.betaJudge.includes("AND build beta widget"),
    `Beta Judge must check goal + later addition without wholeWish:\n${seen.betaJudge}`)
})
