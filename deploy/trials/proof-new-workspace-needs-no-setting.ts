/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { god, prompts, scenario } from "../trial-kit.ts"

await scenario("proof: new workspace needs no setting", async c => {
  c.rawAnswers(true)
  // Part A: brand-new workspace with default settings (no live, no folder, no proof setting).
  const p = c.project({ name: "FreshWS" }, { "feat.txt": "before\n" })
  let godAskMsg = ""
  c.agent(byRole({
    god: t => {
      godAskMsg = t.message
      const tag = t.message.match(/\[([0-9a-f]{6})\]/i)?.[1] ?? ""
      return json({ reply: "Done with proof.", asks: false, notes: [{ id: tag, became: "answer" }], quests: [] })
    },
    leader: json({
      summary: "Update feat.txt.",
      hard: 1,
      tasks: [{
        n: 1, title: "Update feat", brief: "Write after to feat.txt", role: "builder",
        done_means: "feat.txt says after",
        proof: [{ run: "grep -q '^after$' feat.txt", before: true }],
        files: ["feat.txt"], after: [],
      }],
      tests: ["feat.txt says after"],
      ask: false,
    }),
    builder: t => {
      t.write("feat.txt", "after\n")
      t.ship("Write after")
      return json({ done: true, result: "Updated feat.txt.", summary: "feat.txt says after." })
    },
    judge: json({ passed: true, built: "Updated feat.txt.", evidence: ["ok"], asked: [{ of: 1, what: "feat", there: true, saw: "ok", proof: ["P1"] }], findings: [] }),
  }))
  const q = c.post(p, { title: "Default proof", goal: "feat.txt says after" })
  const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)
  need(done.proofs?.[0]?.state === "ok", "Fresh workspace must prove tasks without any setup.")
  const note = god.wish(c.store.get("project", p.id)!, { text: "Is it done?" })
  await c.waitUntil("god answers", () => c.store.get("message", note.id)?.note === "done" && !!godAskMsg)
  need(godAskMsg.includes(prompts.QUEST_PROOF_RULE) && godAskMsg.includes("1 of 1 proven."),
    `God turn must include proof rule and proofLine:\n${godAskMsg}`)

  // Part B: workspace with live address opens `page` proof via probe.page right before delivery and turns path look into full https link.
  const pLive = c.project({ name: "LiveWS", live: "https://live.example.test/version" })
  const pageCalls: string[] = []
  c.probe.running = async () => ({ commit: c.mainCommit(pLive) })
  c.probe.page = async (target, live) => {
    pageCalls.push(`${target} @ ${live}`)
    return { status: 200 }
  }
  c.agent(byRole({
    leader: json({
      summary: "Update dashboard page.",
      hard: 1,
      tasks: [{
        n: 1, title: "Update dashboard", brief: "Write dash.txt", role: "builder",
        done_means: "dash.txt exists",
        proof: [{ page: "/dashboard", why: "live page check" }],
        files: ["dash.txt"], after: [],
      }],
      tests: ["/dashboard returns 200"],
      ask: false,
    }),
    builder: t => {
      t.write("dash.txt", "ok\n")
      t.ship("Write dash.txt")
      return json({ done: true, result: "Added dashboard.", summary: "dash.txt added." })
    },
    judge: json({ passed: true, built: "Added dashboard.", look: "/dashboard", evidence: ["ok"], asked: [{ of: 1, what: "dashboard", there: true, saw: "ok", proof: ["P1"] }], findings: [] }),
  }))
  const qLive = c.post(pLive, { title: "Live page proof", goal: "Dashboard answers 200" })
  const doneLive = await c.waitFor(qLive.id, x => x.state === "delivered" && !!x.cleaned)
  need(pageCalls.length === 1 && pageCalls[0] === "/dashboard @ https://live.example.test/version",
    `Expected probe.page call before delivery, saw ${JSON.stringify(pageCalls)}`)
  need(doneLive.proofs?.[0]?.state === "ok" && doneLive.proofs?.[0]?.status === 200,
    `Expected ok page proof with status 200, got ${JSON.stringify(doneLive.proofs)}`)
  const liveMsg = c.store.all("message").find(m => m.id.startsWith(`done-${qLive.id}-`))
  const liveLines = liveMsg?.text.split("\n") ?? []
  need(liveLines.length === 3 && liveLines[1]!.includes("answered 200") && liveLines[2] === "https://live.example.test/dashboard",
    `Expected live page proofLine and full https look link:\n${liveMsg?.text}`)
})
