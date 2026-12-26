/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { quests, models, scenario } from "../trial-kit.ts"

await scenario("small quest is built, looked at once and delivered", async c => {
  const fallbackJudge = "claudeAgent/claude-sonnet-5-6:high"
  const p = c.project({ push: "alone", fallback: "auto", allowed: { judge: [fallbackJudge] } }, { "copy.txt": "Hello world\n" })
  let builderPrompt = "", lookPrompt = "", lookModel = ""
  c.agent(byRole({
    builder: t => {
      builderPrompt = t.message
      t.write("copy.txt", "Hello Ichor\n")
      t.ship("Change greeting word")
      return json({ done: true, small: true, result: "Updated copy.txt.", summary: "Changed world to Ichor in copy.txt.", proof: [], shots: [] })
    },
    judge: t => {
      lookPrompt = t.message
      lookModel = t.model
      return json({
        passed: true,
        small: true,
        built: "Changed greeting word in copy.txt.",
        look: "copy.txt",
        evidence: ["copy.txt now says Hello Ichor"],
        asked: [{ of: 1, what: "Change world to Ichor", there: true, saw: "Hello Ichor" }],
        findings: [],
        shots: [],
      })
    },
  }))

  const q = c.post(p, { title: "Change greeting word", goal: "Change world to Ichor in copy.txt", small: true, wished: Date.now() - 5_000 })
  quests.setQuestModel(q, "party", p.models.party)
  need(q.small === true && !q.hero && q.state === "working", `Small quest must skip Leader and enter working immediately: ${JSON.stringify(q)}`)
  need(!(q.events ?? []).some(e => e.what === "taken"), "Small quest must not emit a taken event.")
  const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)
  need(c.turns.length === 2, `Expected exactly 2 agent turns (builder + Angel), saw ${c.turns.length}: ${c.turns.map(t => t.title).join(", ")}`)
  need(!c.turns.some(t => t.title.includes("[LEADER]") || t.title.includes("[CHECK]")), "Small quest must run neither Leader nor helper check.")
  need(lookModel === "claudeAgent/claude-opus-5-6:medium", `Expected Angel at medium effort, got ${lookModel}.`)
  need(builderPrompt.includes("fast lane builder") && builderPrompt.includes("done:false, small:false"), `Expected prompts.small:\n${builderPrompt}`)
  need(lookPrompt.includes("quick look") && lookPrompt.includes("git diff origin/main...HEAD"), `Expected prompts.look:\n${lookPrompt}`)
  need(done.commit === c.mainCommit(p) && !!done.onto && done.onto !== done.commit, `Expected commit and onto stored: commit=${done.commit} onto=${done.onto}`)
  need(c.mainFile(p, "copy.txt") === "Hello Ichor\n", "Updated copy.txt must be on main.")

  // Also verify limit hit on medium-effort Angel charges the allowed model (opus:high) and switches to sonnet:medium instead of looping.
  const judgeModels: string[] = []
  c.agent(byRole({
    builder: t => {
      t.write("copy.txt", "Hello fast lane\n")
      t.ship("Update copy.txt again")
      return json({ done: true, small: true, result: "Updated copy.txt.", summary: "Updated copy.txt.", proof: [], shots: [] })
    },
    judge: t => {
      judgeModels.push(t.model)
      if (judgeModels.length === 1) return { text: "usage limit reached (429)", status: "failed" }
      return json({ passed: true, small: true, built: "Updated copy.txt.", look: "", evidence: ["verified"], asked: [{ of: 1, what: "Update copy", there: true, saw: "ok" }], findings: [], shots: [] })
    },
  }))
  try {
    const q2 = c.post(p, { title: "Medium limit fallback", goal: "Update copy.txt", small: true })
    quests.setQuestModel(q2, "party", p.models.party)
    const done2 = await c.waitFor(q2.id, x => x.state === "delivered" && !!x.cleaned)
    need(judgeModels.join(",") === "claudeAgent/claude-opus-5-6:medium,claudeAgent/claude-sonnet-5-6:medium",
      `Limit on medium-effort look must charge allowed model and switch to fallback at medium, saw ${judgeModels.join(",")}`)
    need(done2.judge?.model === "claudeAgent/claude-sonnet-5-6:medium" && done2.judge?.picked === fallbackJudge,
      `Run must record actual model and picked allowed model: ${JSON.stringify(done2.judge)}`)
  } finally {
    models.clearLimits()
  }
})
