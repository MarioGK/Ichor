/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { Kept } from "../../src/quests.ts"
import { need, root } from "../trial-root.ts"
import { gitCmd, quests, statusMod, scenario, passCheck } from "../trial-kit.ts"
import { json, byRole } from "../trial-t3.ts"

await scenario("quests stored as the old version left them start at the first tick", async c => {
  const p = c.project({ push: "alone" }, { "src/a.ts": "v0\n", "src/b.ts": "v0\n" })
  const q1 = c.store.save("quest", {
    id: c.store.newId(), n: 1, project: p.id, title: "Old stuck quest", goal: "Old stuck",
    state: "stuck", round: 1, at: Date.now() - 60_000, ready: Date.now() - 50_000,
    files: ["src/a.ts", "src/b.ts", "src/c.ts"],
    plan: { summary: "Old stuck", tests: ["ok"], risks: [], assumed: [], hard: 2 },
    why: "It did not pass in 3 rounds.",
    events: [{ at: Date.now() - 60_000, what: "posted" }, { at: Date.now() - 30_000, what: "stuck", cause: "rounds" }],
  })

  // Seed quest 2's remote branch at old main, then advance main so we also verify resetBranch brings it to newest main.
  const tmpDir = `${root}/repos/legacy-seed-${Date.now()}`
  gitCmd(["clone", "-q", p.url, tmpDir])
  gitCmd(["push", "-q", "origin", "HEAD:refs/heads/ichor/q2"], tmpDir)
  writeFileSync(join(tmpDir, "src/a.ts"), "newer-main\n")
  gitCmd(["commit", "-qam", "Advance main while q2 stood in old line"], tmpDir)
  gitCmd(["push", "-q", "origin", "main"], tmpDir)
  rmSync(tmpDir, { recursive: true, force: true })

  // Store quest 2 exactly as the old version left it: behind set, behindStuck set, no `began`, open quest wait.
  const q2Id = c.store.newId()
  c.store.save("quest", {
    id: q2Id, n: 2, project: p.id, title: "Legacy waiting quest", goal: "Update src/b.ts",
    state: "working", round: 1, at: Date.now() - 40_000, ready: Date.now() - 35_000,
    behind: [1], behindStuck: [1], why: "Comes after quest 1: both change src/a.ts and 2 more.",
    files: ["src/a.ts", "src/b.ts", "src/c.ts"],
    plan: { summary: "Legacy waiting quest.", tests: ["ok"], risks: [], assumed: [], hard: 2 },
    events: [
      { at: Date.now() - 40_000, what: "posted" },
      { at: Date.now() - 35_000, what: "waits", cause: "quest", why: "Comes after quest 1: both change src/a.ts and 2 more." },
    ],
  })
  c.store.save("task", {
    id: `${q2Id}-1`, quest: q2Id, n: 1, title: "Legacy task", brief: "Write src/b.ts",
    role: "builder", done_means: "ok", files: ["src/a.ts", "src/b.ts", "src/c.ts"],
    after: [], state: "waiting", tries: 0,
  })

  let sawNewMain = false
  c.agent(byRole({
    builder: t => {
      sawNewMain = readFileSync(join(t.worktree, "src/a.ts"), "utf8") === "newer-main\n"
      t.write("src/b.ts", "legacy-done\n")
      t.ship("legacy task")
      return json({ done: true, summary: "Done", checks: [{ what: "ok", passed: true, saw: "ok" }] })
    },
    check: passCheck,
    judge: json({ passed: true, evidence: ["ok"], problems: [] }),
  }))

  // First tick alone (nobody presses anything) must admit q2 under the new rule!
  quests.tick()
  const afterFirstTick = c.store.get("quest", q2Id) as Kept | undefined
  need(afterFirstTick?.began !== undefined, "Legacy waiting quest must get `began` at the very first tick.")
  need(!afterFirstTick?.behind?.length && !afterFirstTick?.behindStuck?.length, "Legacy waiting quest must clear behind/behindStuck at the first tick.")
  need(afterFirstTick?.events?.at(-1)?.what === "on" || !statusMod.openWait(afterFirstTick!).open, "Legacy waiting quest must close its open wait at the first tick.")

  const done2 = await c.waitFor(q2Id, x => x.state === "delivered" && !!x.cleaned, 45_000)
  need(sawNewMain, "Legacy waiting quest must start from the newest main branch.")
  need(done2.state === "delivered" && c.mainFile(p, "src/b.ts") === "legacy-done\n", "Legacy waiting quest must deliver.")

  c.act(q1, "stop")
  await c.waitFor(q1.id, x => x.state === "stopped" && !!x.cleaned, 30_000)
})
