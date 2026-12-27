/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { need, root } from "../trial-root.ts"
import { gitCmd, quests, scenario, passCheck, serversMod } from "../trial-kit.ts"
import { json, byRole } from "../trial-t3.ts"

const run = serversMod.byAgent.run
await scenario("going live delivers on matching or later main commit, ignores non-main commits", async c => {
  quests.liveTiming.pollMs = 20
  quests.liveTiming.waitMs = 30_000
  const p = c.project({ push: "alone", live: "https://app.example.com/health" })
  // Match the fake T3 settings without depending on the host's Python/SQLite lookup.
  serversMod.byAgent.run = async (...args) => {
    const [server, , env] = args
    if (server.id === "beta-gods" && env.ID === p.id && env.INSTANCE === "claudeAgent")
      return { ok: true, out: "enabled", err: "" }
    return run?.(...args)
  }
  const initialCommit = c.mainCommit(p)
  let runningCommit = initialCommit
  let probes = 0
  c.probe.running = async () => { probes++; return { commit: runningCommit } }

  c.agent(byRole({
    leader: t => json({
      summary: `Plan for ${t.title}`,
      hard: 1,
      tasks: [{ n: 1, title: "Write live file", brief: "Write live.txt", role: "builder", done_means: "live.txt updated", files: ["live.txt"], after: [] }],
      tests: ["live.txt updated"],
      ask: false,
    }),
    builder: t => {
      t.write("live.txt", `${t.branch}\n`)
      t.ship(`Ship ${t.branch}`)
      return json({ done: true, summary: "Updated live.txt", checks: [{ what: "cat live.txt", passed: true, saw: "ok" }] })
    },
    check: passCheck,
    judge: json({ passed: true, evidence: ["live.txt verified"], problems: [] }),
  }))

  // 1) Exact / shortened commit match; non-main descendant and unknown commits do NOT deliver.
  const q1 = c.post(p, { title: "Live exact commit", goal: "live.txt updated" })
  const g1 = await c.waitFor(q1.id, x => x.state === "going" && !!x.commit && !!x.pushed && !!x.why)
  need(g1.why === `On main; app.example.com still runs ${initialCommit.slice(0, 9)}.`, `Unexpected going why: ${g1.why}`)

  // Repeated polls with same running commit must not save q1 again.
  let saves = 0
  const off = c.store.listen(ch => { if (ch.kind === "quest" && "doc" in ch && ch.doc.id === q1.id) saves++ })
  const beforeProbes = probes
  await c.waitUntil("more probes with same commit", () => probes >= beforeProbes + 3)
  off()
  need(saves === 0, `Expected 0 saves when running commit unchanged, saw ${saves}.`)

  // Create a commit descending from q1.commit on a side branch (NOT on origin/main).
  const tmpSide = `${root}/side-${Date.now()}`
  gitCmd(["clone", "-q", p.url, tmpSide])
  gitCmd(["checkout", "-q", "-b", "side-only", g1.commit!], tmpSide)
  writeFileSync(join(tmpSide, "side.txt"), "not on main\n")
  gitCmd(["add", "side.txt"], tmpSide)
  gitCmd(["commit", "-q", "-m", "Side branch commit"], tmpSide)
  gitCmd(["push", "-q", "origin", "HEAD:refs/heads/side-only"], tmpSide)
  const sideCommit = gitCmd(["rev-parse", "HEAD"], tmpSide).trim()
  rmSync(tmpSide, { recursive: true, force: true })

  runningCommit = sideCommit
  const pSide = probes
  await c.waitUntil("probed side commit", () => probes >= pSide + 3)
  need(c.store.get("quest", q1.id)?.state === "going", "A commit not on origin/main must not mark quest delivered.")
  need(c.store.get("quest", q1.id)?.why?.includes(sideCommit.slice(0, 9)), "q.why should update to the side commit.")

  // Unknown commit must not mark delivered.
  runningCommit = "deadbeef0123456"
  const pUnk = probes
  await c.waitUntil("probed unknown commit", () => probes >= pUnk + 2)
  need(c.store.get("quest", q1.id)?.state === "going", "An unknown commit must not mark quest delivered.")

  // Shortened prefix of q1.commit delivers it.
  runningCommit = g1.commit!.slice(0, 9)
  const done1 = await c.waitFor(q1.id, x => x.state === "delivered" && !!x.cleaned)
  need(done1.state === "delivered", "Quest 1 must deliver on shortened matching commit.")

  // Check the same version again during normal polling and on the final poll.
  for (const phase of ["during polling", "from a side branch", "at timeout"]) {
    runningCommit = initialCommit
    const q2 = c.post(p, { title: `Live later commit on main ${phase}`, goal: `live.txt updated ${phase}` })
    await c.waitFor(q2.id, x => x.state === "going" && !!x.commit)
    const tmpLater = `${root}/later-${Date.now()}`
    gitCmd(["clone", "-q", p.url, tmpLater])
    writeFileSync(join(tmpLater, "later.txt"), `newer on main ${phase}\n`)
    gitCmd(["add", "later.txt"], tmpLater)
    gitCmd(["commit", "-q", "-m", "Later commit on main"], tmpLater)
    if (phase === "from a side branch") gitCmd(["push", "-q", "origin", "HEAD:refs/heads/pending-release"], tmpLater)
    if (phase === "at timeout") gitCmd(["push", "-q", "origin", "HEAD:refs/heads/candidate"], tmpLater)
    const laterCommit = gitCmd(["rev-parse", "HEAD"], tmpLater).trim()
    runningCommit = laterCommit.slice(0, 9)
    if (phase === "at timeout") {
      // Cross the deadline inside the probe. Hold the next poll until main catches up.
      const probe = c.probe.running
      c.probe.running = async url => {
        c.probe.running = probe
        quests.liveTiming.pollMs = 30_000
        quests.liveTiming.waitMs = 0
        return probe(url)
      }
    }
    await c.waitUntil("the live host is ahead of main", () => !!c.store.get("quest", q2.id)?.why?.includes(runningCommit))
    need(c.store.get("quest", q2.id)?.state === "going", "An unpublished descendant must remain pending until a poll starts at or after the deadline.")
    gitCmd(["push", "-q", "origin", "HEAD:refs/heads/main"], tmpLater)
    rmSync(tmpLater, { recursive: true, force: true })
    quests.liveTiming.pollMs = 20
    const published = probes
    await c.waitUntil("rechecked the same live version", () => probes >= published + 5 || c.store.get("quest", q2.id)?.state === "delivered")
    need(c.store.get("quest", q2.id)?.state === "delivered", "The live commit reached main but verification kept the earlier negative result.")
    const done2 = await c.waitFor(q2.id, x => x.state === "delivered" && !!x.cleaned)
    quests.liveTiming.waitMs = 30_000
    need(c.mainCommit(p) === laterCommit, "Verification must not push another release.")
    need(!done2.events?.some(e => e.what === "stuck"), "The final check must refresh ancestry before recording a timeout.")
    need(done2.state === "delivered", "A quest must deliver when a later commit on origin/main runs.")
  }
}).finally(() => { serversMod.byAgent.run = run })
