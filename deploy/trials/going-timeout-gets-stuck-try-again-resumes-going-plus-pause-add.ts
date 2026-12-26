/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { quests, scenario, passCheck } from "../trial-kit.ts"

await scenario("going timeout gets stuck, Try again resumes going, plus pause/add/stop/remove-live", async c => {
  quests.liveTiming.pollMs = 20
  quests.liveTiming.waitMs = 250
  const p = c.project({ push: "alone", live: "https://deploy.example.com/health" })
  let answer: { commit: string } | { why: string } = { commit: "abc123def9999" }
  c.probe.running = async () => answer

  c.agent(byRole({
    leader: json({
      summary: "Write status.txt.",
      hard: 1,
      tasks: [{ n: 1, title: "Write status", brief: "Write status.txt", role: "builder", done_means: "status.txt exists", files: ["status.txt"], after: [] }],
      tests: ["status.txt exists"],
      ask: false,
    }),
    builder: t => {
      t.write("status.txt", `${t.branch}\n`)
      t.ship("Update status.txt")
      return json({ done: true, summary: "Wrote status.txt", checks: [{ what: "cat status.txt", passed: true, saw: "ok" }] })
    },
    check: passCheck,
    judge: json({ passed: true, evidence: ["status.txt exists"], problems: [] }),
  }))

  const q = c.post(p, { title: "Timeout and try again", goal: "status.txt is live" })
  const g = await c.waitFor(q.id, x => x.state === "going" && !!x.pushed)

  // Pause while going is ignored.
  c.act(g, "pause")
  need(c.store.get("quest", q.id)?.state === "going", "Pause must do nothing while going.")

  // Adding words while going creates a follow-up quest.
  const follow = quests.add(g, "Also add a footer")
  need(follow.id !== q.id && follow.goal.includes(`quest ${q.n}`), "Words added while going must make a follow-up quest.")
  c.act(follow, "stop")

  // After waitMs, quest becomes stuck with exact reason.
  const stuck = await c.waitFor(q.id, x => x.state === "stuck")
  need(stuck.why === "It is on main, but deploy.example.com still runs abc123def after 30 minutes.", `Unexpected stuck why: ${stuck.why}`)
  need(stuck.events?.some(e => e.what === "stuck" && e.cause === "live"), `Expected stuck event with cause="live", got ${JSON.stringify(stuck.events?.filter(e => e.what === "stuck"))}`)
  need(stuck.pushed !== undefined, "pushed must remain set while stuck after push.")
  const judgesBefore = c.turns.filter(t => t.title.includes("[ANGEL")).length

  // Try again goes back to going with fresh timer (not Judge), then delivers.
  const oldPushed = stuck.pushed!
  answer = { commit: stuck.commit! }
  c.act(stuck, "again")
  const resumed = c.store.get("quest", q.id)!
  need(resumed.state === "going" && (resumed.pushed ?? 0) >= oldPushed, "Try again after push must return to going with new timer.")
  const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)
  need(c.turns.filter(t => t.title.includes("[ANGEL")).length === judgesBefore, "Try again after push must not re-run Judge.")
  need(done.state === "delivered", "Quest must deliver after Try again.")

  // Words added when stuck after push clear pushed, run a new task, re-judge, re-push, and go live again.
  answer = { why: "The address answered with HTTP 502." }
  const q2 = c.post(p, { title: "Stuck then add words", goal: "status.txt updated" })
  const stuck2 = await c.waitFor(q2.id, x => x.state === "stuck")
  need(stuck2.why?.includes("does not answer") && stuck2.why?.includes("HTTP 502"), `Expected unreachable reason, got: ${stuck2.why}`)
  const judges2Before = c.turns.filter(t => t.title.includes(`[Q${q2.n}][ANGEL`)).length
  quests.liveTiming.waitMs = 30_000
  const afterAdd = quests.add(stuck2, "Fix health check")
  need(afterAdd.id === q2.id && afterAdd.pushed === undefined, "Adding words when stuck after push must clear pushed.")
  const g2 = await c.waitFor(q2.id, x => x.state === "going" && !!x.commit && x.commit !== stuck2.commit)
  need(c.turns.filter(t => t.title.includes(`[Q${q2.n}][ANGEL`)).length > judges2Before, "Must re-judge after adding words to stuck quest.")
  answer = { commit: g2.commit! }
  await c.waitFor(q2.id, x => x.state === "delivered" && !!x.cleaned)

  // Stop while going stops waiting with why saying it is on main.
  answer = { commit: "abc123def9999" }
  const q3 = c.post(p, { title: "Stop while going", goal: "status.txt updated" })
  const g3 = await c.waitFor(q3.id, x => x.state === "going")
  c.act(g3, "stop")
  const stopped3 = await c.waitFor(q3.id, x => x.state === "stopped" && !!x.cleaned)
  need(stopped3.why?.includes("on main"), `Stopped going quest must say it is on main, got: ${stopped3.why}`)

  // Removing project.live while going delivers it immediately.
  const q4 = c.post(p, { title: "Remove live while going", goal: "status.txt updated" })
  await c.waitFor(q4.id, x => x.state === "going")
  c.store.save("project", { ...c.store.get("project", p.id)!, live: undefined })
  await c.waitFor(q4.id, x => x.state === "delivered" && !!x.cleaned)
})
