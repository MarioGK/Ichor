/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import type { Kept } from "../../src/quests.ts"
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { quests, scenario, passCheck } from "../trial-kit.ts"

await scenario("small quest beside running quests waits for none, makes none join for nothing and lands first", async c => {
  const p = c.project({ push: "alone" }, { "other.txt": "o0\n", "same.txt": "s0\n", "tiny.txt": "t0\n" })
  let releaseOther!: () => void, releaseSame!: () => void
  const otherGate = new Promise<void>(r => { releaseOther = r })
  const sameGate = new Promise<void>(r => { releaseSame = r })
  let otherJudged = false, sameBuilding = false
  let otherJudgeRuns = 0, otherShortChecks = 0

  c.agent(byRole({
    leader: t => {
      const isOther = t.message.includes("Other normal quest")
      return json({
        summary: isOther ? "Update other.txt." : "Update same.txt.",
        hard: 1,
        tasks: [{
          n: 1,
          title: isOther ? "Edit other" : "Edit same",
          brief: isOther ? "Write o1 to other.txt" : "Write s1 to same.txt",
          role: "builder",
          done_means: isOther ? "other.txt has o1" : "same.txt has s1",
          files: isOther ? ["other.txt"] : ["same.txt"],
          after: [],
        }],
        tests: ["file updated"],
        ask: false,
      })
    },
    builder: async t => {
      if (t.title.includes("Edit other")) {
        t.write("other.txt", "o1\n")
        t.ship("Edit other.txt")
        return json({ done: true, summary: "Updated other.txt." })
      }
      if (t.title.includes("Edit same")) {
        sameBuilding = true
        await sameGate
        t.write("same.txt", "s1\n")
        t.ship("Edit same.txt")
        return json({ done: true, summary: "Updated same.txt." })
      }
      // Small quest builder edits tiny.txt immediately without waiting for other or same!
      t.write("tiny.txt", "t1\n")
      t.ship("Edit tiny.txt")
      return json({ done: true, small: true, result: "Updated tiny.txt.", summary: "Updated tiny.txt.", proof: [], shots: [] })
    },
    check: t => {
      if (t.title.includes(`[Q${qOther.n}][CHECK]`)) otherShortChecks++
      return passCheck
    },
    judge: async t => {
      if (t.title.includes(`[Q${qOther.n}]`)) {
        otherJudgeRuns++
        otherJudged = true
        await otherGate
        return json({ passed: true, built: "Updated other.txt.", evidence: ["other.txt ok"], problems: [] })
      }
      return json({ passed: true, small: true, built: "Updated.", look: "", evidence: ["ok"], asked: [{ of: 1, what: "ok", there: true, saw: "ok" }], findings: [], shots: [] })
    },
  }))

  const qOther = c.post(p, { title: "Other normal quest", goal: "Other normal quest writes o1 to other.txt" })
  const qSame = c.post(p, { title: "Same normal quest", goal: "Same normal quest writes s1 to same.txt" })
  await c.waitUntil("normal quests running", () => otherJudged && sameBuilding)

  // Small quest even names "builds on quest 1" in text — still waits for none and lands first!
  const qSmall = c.post(p, { title: "Tiny copy fix", goal: `Tiny change builds on quest ${qOther.n} and updates tiny.txt`, small: true })
  quests.setQuestModel(qSmall, "party", p.models.party)
  const doneSmall = await c.waitFor(qSmall.id, x => x.state === "delivered" && !!x.cleaned)
  need(!doneSmall.behind?.length, "Small quest must never wait behind other quests.")
  need(c.store.get("quest", qOther.id)?.state === "judging" && c.store.get("quest", qSame.id)?.state === "working",
    "Small quest must land first while both normal quests are still running.")
  // markMainMoved must NOT mark qOther or qSame because neither touches tiny.txt!
  need(!(c.store.get("quest", qOther.id) as Kept)?.moved, "Small quest on tiny.txt must not mark qOther (other.txt) moved.")
  need(!(c.store.get("quest", qSame.id) as Kept)?.moved, "Small quest on tiny.txt must not mark qSame (same.txt) moved.")

  // Release qOther's Angel: main moved only from qSmall (on tiny.txt), so qOther must go on pushing with NO short check and NO second Angel!
  releaseOther()
  const doneOther = await c.waitFor(qOther.id, x => x.state === "delivered" && !!x.cleaned)
  need(otherShortChecks === 0 && otherJudgeRuns === 1,
    `qOther must not join for a short check or second Angel when only a small quest moved main on another file (shortChecks=${otherShortChecks}, judgeRuns=${otherJudgeRuns}).`)
  need(doneOther.state === "delivered" && c.mainFile(p, "other.txt") === "o1\n" && c.mainFile(p, "tiny.txt") === "t1\n", "Both tiny.txt and other.txt must be on main.")

  // Finish qSame cleanly too.
  releaseSame()
  await c.waitFor(qSame.id, x => x.state === "delivered" && !!x.cleaned)
  need(c.mainFile(p, "same.txt") === "s1\n", "same.txt must be on main.")
})
