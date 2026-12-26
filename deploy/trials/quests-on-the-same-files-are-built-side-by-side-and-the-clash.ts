/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { leaders, assertPartsAddUp, scenario, passCheck } from "../trial-kit.ts"

await scenario("quests on the same files are built side by side and the clash is solved once", async c => {
  // Check overlap threshold rules directly: folder coverage and 1-of-12 non-overlap.
  need(!leaders.sharedFiles(["src/a.ts"], Array.from({ length: 12 }, (_, i) => i === 0 ? "src/a.ts" : `src/f${i}.ts`)).much, "One file shared with a plan of 12 must hold up nobody.")
  const folderOverlap = leaders.sharedFiles(["./src/web/"], ["src/web/a.tsx", "src/web/b.tsx", "src/web/c.tsx"])
  need(folderOverlap.much && folderOverlap.files.length === 3, `Folder must cover files inside it, got ${JSON.stringify(folderOverlap)}.`)

  const shared = ["src/quests.ts", "src/god.ts", "src/prompts.ts", "src/leaders.ts"]
  const p = c.project({ push: "alone" }, { "src/quests.ts": "v0\n", "src/god.ts": "v0\n", "src/prompts.ts": "v0\n", "src/leaders.ts": "v0\n" })
  let releaseQ1!: () => void
  const q1Gate = new Promise<void>(r => { releaseQ1 = r })
  let q1BuilderStarted = false, q2BuilderStarted = false, repairs = 0

  c.agent(byRole({
    leader: t => {
      const first = t.title.includes("[Q") && t.message.includes("First quest")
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
      t.write("src/quests.ts", `${readFileSync(join(t.worktree, "src/quests.ts"), "utf8")}from-q2\n`)
      t.ship("Q2 change")
      return json({ done: true, summary: "Q2 updated src/quests.ts", checks: [{ what: "cat src/quests.ts", passed: true, saw: "from-q1 from-q2" }] })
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

  const q2 = c.post(p, { title: "Second quest", goal: "Second quest appends from-q2 to src/quests.ts" })
  await c.waitUntil("Q2 is built while Q1 still runs", () => q2BuilderStarted)
  need(c.store.get("quest", q1.id)?.state === "working", "Q1 must still be working when Q2 starts.")
  need(!c.store.get("quest", q2.id)?.behind?.length, "Shared files must hold up nobody.")
  need(c.store.all("tavern").some(m => m.project === p.id && m.kind === "ichor" && m.text.includes(`Quest ${q1.n} and quest ${q2.n}`)), "Tavern overlap note must stay.")

  releaseQ1()
  await c.waitFor(q1.id, x => x.state === "delivered" && !!x.cleaned)
  const done2 = await c.waitFor(q2.id, x => x.state === "delivered" && !!x.cleaned)
  need(repairs === 1, `The clash must be solved exactly once, saw ${repairs}.`)
  need(!done2.behind?.length, "behind must be cleared once running/delivered.")
  need(c.mainFile(p, "src/quests.ts") === "from-q1\nfrom-q2\n", `Expected combined changes on main, got: ${c.mainFile(p, "src/quests.ts")}`)
  need(!(done2.events ?? []).some(e => e.what === "waits" && e.cause === "quest"), "Nobody may wait for a quest because of files.")
  assertPartsAddUp(done2, c.tasks(q2.id))
})
