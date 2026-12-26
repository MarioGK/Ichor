/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { need, root } from "../trial-root.ts"
import { gitCmd, scenario, passCheck } from "../trial-kit.ts"
import { json, byRole } from "../trial-t3.ts"

await scenario("the repair prompt lacks the goal and has problem, files and branch", async c => {
  const GOAL = "SECRET_GOAL_TEXT_MUST_NOT_APPEAR_IN_REPAIR"
  const OLD_WORD = "OLD_USER_WORD_MUST_NOT_APPEAR_IN_REPAIR"
  const T1_SUM = "TASK_ONE_SUMMARY_MUST_NOT_APPEAR_IN_REPAIR"
  const PROBLEM = "UNIQUE_JUDGE_PROBLEM_IN_APP_TS"
  const p = c.project({ push: "alone" }, { "app.txt": "v0\n" })
  let repairPrompt = "", repairBranch = "", repairCheckPrompt = ""

  c.agent(byRole({
    leader: json({
      summary: "Update app.txt.",
      hard: 1,
      tasks: [{ n: 1, title: "Update app", brief: "Write v1 to app.txt", role: "builder", done_means: "app.txt has v1", files: ["app.txt"], after: [] }],
      tests: ["app.txt has v2"],
      ask: false,
    }),
    builder: t => {
      t.write("app.txt", "v1\n")
      t.ship("Write v1")
      return json({ done: true, summary: T1_SUM, checks: [{ what: "cat app.txt", passed: true, saw: "v1" }] })
    },
    check: t => {
      if (t.title.includes("[T2][CHECK]")) repairCheckPrompt = t.message
      return passCheck
    },
    judge: [
      json({ passed: false, evidence: ["app.txt has v1"], problems: [PROBLEM] }),
      json({ passed: true, evidence: ["app.txt has v2"], problems: [] }),
    ],
    repair: t => {
      repairPrompt = t.message
      repairBranch = t.branch
      t.write("app.txt", "v2\n")
      t.ship("Fix app.txt")
      return json({ done: true, summary: "Fixed app.txt", checks: [{ what: "cat app.txt", passed: true, saw: "v2" }] })
    },
  }))

  const q = c.post(p, { title: "Brief repair quest", goal: GOAL, words: [OLD_WORD] })
  await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
  const repairTask = c.tasks(q.id).find(t => t.role === "repair")
  need(repairTask && repairTask.after.length === 0 && repairTask.files?.includes("app.txt"), `Repair task must have after:[] and changed files, got ${JSON.stringify(repairTask)}.`)
  need(!repairPrompt.includes(GOAL), `Repair prompt must lack the goal:\n${repairPrompt}`)
  need(!repairPrompt.includes(OLD_WORD), `Repair prompt must lack old words:\n${repairPrompt}`)
  need(!repairPrompt.includes(T1_SUM), `Repair prompt must lack summaries of earlier tasks:\n${repairPrompt}`)
  need(repairPrompt.includes(`quest ${q.n}`) && repairPrompt.includes("Brief repair quest"), `Repair prompt must hold quest number and title:\n${repairPrompt}`)
  need(repairPrompt.includes(PROBLEM) && repairPrompt.includes("app.txt") && repairPrompt.includes(repairBranch) && repairPrompt.includes(`origin/ichor/q${q.n}`),
    `Repair prompt must hold problem, files, own branch and quest branch:\n${repairPrompt}`)
  need(!repairCheckPrompt, `Repair after Judge must not run a helper check, saw:\n${repairCheckPrompt}`)

  // Also verify a merge repair prompt includes one line each for both quests and lacks the goal.
  const p2 = c.project({ push: "alone" }, { "m.txt": "base\n" })
  const GOAL2 = "MERGE_GOAL_SECRET_TEXT"
  let mergePrompt = "", pushedOther = false
  c.agent(byRole({
    leader: json({
      summary: "Write our change to m.txt.",
      hard: 1,
      tasks: [{ n: 1, title: "Write m", brief: "Write ours to m.txt", role: "builder", done_means: "m.txt has ours", files: ["m.txt"], after: [] }],
      tests: ["m.txt has both sides"],
      ask: false,
    }),
    builder: t => {
      t.write("m.txt", "ours\n")
      t.ship("Write ours")
      if (!pushedOther) {
        pushedOther = true
        const dir = `${root}/repos/merge-prompt-${Date.now()}`
        gitCmd(["clone", "-q", p2.url, dir])
        writeFileSync(join(dir, "m.txt"), "theirs\n")
        gitCmd(["commit", "-qam", "Other feature edits m.txt"], dir)
        gitCmd(["push", "-q", "origin", "main"], dir)
        rmSync(dir, { recursive: true, force: true })
      }
      return json({ done: true, summary: "Wrote ours", checks: [{ what: "cat m.txt", passed: true, saw: "ours" }] })
    },
    check: passCheck,
    repair: t => {
      mergePrompt = t.message
      t.git("fetch", "-q", "origin")
      try { t.git("merge", "-q", "--no-edit", "origin/main") } catch {}
      t.write("m.txt", "theirs\nours\n")
      t.ship("Merge m.txt keeping both")
      return json({ done: true, summary: "Merged m.txt", checks: [{ what: "cat m.txt", passed: true, saw: "theirs ours" }] })
    },
    judge: json({ passed: true, evidence: ["m.txt has both sides"], problems: [] }),
  }))
  const q2 = c.post(p2, { title: "Merge brief quest", goal: GOAL2 })
  await c.waitFor(q2.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
  need(!mergePrompt.includes(GOAL2), `Merge repair prompt must lack the goal:\n${mergePrompt}`)
  need(mergePrompt.includes("m.txt") && mergePrompt.includes("Other feature edits m.txt") && mergePrompt.includes("Merge brief quest"),
    `Merge repair prompt must include conflicting file and one line each about both sides:\n${mergePrompt}`)
})
