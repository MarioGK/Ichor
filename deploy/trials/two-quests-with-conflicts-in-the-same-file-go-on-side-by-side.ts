/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { gitCmd, scenario, passCheck } from "../trial-kit.ts"
import { json, byRole } from "../trial-t3.ts"

await scenario("two quests with conflicts in the same file go on side by side and keep their commits", async c => {
  const p = c.project({ push: "alone" }, { "shared.txt": "base\n", "q1a.txt": "0\n", "q1b.txt": "0\n", "q2a.txt": "0\n", "q2b.txt": "0\n", "q2c.txt": "0\n" })
  let releaseQ1T2!: () => void, releaseQ2T2!: () => void
  const gateQ1T2 = new Promise<void>(r => { releaseQ1T2 = r })
  const gateQ2T2 = new Promise<void>(r => { releaseQ2T2 = r })
  let q1T2Started = false, q2T2Started = false, q2T3Started = false

  c.agent(byRole({
    leader: t => {
      if (t.message.includes("Apart Q1")) {
        return json({
          summary: "Q1 edits q1a, shared, then q1b.",
          hard: 2,
          tasks: [
            { n: 1, title: "Q1 T1", brief: "Write q1a.txt and shared.txt", role: "builder", done_means: "ok", files: ["q1a.txt"], after: [] },
            { n: 2, title: "Q1 T2", brief: "Write q1b.txt", role: "builder", done_means: "ok", files: ["q1b.txt"], after: [1] },
          ],
          tests: ["ok"],
          ask: false,
        })
      }
      if (t.message.includes("Apart Q2")) {
        return json({
          summary: "Q2 edits q2a, shared, then q2b, then q2c.",
          hard: 2,
          tasks: [
            { n: 1, title: "Q2 T1", brief: "Write q2a.txt and shared.txt", role: "builder", done_means: "ok", files: ["q2a.txt"], after: [] },
            { n: 2, title: "Q2 T2", brief: "Write q2b.txt", role: "builder", done_means: "ok", files: ["q2b.txt"], after: [1] },
            { n: 3, title: "Q2 T3", brief: "Write q2c.txt", role: "builder", done_means: "ok", files: ["q2c.txt"], after: [2] },
          ],
          tests: ["ok"],
          ask: false,
        })
      }
      return json({
        summary: "Q3 lands a conflicting change in shared.txt.",
        hard: 1,
        tasks: [{ n: 1, title: "Q3 Main", brief: "Update shared.txt", role: "builder", done_means: "ok", files: ["other.txt"], after: [] }],
        tests: ["ok"],
        ask: false,
      })
    },
    builder: async t => {
      if (t.title.includes("Q1 T1")) {
        t.write("q1a.txt", "from-q1-t1\n")
        t.write("shared.txt", "from-q1\n")
        t.ship("Q1 T1")
        return json({ done: true, summary: "Q1 T1 done", checks: [{ what: "ok", passed: true, saw: "ok" }] })
      }
      if (t.title.includes("Q1 T2")) {
        q1T2Started = true
        await gateQ1T2
        t.write("q1b.txt", "from-q1-t2\n")
        t.ship("Q1 T2")
        return json({ done: true, summary: "Q1 T2 done", checks: [{ what: "ok", passed: true, saw: "ok" }] })
      }
      if (t.title.includes("Q2 T1")) {
        t.write("q2a.txt", "from-q2-t1\n")
        t.write("shared.txt", "from-q2\n")
        t.ship("Q2 T1")
        return json({ done: true, summary: "Q2 T1 done", checks: [{ what: "ok", passed: true, saw: "ok" }] })
      }
      if (t.title.includes("Q2 T2")) {
        q2T2Started = true
        await gateQ2T2
        t.write("q2b.txt", "from-q2-t2\n")
        t.ship("Q2 T2")
        return json({ done: true, summary: "Q2 T2 done", checks: [{ what: "ok", passed: true, saw: "ok" }] })
      }
      if (t.title.includes("Q2 T3")) {
        q2T3Started = true
        t.write("q2c.txt", "from-q2-t3\n")
        t.ship("Q2 T3")
        return json({ done: true, summary: "Q2 T3 done", checks: [{ what: "ok", passed: true, saw: "ok" }] })
      }
      t.write("shared.txt", "from-q3-main\n")
      t.ship("Q3 main")
      return json({ done: true, summary: "Q3 done", checks: [{ what: "ok", passed: true, saw: "ok" }] })
    },
    check: passCheck,
    repair: t => {
      t.git("fetch", "-q", "origin")
      try { t.git("merge", "-q", "--no-edit", "origin/main") } catch {}
      const mainShared = gitCmd(["show", "origin/main:shared.txt"], t.worktree)
      const tag = t.title.includes(`[Q${q1.n}]`) ? "from-q1\n" : "from-q2\n"
      t.write("shared.txt", mainShared.includes(tag) ? mainShared : `${mainShared}${tag}`)
      t.ship("Solve conflict in shared.txt")
      return json({ done: true, summary: "Resolved shared.txt", checks: [{ what: "ok", passed: true, saw: "ok" }] })
    },
    judge: json({ passed: true, evidence: ["ok"], problems: [] }),
  }))

  const q1 = c.post(p, { title: "Apart Q1", goal: "Apart Q1 writes q1a, q1b and shared.txt" })
  const q2 = c.post(p, { title: "Apart Q2", goal: "Apart Q2 writes q2a, q2b, q2c and shared.txt" })
  await c.waitUntil("Q1 T2 and Q2 T2 both running after T1 committed", () => q1T2Started && q2T2Started, 45_000)

  // Q3 lands a conflicting edit in shared.txt on main -> both Q1 and Q2 hit earlyMerge conflict in shared.txt consecutively!
  const q3 = c.post(p, { title: "Apart Q3", goal: "Apart Q3 updates shared.txt" })
  await c.waitFor(q3.id, x => x.state === "delivered" && !!x.cleaned, 45_000)

  // Q2 goes on to its third part while Q1 still works: a clash holds up nobody.
  releaseQ2T2()
  await c.waitUntil("Q2 starts T3 while Q1 still works", () => q2T3Started, 45_000)
  need(c.store.get("quest", q1.id)?.state === "working", "Q1 must still be working when Q2 goes on.")

  // Release Q1 -> Q1 finishes and delivers; then Q2 resumes WITHOUT losing its earlier commits (q2a.txt and q2b.txt)!
  releaseQ1T2()
  await c.waitFor(q1.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
  const done2 = await c.waitFor(q2.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
  need(!done2.behind?.length, "Q2 must never be held behind Q1.")
  for (const q of [q1, q2]) {
    const joins = c.tasks(q.id).filter(t => t.role === "repair").length
    need(joins <= 2, `Quest ${q.n} joined ${joins} times; once, or twice when the other landed in between.`)
  }
  need(c.mainFile(p, "q1a.txt") === "from-q1-t1\n" && c.mainFile(p, "q1b.txt") === "from-q1-t2\n", "Q1 commits must be on main.")
  need(c.mainFile(p, "q2a.txt") === "from-q2-t1\n" && c.mainFile(p, "q2b.txt") === "from-q2-t2\n" && c.mainFile(p, "q2c.txt") === "from-q2-t3\n",
    "Q2's commits from before being held must survive (main must NEVER be force-pushed onto a begun quest branch).")
  const finalShared = c.mainFile(p, "shared.txt")
  need(finalShared.includes("from-q3-main") && finalShared.includes("from-q1") && finalShared.includes("from-q2"),
    `All sides must survive in shared.txt, got:\n${finalShared}`)
})
