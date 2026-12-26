/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { statusMod, scenario, passCheck } from "../trial-kit.ts"

await scenario("campaign: stopped in the middle holds dependent quest until restarted or Start anyway while others go on", async c => {
  const p = c.project({ name: "CampStop", push: "alone" }, { "a.txt": "0\n", "b.txt": "0\n", "c.txt": "0\n", "d.txt": "0\n", "b2.txt": "0\n", "c2.txt": "0\n", "p3.txt": "0\n" })
  let releaseB!: () => void
  const gateB = new Promise<void>(r => { releaseB = r })
  let bBuilderStarted = false, bRuns = 0, cLeaderStarted = false, c2LeaderStarted = false

  c.agent(byRole({
    leader: t => {
      if (t.message.includes("Quest: Part C\n")) cLeaderStarted = true
      if (t.message.includes("Quest: Part C2\n")) c2LeaderStarted = true
      const tag = t.message.includes("Quest: Part A\n") ? "a"
        : t.message.includes("Quest: Part B2\n") ? "b2"
        : t.message.includes("Quest: Part B\n") ? "b"
        : t.message.includes("Quest: Part C2\n") ? "c2"
        : t.message.includes("Quest: Part C\n") ? "c"
        : t.message.includes("Quest: Part D\n") ? "d"
        : "p3"
      return json({
        summary: `Work on ${tag}`,
        hard: 1,
        tasks: [{ n: 1, title: `Edit ${tag}`, brief: `Write ${tag}.txt`, role: "builder", done_means: "ok", files: [`${tag}.txt`], after: [] }],
        tests: ["ok"],
        ask: false,
      })
    },
    builder: async t => {
      const m = /Edit (\w+)/.exec(t.title)
      const tag = m?.[1] ?? "a"
      if (tag === "b") {
        bRuns++
        if (bRuns === 1) {
          bBuilderStarted = true
          await gateB
        }
      }
      t.write(`${tag}.txt`, `${tag}-done\n`)
      t.ship(`Done ${tag}`)
      return json({ done: true, summary: `Done ${tag}.` })
    },
    check: passCheck,
    judge: json({ passed: true, built: "Done.", evidence: ["ok"], findings: [] }),
  }))

  const campId = c.store.newId()
  const qA = c.post(p, { title: "Part A", goal: "Part A writes a.txt", campaign: { id: campId, name: "Flow", order: 1 }, words: ["Whole flow wish"], whole: 1 })
  const qB = c.post(p, { title: "Part B", goal: "Part B writes b.txt", campaign: { id: campId, name: "Flow", order: 2 }, after: [qA.n], words: ["Whole flow wish"], whole: 1 })
  const qC = c.post(p, { title: "Part C", goal: "Part C writes c.txt", campaign: { id: campId, name: "Flow", order: 3 }, after: [qB.n], words: ["Whole flow wish"], whole: 1 })
  const qD = c.post(p, { title: "Part D", goal: "Part D writes d.txt", campaign: { id: campId, name: "Flow", order: 4 }, words: ["Whole flow wish"], whole: 1 })

  // A and D deliver; B starts building, then we stop B.
  await c.waitFor(qA.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
  await c.waitFor(qD.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
  await c.waitUntil("B builder starts", () => bBuilderStarted)
  c.act(c.store.get("quest", qB.id)!, "stop")
  releaseB()
  await c.waitFor(qB.id, x => x.state === "stopped")

  // C keeps waiting with behindStopped, true plain sentence, needs:true, group:"you", and ZERO Leader turns.
  const cWait = await c.waitFor(qC.id, x => x.state === "planning" && !!x.behindStopped?.includes(qB.n))
  need(!cWait.leader && !cLeaderStarted, "C must have no Leader while B is stopped.")
  const st = statusMod.say(cWait, [], { title: n => c.store.all("quest").find(o => o.project === p.id && o.n === n)?.title })
  need(st.now === `Comes after quest ${qB.n}, which was stopped.`, `Unexpected stopped now: ${st.now}`)
  need(st.you === `Start quest ${qB.n} again, or press Start anyway.`, `Unexpected stopped you: ${st.you}`)
  need(st.needs === true && st.group === "you" && st.act?.what === "anyway" && statusMod.needsYou(cWait) === true,
    `Unexpected stopped status flags: ${JSON.stringify(st)}`)

  // Start B again -> B delivers -> C automatically runs and delivers, clearing behindStopped.
  c.act(c.store.get("quest", qB.id)!, "again")
  await c.waitFor(qB.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
  const cDone = await c.waitFor(qC.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
  need(cLeaderStarted && !cDone.behind?.length && !cDone.behindStopped?.length, "C must deliver and clear behindStopped after B delivers.")

  // Start anyway frees C2 while B2 stays stopped.
  const camp2 = c.store.newId()
  const qB2 = c.post(p, { title: "Part B2", goal: "Part B2 writes b2.txt", campaign: { id: camp2, name: "Alt", order: 1 } })
  c.act(qB2, "stop")
  const qC2 = c.post(p, { title: "Part C2", goal: "Part C2 writes c2.txt", campaign: { id: camp2, name: "Alt", order: 2 }, after: [qB2.n] })
  const c2Wait = await c.waitFor(qC2.id, x => x.state === "planning" && !!x.behindStopped?.includes(qB2.n))
  need(!c2LeaderStarted, "C2 must wait while B2 is stopped.")
  c.act(c2Wait, "anyway")
  const c2Done = await c.waitFor(qC2.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
  need(c2LeaderStarted && c2Done.state === "delivered" && c.store.get("quest", qB2.id)?.state === "stopped",
    "Start anyway must free C2 while B2 remains stopped.")

  // A stopped quest whose work is already pushed to main holds nobody.
  const qPushedStop = c.store.save("quest", {
    id: c.store.newId(), n: 1 + Math.max(0, ...c.store.all("quest").map(q => q.n)), project: p.id,
    title: "Already pushed stopped", goal: "Already on main", state: "stopped", pushed: Date.now(), round: 1, at: Date.now(),
  })
  const qP3 = c.post(p, { title: "Part P3", goal: "Part P3 writes p3.txt", after: [qPushedStop.n] })
  const p3Done = await c.waitFor(qP3.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
  need(p3Done.state === "delivered" && !p3Done.behindStopped?.length, "Stopped quest with pushed set must hold nobody.")
})
