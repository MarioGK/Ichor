/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { quests, leaders, assertPartsAddUp, scenario, passCheck } from "../trial-kit.ts"

await scenario("quests on the same files respect Pause and Resume and the clash is solved once", async c => {
  // Check overlap threshold rules directly: folder coverage and 1-of-12 non-overlap.
  need(!leaders.sharedFiles(["src/a.ts"], Array.from({ length: 12 }, (_, i) => i === 0 ? "src/a.ts" : `src/f${i}.ts`)).much, "One file shared with a plan of 12 must hold up nobody.")
  const folderOverlap = leaders.sharedFiles(["./src/web/"], ["src/web/a.tsx", "src/web/b.tsx", "src/web/c.tsx"])
  need(folderOverlap.much && folderOverlap.files.length === 3, `Folder must cover files inside it, got ${JSON.stringify(folderOverlap)}.`)

  const shared = ["src/quests.ts", "src/god.ts", "src/prompts.ts", "src/leaders.ts"]
  const p = c.project({ push: "alone" }, { "src/quests.ts": "v0\n", "src/god.ts": "v0\n", "src/prompts.ts": "v0\n", "src/leaders.ts": "v0\n" })
  let releaseQ1!: () => void
  const q1Gate = new Promise<void>(r => { releaseQ1 = r })
  let releaseQ2!: () => void
  const q2Gate = new Promise<void>(r => { releaseQ2 = r })
  let q1BuilderStarted = false, q2BuilderStarted = false, repairs = 0

  c.agent(byRole({
    leader: t => {
      const first = t.title.includes("First quest")
      return json({
        summary: first ? "First quest touches shared files." : "Second quest touches the same files.",
        hard: 2,
        tasks: [{ n: 1, title: first ? "First edit" : "Second edit", brief: first ? "Update src/quests.ts for Q1" : "Update src/quests.ts for Q2", role: "builder", done_means: "src/quests.ts updated", files: shared, after: [] }],
        tests: ["src/quests.ts updated"],
        ask: false,
      })
    },
    builder: async t => {
      if (t.title.includes("First edit")) {
        q1BuilderStarted = true
        await q1Gate
        t.write("src/quests.ts", "from-q1\n")
        t.ship("Q1 change")
        return json({ done: true, summary: "Q1 updated src/quests.ts", checks: [{ what: "cat src/quests.ts", passed: true, saw: "from-q1" }] })
      }
      q2BuilderStarted = true
      await q2Gate
      t.write("src/quests.ts", "from-q2\n")
      t.ship("Q2 change")
      return json({ done: true, summary: "Q2 updated src/quests.ts", checks: [{ what: "cat src/quests.ts", passed: true, saw: "from-q2" }] })
    },
    check: passCheck,
    repair: t => {
      repairs++
      t.git("fetch", "-q", "origin")
      try { t.git("merge", "-q", "--no-edit", "origin/main") } catch {}
      t.write("src/quests.ts", "from-q1\nfrom-q2\n")
      t.ship("Both sides")
      return json({ done: true, summary: "Joined", checks: [{ what: "cat src/quests.ts", passed: true, saw: "from-q1 from-q2" }] })
    },
    judge: json({ passed: true, evidence: ["src/quests.ts looks right"], problems: [] }),
  }))

  const q1 = c.post(p, { title: "First quest", goal: "First quest writes from-q1 to src/quests.ts" })
  await c.waitUntil("Q1 builder starts", () => q1BuilderStarted && c.store.get("quest", q1.id)?.ready !== undefined)

  const q2 = c.post(p, { title: "Second quest", goal: "Second quest writes from-q2 to src/quests.ts" })
  const held = await c.waitFor(q2.id, x => !!x.behind?.includes(q1.n))
  need(c.store.all("tavern").some(m => m.project === p.id && m.kind === "ichor" && m.text.includes(`Quest ${q1.n} and quest ${q2.n}`)), "Tavern overlap note must stay.")
  c.act(held, "first")
  c.act(q1, "pause")
  quests.tick()
  // Fake T3 returns the thread ID only after q1Gate opens, so the task is not yet recorded as running.
  need(c.store.get("quest", q1.id)?.state === "paused", "Q1 must pause while its builder is still writing.")
  const blocked = c.store.get("quest", q2.id)
  need(blocked?.first && blocked.behind?.includes(q1.n) && !q2BuilderStarted, "Pause must keep the running writer's reservation.")
  releaseQ1()
  await c.waitUntil("Q2 starts after the paused writer finishes", () => q2BuilderStarted)
  need(c.tasks(q1.id)[0]?.state === "done", "Q2 started before the paused writer finished.")
  c.act(q1, "resume")
  quests.tick()
  need(c.store.get("quest", q1.id)?.behind?.includes(q2.n), "Resume must wait for the current writer.")
  releaseQ2()
  const done2 = await c.waitFor(q2.id, x => x.state === "delivered" && !!x.cleaned)
  await c.waitFor(q1.id, x => x.state === "delivered" && !!x.cleaned)
  need(repairs === 1, `The clash must be solved exactly once, saw ${repairs}.`)
  need(!done2.behind?.length, "behind must be cleared once running/delivered.")
  need(c.mainFile(p, "src/quests.ts") === "from-q1\nfrom-q2\n", `Expected combined changes on main, got: ${c.mainFile(p, "src/quests.ts")}`)
  assertPartsAddUp(done2, c.tasks(q2.id))
})
