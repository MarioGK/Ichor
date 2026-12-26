/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { quests, statusMod, scenario, passCheck } from "../trial-kit.ts"

await scenario("a stuck quest holds overlapping quests until Start anyway or Try again", async c => {
  const shared = [
    "src/main.ts", "src/prompts.ts", "src/quests.ts", "src/types.ts", "src/web/questpage.tsx",
    "deploy/trial.ts", "deploy/smoke.ts",
  ]
  const plan1Files = [...shared, ...Array.from({ length: 29 }, (_, i) => `src/q11-only-${i}.ts`)]
  const plan2Files = [...shared, "src/q12-only-1.ts", "src/q12-only-2.ts"]
  need(plan1Files.length === 36 && plan2Files.length === 9, "Expected 36 and 9 files.")

  const runStuckCase = async (mode: "anyway" | "retry") => {
    const p = c.project({ push: "alone" }, { "src/quests.ts": "v0\n", "src/q12-only-1.ts": "v0\n" })
    let failQ1Judge = true
    let q1StuckYet = false
    let q2BuilderStarted = false
    let q2SawQ1 = false

    c.agent(byRole({
      leader: t => {
        const isFirst = t.title.includes(`First stuck (${mode})`)
        return json({
          summary: isFirst ? "First quest plan with 36 files." : "Second quest plan with 9 files.",
          hard: 2,
          tasks: [{
            n: 1,
            title: isFirst ? `Q11 build (${mode})` : `Q12 build (${mode})`,
            brief: isFirst ? "Edit src/quests.ts" : "Edit src/q12-only-1.ts",
            role: "builder",
            done_means: "File updated",
            files: isFirst ? plan1Files : plan2Files,
            after: [],
          }],
          tests: ["Files updated"],
          ask: false,
        })
      },
      builder: t => {
        if (t.title.includes(`Q11 build (${mode})`)) {
          t.write("src/quests.ts", `from-q11-${mode}\n`)
          t.ship(`Q11 ${mode}`)
          return json({ done: true, summary: "Q11 updated src/quests.ts", checks: [{ what: "cat src/quests.ts", passed: true, saw: mode }] })
        }
        q2BuilderStarted = true
        q2SawQ1 = readFileSync(join(t.worktree, "src/quests.ts"), "utf8") === `from-q11-${mode}\n`
        t.write("src/q12-only-1.ts", `from-${t.branch}-${mode}\n`)
        t.ship(`Q12 ${mode}`)
        return json({ done: true, summary: "Q12 updated src/q12-only-1.ts", checks: [{ what: "cat src/q12-only-1.ts", passed: true, saw: mode }] })
      },
      check: passCheck,
      judge: t => {
        if (failQ1Judge && t.title.includes(`First stuck (${mode})`) || (failQ1Judge && !q1StuckYet && t.title.includes(`First stuck (${mode})`))) {
          return "unusable judge answer without json"
        }
        return json({ passed: true, evidence: ["checked"], problems: [] })
      },
    }))

    const q1 = c.post(p, { title: `First stuck (${mode})`, goal: `First stuck (${mode}) updates src/quests.ts` })
    const q1Stuck = await c.waitFor(q1.id, x => x.state === "stuck", 45_000)
    q1StuckYet = true
    need(!q1Stuck.pushed, "Stuck Q1 must not have pushed set.")

    // An overlapping quest that does NOT name the stuck quest starts right away (stuck quests hold nobody through files).
    if (mode === "anyway") {
      const qFree = c.post(p, { title: "Unrelated to stuck", goal: "Unrelated to stuck updates src/q12-only-1.ts" })
      const doneFree = await c.waitFor(qFree.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
      need(!doneFree.behind?.length && q2BuilderStarted, "Overlapping quest that does not name stuck Q1 must start without waiting.")
      q2BuilderStarted = false
    }

    // A quest that names the stuck quest waits until Start anyway or Try again.
    const q2 = c.post(p, { title: `Second waiting (${mode})`, goal: `Build on quest ${q1.n}: Second waiting (${mode}) updates src/q12-only-1.ts` })
    const waiting = await c.waitFor(q2.id, x => x.state === "working" && !!x.behind?.includes(q1.n) && !!x.behindStuck?.includes(q1.n))
    need(waiting.why === `Comes after quest ${q1.n}, which it builds on.`, `Unexpected stuck behind why: ${waiting.why}`)
    need(!q2BuilderStarted, `${mode}: Q2 must not start while named Q1 is stuck.`)

    const st = statusMod.say(waiting, c.tasks(q2.id), { title: n => c.store.all("quest").find(o => o.project === p.id && o.n === n)?.title })
    need(st.now === `Comes after quest ${q1.n}, which is stuck.`, `Unexpected stuck status now: ${st.now}`)
    need(st.you.includes(`Help quest ${q1.n}`) && st.you.includes(`First stuck (${mode})`) && st.you.endsWith(" on.") && !st.you.includes("Start anyway"), `Unexpected stuck status you: ${st.you}`)
    need(st.act?.what === "first" && st.act.label === "This one first", `Expected This one first action, got ${JSON.stringify(st.act)}`)

    let extraSaves = 0
    const off = c.store.listen(ch => { if (ch.kind === "quest" && "doc" in ch && ch.doc.id === q2.id) extraSaves++ })
    for (let i = 0; i < 5; i++) { quests.tick(); await Bun.sleep(25) }
    off()
    need(extraSaves === 0, `${mode}: expected 0 saves while waiting behind stuck quest, saw ${extraSaves}.`)
    need(!q2BuilderStarted, `${mode}: Q2 must still not start over several ticks.`)

    if (mode === "anyway") {
      c.act(waiting, "anyway")
      const done2 = await c.waitFor(q2.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
      need(q2BuilderStarted && !done2.behind?.length && !done2.behindStuck?.length, "Start anyway must free Q2 and clear behind/behindStuck.")
      failQ1Judge = false
      c.act(q1Stuck, "again")
      await c.waitFor(q1.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
    } else {
      failQ1Judge = false
      c.act(q1Stuck, "again")
      await c.waitFor(q1.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
      const done2 = await c.waitFor(q2.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
      need(q2SawQ1, "After Q1 is tried again and delivered, Q2 must start from main containing Q1's change.")
      need(!done2.behind?.length && !done2.behindStuck?.length, "Q2 must clear behind and behindStuck after delivery.")
    }
  }

  await runStuckCase("anyway")
  await runStuckCase("retry")

  // Stuck with `pushed` set (live site timed out) holds nobody.
  {
    let liveCommit = "0000000000000000000000000000000000000000"
    c.probe.running = async () => ({ ok: true, commit: liveCommit })
    quests.liveTiming.pollMs = 20
    quests.liveTiming.waitMs = 100
    const p = c.project({ push: "alone", live: "http://trial.invalid/commit" }, { "src/quests.ts": "v0\n", "src/q12-only-1.ts": "v0\n" })
    let q2Started = false
    c.agent(byRole({
      leader: t => {
        const isFirst = t.title.includes("Pushed stuck first")
        return json({
          summary: isFirst ? "Pushed stuck first." : "After pushed stuck.",
          hard: 2,
          tasks: [{ n: 1, title: isFirst ? "Pushed first" : "After pushed", brief: "Edit file", role: "builder", done_means: "ok", files: isFirst ? plan1Files : plan2Files, after: [] }],
          tests: ["ok"],
          ask: false,
        })
      },
      builder: t => {
        if (t.title.includes("Pushed first")) {
          t.write("src/quests.ts", "pushed-v1\n")
          t.ship("pushed v1")
          return json({ done: true, summary: "Wrote pushed-v1", checks: [{ what: "ok", passed: true, saw: "ok" }] })
        }
        q2Started = true
        t.write("src/q12-only-1.ts", "after-pushed\n")
        t.ship("after pushed")
        return json({ done: true, summary: "Wrote after-pushed", checks: [{ what: "ok", passed: true, saw: "ok" }] })
      },
      check: passCheck,
      judge: json({ passed: true, evidence: ["ok"], problems: [] }),
    }))
    const q1 = c.post(p, { title: "Pushed stuck first", goal: "Pushed stuck first edits src/quests.ts" })
    const q1Stuck = await c.waitFor(q1.id, x => x.state === "stuck" && !!x.pushed, 45_000)
    const q2 = c.post(p, { title: "After pushed stuck", goal: `Build on quest ${q1.n}: After pushed stuck edits src/q12-only-1.ts` })
    await c.waitUntil("Q2 starts without waiting behind pushed-stuck Q1", () => q2Started)
    quests.liveTiming.waitMs = 30_000
    c.probe.running = async () => ({ ok: true, commit: c.mainCommit(p) })
    await c.waitFor(q2.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
    c.act(q1Stuck, "again")
    await c.waitFor(q1.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
  }
})
