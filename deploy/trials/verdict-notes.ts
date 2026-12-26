/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { scenario, gitCmd } from "../trial-kit.ts"

await scenario("negative verdict keeps its notes for repair", async c => {
  const p = c.project({ push: "alone" })
  const reason = "style.css: colour changed, has nothing to do with the task"
  let judgeCalls = 0, repairs = 0, repairPrompt = "", mainAtRepair = true

  c.agent(byRole({
    leader: json({
      summary: "Write solo.txt.",
      hard: 1,
      tasks: [{ n: 1, title: "Write solo", brief: "Write v2 to solo.txt", role: "builder", done_means: "solo.txt says v2", proof: [{ run: "grep -q '^v' solo.txt", why: "solo check" }], files: ["solo.txt"], after: [] }],
      tests: ["solo.txt says v2"],
      ask: false,
    }),
    builder: t => {
      t.write("solo.txt", "v2\n")
      t.write("style.css", "body { color: red }\n")
      t.ship("Write solo.txt and change a colour")
      return json({ done: true, summary: "Wrote solo.txt" })
    },
    repair: t => {
      repairs++
      repairPrompt = t.message
      // Nothing may be on main before the repair.
      mainAtRepair = gitCmd(["--git-dir", p.url, "ls-tree", "--name-only", p.branch]).includes("solo.txt")
      t.git("rm", "-q", "style.css")
      t.ship("Take the colour change out")
      return json({ done: true, summary: "Removed style.css" })
    },
    check: () => { throw new Error("No helper check runs any more.") },
    judge: () => {
      judgeCalls++
      if (judgeCalls === 1) return json({ passed: false, evidence: ["style.css changes a colour"], problems: [], notes: [reason] })
      return json({ passed: true, evidence: ["solo.txt says v2", "style.css is not changed"], problems: [], notes: ["The wording of solo.txt could be longer."] })
    },
  }))
  const q = c.post(p, { title: "Solo file without other changes", goal: "solo.txt says v2" })
  const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned, 45_000)

  // The rejection itself: this already worked before the reason was kept.
  need(repairs === 1 && !mainAtRepair && done.round === 2, `Rejection: expected one repair before delivery, saw repairs=${repairs} mainAtRepair=${mainAtRepair} round=${done.round}.`)
  // The reason.
  need(repairPrompt.includes(reason), `Missing reason: the quest was rejected, but the repair was not told why:\n${repairPrompt}`)
  need(!repairPrompt.includes("The Angel did not say why."), `Missing reason: the repair got the generic reason:\n${repairPrompt}`)
  need(judgeCalls === 2, `Expected 2 Angel turns, saw ${judgeCalls}.`)
  need(!c.turns.some(t => t.title.includes("[CHECK]") || t.title.includes("[HELPER]")), "Expected no helper turn.")
  need(c.mainFile(p, "solo.txt") === "v2\n", `Expected solo.txt to say v2, got ${c.mainFile(p, "solo.txt")}`)
})
