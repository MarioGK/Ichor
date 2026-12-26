/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { Kept, KeptTask } from "../../src/quests.ts"
import { need, root } from "../trial-root.ts"
import { defaultModels, gitCmd, scenario, seedThread } from "../trial-kit.ts"
import { byRole, json } from "../trial-t3.ts"

await scenario("quest branch moved before join", async c => {
  // Part 1: Resumable task carries legacy single-commit mergeOk from a clean merge against the original quest tip,
  // then the quest branch moves to a conflicting commit on the same line before join resumes.
  const p1 = c.project({ push: "alone" }, { "shared.txt": "base\n" })
  const seed1 = `${root}/repos/q1-moved-seed`
  const builderWt1 = `${root}/repos/q1-moved-builder`
  const taskBranch1 = "ichor/q1-1-abcde"
  const builderThread1 = "thr-q1-moved-builder"
  let retryReached = false
  let retryThread = ""
  let retryPrompt = ""
  let judgeCalls1 = 0
  let releaseRetry!: () => void
  const allowRetryFinish = new Promise<void>(r => { releaseRetry = r })

  try {
    gitCmd(["clone", "-q", p1.url, seed1])
    const base1 = gitCmd(["rev-parse", "HEAD"], seed1).trim()

    // Original quest tip advances cleanly on an unrelated file.
    gitCmd(["checkout", "-q", "-b", "ichor/q1", base1], seed1)
    writeFileSync(join(seed1, "unrelated.txt"), "from-quest-base\n")
    gitCmd(["add", "unrelated.txt"], seed1)
    gitCmd(["commit", "-q", "-m", "Quest base work on unrelated file"], seed1)
    const origQuestTip1 = gitCmd(["rev-parse", "HEAD"], seed1).trim()
    gitCmd(["push", "-q", "origin", "HEAD:refs/heads/ichor/q1"], seed1)

    // Unchanged task branch edits shared.txt from base1.
    gitCmd(["checkout", "-q", "-b", taskBranch1, base1], seed1)
    writeFileSync(join(seed1, "shared.txt"), "task-side\n")
    gitCmd(["add", "shared.txt"], seed1)
    gitCmd(["commit", "-q", "-m", "Task edit on shared.txt"], seed1)
    const taskCommit1 = gitCmd(["rev-parse", "HEAD"], seed1).trim()
    gitCmd(["push", "-q", "origin", `HEAD:refs/heads/${taskBranch1}`], seed1)

    // Establish that taskCommit1 merges cleanly against origQuestTip1 before the quest branch moves.
    const cleanTree1 = gitCmd(["--git-dir", p1.url, "merge-tree", "--write-tree", "--no-messages", origQuestTip1, taskCommit1]).trim()
    need(/^[0-9a-f]{40,64}$/.test(cleanTree1), `Expected clean merge-tree OID, got ${cleanTree1}`)
    need(gitCmd(["--git-dir", p1.url, "show", `${cleanTree1}:shared.txt`]) === "task-side\n",
      "Clean merge against original quest tip must keep the task edit.")
    need(gitCmd(["--git-dir", p1.url, "show", `${cleanTree1}:unrelated.txt`]) === "from-quest-base\n",
      "Clean merge against original quest tip must keep original quest work.")

    // Give the seeded builder thread a real checkout at taskCommit1 on taskBranch1 for the same-thread conflict retry.
    gitCmd(["clone", "-q", "-b", taskBranch1, p1.url, builderWt1])
    seedThread({
      threadId: builderThread1,
      title: "[Q1][T1][BUILDER] Edit shared",
      status: "completed",
      branch: taskBranch1,
      worktree: builderWt1,
      provider: "claudeAgent",
      model: "claude-opus-5-6",
      effort: "medium",
      runCount: 1,
      messages: [
        { role: "user", text: "Edit shared.txt" },
        { role: "assistant", text: json({ done: true, summary: "Wrote task-side." }) },
      ],
    })

    const now1 = Date.now()
    const q1 = c.store.save("quest", {
      id: c.store.newId(), n: 1, project: p1.id, title: "Quest branch moved before join",
      goal: "shared.txt keeps both sides and unrelated.txt stays intact",
      state: "working", round: 1, at: now1 - 10_000, ready: now1 - 8_000, began: now1 - 8_000,
      plan: { summary: "Edit shared.txt.", tests: ["shared.txt has both sides"], risks: [], assumed: [], hard: 1 },
      events: [
        { at: now1 - 10_000, what: "posted" },
        { at: now1 - 5_000, what: "begun", n: 1, server: "alpha", model: defaultModels.party },
      ],
    } as Kept)

    const task1Id = `${q1.id}-1`
    c.store.save("task", {
      id: task1Id, quest: q1.id, n: 1, title: "Edit shared", brief: "Write task-side to shared.txt",
      role: "builder", done_means: "shared.txt has both sides",
      prove: [{ run: "grep -q '^quest-side$' shared.txt && grep -q '^task-side$' shared.txt && grep -q '^from-quest-base$' unrelated.txt", why: "both sides and earlier quest work kept" }],
      files: ["shared.txt"], after: [], state: "running", tries: 1,
      commit: taskCommit1, base: base1, summary: "Wrote task-side.",
      mergeOk: taskCommit1,
      run: { server: "alpha", thread: builderThread1, link: `t3://trial/${builderThread1}`, model: defaultModels.party, branch: taskBranch1, started: now1 - 5_000, ended: now1 - 2_000 },
    } as KeptTask & { mergeOk?: string })
    need((c.store.get("task", task1Id) as { mergeOk?: string } | undefined)?.mergeOk === taskCommit1,
      "Legacy single-commit mergeOk value must remain loadable without a destructive migration.")

    // Advance only origin/ichor/q1 to a different commit that conflicts on the same line of shared.txt.
    gitCmd(["checkout", "-q", "ichor/q1"], seed1)
    writeFileSync(join(seed1, "shared.txt"), "quest-side\n")
    gitCmd(["add", "shared.txt"], seed1)
    gitCmd(["commit", "-q", "-m", "Conflicting quest change on shared.txt"], seed1)
    const conflictQuestTip1 = gitCmd(["rev-parse", "HEAD"], seed1).trim()
    need(conflictQuestTip1 !== origQuestTip1, "Quest ref must move to a different commit.")
    gitCmd(["push", "-q", "origin", "HEAD:refs/heads/ichor/q1"], seed1)
    rmSync(seed1, { recursive: true, force: true })

    c.agent(byRole({
      builder: async t => {
        retryThread = t.thread
        retryPrompt = t.message
        retryReached = true
        await allowRetryFinish
        t.git("fetch", "-q", "origin")
        try { t.git("merge", "-q", "--no-edit", "origin/ichor/q1") } catch {}
        t.write("shared.txt", "quest-side\ntask-side\n")
        t.ship("Resolve moved quest conflict keeping both sides")
        return json({ done: true, summary: "Merged both sides." })
      },
      check: () => { throw new Error("No helper check may start on a stale single-commit mergeOk.") },
      judge: () => {
        judgeCalls1++
        return json({ passed: true, built: "Kept both sides of shared.txt and unrelated.txt.", evidence: ["shared.txt has both sides"], problems: [] })
      },
    }))

    // Resume join and pause inside the builder retry to assert pre-resolution state deterministically.
    await c.waitUntil("conflict retry reached builder", () => retryReached)
    const midTask1 = c.tasks(q1.id)[0] as KeptTask | undefined
    const midQuest1 = c.store.get("quest", q1.id)!
    need(retryThread === builderThread1, `Expected conflict retry in builder thread ${builderThread1}, got ${retryThread}`)
    need(retryPrompt.includes("origin/ichor/q1") && retryPrompt.includes("shared.txt"),
      `Expected conflict retry prompt to name origin/ichor/q1 and shared.txt, got:\n${retryPrompt}`)
    need(midTask1?.state === "waiting" && midTask1.mergeTries === 1 && midTask1.tries === 1 && !midTask1.commit && !midTask1.tried?.length,
      `Expected conflict retry waiting without done/merit penalty, got ${JSON.stringify({ state: midTask1?.state, tries: midTask1?.tries, mergeTries: midTask1?.mergeTries, commit: midTask1?.commit, tried: midTask1?.tried })}`)
    need(midTask1.retryMerge?.questBranch === "ichor/q1" && midTask1.retryMerge.files.includes("shared.txt"),
      `Expected retryMerge metadata for shared.txt, got ${JSON.stringify(midTask1.retryMerge)}`)
    need(midQuest1.state === "working", `Expected quest still working during conflict retry, got ${midQuest1.state}`)
    need((midQuest1.events ?? []).some(e => e.what === "again" && e.n === 1 && e.cause === "merge"),
      "Quest events must record a merge retry for task 1.")
    need(!(midQuest1.events ?? []).some(e => e.what === "done" && e.n === 1),
      "Stale mergeOk must not mark task 1 done.")
    need(!(midQuest1.events ?? []).some(e => e.what === "check"),
      "Stale mergeOk must not start a helper check.")
    need(!(midQuest1.events ?? []).some(e => e.what === "step" && e.step === "test"),
      "Combined proof must not run on unresolved work.")
    need(!(midQuest1.proofs ?? []).some(pr => pr.state === "ok"),
      "No combined proof may pass before the conflict is resolved.")
    need(gitCmd(["--git-dir", p1.url, "rev-parse", "ichor/q1"]).trim() === conflictQuestTip1,
      "Conflicting quest tip must be preserved when task join conflicts.")
    need(c.turns.filter(t => t.title.includes("[CHECK]") || t.title.includes("[HELPER]")).length === 0,
      "No helper check turn may be dispatched.")
    need(judgeCalls1 === 0 && c.turns.filter(t => t.title.includes("[ANGEL") || t.title.includes("[JUDGE")).length === 0,
      "No Angel turn may accept unresolved work.")

    // Release the builder to resolve the conflict cleanly and finish the quest.
    releaseRetry()
    const done1 = await c.waitFor(q1.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
    need(c.mainFile(p1, "shared.txt") === "quest-side\ntask-side\n",
      `Expected both sides of shared.txt on main, got ${JSON.stringify(c.mainFile(p1, "shared.txt"))}`)
    need(c.mainFile(p1, "unrelated.txt") === "from-quest-base\n",
      `Expected unrelated.txt preserved on main, got ${JSON.stringify(c.mainFile(p1, "unrelated.txt"))}`)
    need(done1.proofs?.length === 1 && done1.proofs[0]?.state === "ok",
      `Expected combined proof to pass after conflict resolution, got ${JSON.stringify(done1.proofs)}`)
    need((done1.events ?? []).filter(e => e.what === "step" && e.step === "test").length === 1,
      "Expected one combined proof run after conflict resolution.")
    need(Number(judgeCalls1) === 1, `Expected 1 Angel turn after resolution, saw ${judgeCalls1}`)
    need(c.turns.filter(t => t.title.includes("[CHECK]") || t.title.includes("[HELPER]")).length === 0,
      "No helper check turn may run at any point.")
    need(!(done1.events ?? []).some(e => e.what === "check"), "Quest 1 must record no check event.")
    const [doneTask1] = c.tasks(q1.id) as KeptTask[]
    need(doneTask1?.state === "done" && doneTask1.tries === 1 && doneTask1.mergeTries === 1 && !doneTask1.check,
      `Unexpected final task 1 state: ${JSON.stringify({ state: doneTask1?.state, tries: doneTask1?.tries, mergeTries: doneTask1?.mergeTries, check: doneTask1?.check })}`)
  } finally {
    releaseRetry()
    rmSync(seed1, { recursive: true, force: true })
    rmSync(builderWt1, { recursive: true, force: true })
  }

  // Part 2: When the quest branch moves to a non-conflicting commit before resuming join, a clean join succeeds,
  // preserves both sides, skips retries/helpers, and reaches combined checks and delivery.
  const p2 = c.project({ push: "alone" }, { "shared.txt": "base\n" })
  const seed2 = `${root}/repos/q2-clean-seed`
  const taskBranch2 = "ichor/q2-1-clean"
  const builderThread2 = "thr-q2-clean-builder"
  let judgeCalls2 = 0

  try {
    gitCmd(["clone", "-q", p2.url, seed2])
    const base2 = gitCmd(["rev-parse", "HEAD"], seed2).trim()
    gitCmd(["checkout", "-q", "-b", "ichor/q2", base2], seed2)
    gitCmd(["push", "-q", "origin", "HEAD:refs/heads/ichor/q2"], seed2)

    gitCmd(["checkout", "-q", "-b", taskBranch2, base2], seed2)
    writeFileSync(join(seed2, "task.txt"), "task-only\n")
    gitCmd(["add", "task.txt"], seed2)
    gitCmd(["commit", "-q", "-m", "Add task.txt"], seed2)
    const taskCommit2 = gitCmd(["rev-parse", "HEAD"], seed2).trim()
    gitCmd(["push", "-q", "origin", `HEAD:refs/heads/${taskBranch2}`], seed2)

    // Advance quest branch on a disjoint file before resuming join.
    gitCmd(["checkout", "-q", "ichor/q2"], seed2)
    writeFileSync(join(seed2, "other.txt"), "quest-other\n")
    gitCmd(["add", "other.txt"], seed2)
    gitCmd(["commit", "-q", "-m", "Add other.txt on quest branch"], seed2)
    gitCmd(["push", "-q", "origin", "HEAD:refs/heads/ichor/q2"], seed2)
    rmSync(seed2, { recursive: true, force: true })

    seedThread({
      threadId: builderThread2,
      title: "[Q2][T1][BUILDER] Add task.txt",
      status: "completed",
      branch: taskBranch2,
      provider: "claudeAgent",
      model: "claude-opus-5-6",
      effort: "medium",
      runCount: 1,
      messages: [
        { role: "user", text: "Add task.txt" },
        { role: "assistant", text: json({ done: true, summary: "Added task.txt." }) },
      ],
    })

    const now2 = Date.now()
    const q2 = c.store.save("quest", {
      id: c.store.newId(), n: 2, project: p2.id, title: "Clean moved join succeeds",
      goal: "other.txt and task.txt both exist on main",
      state: "working", round: 1, at: now2 - 10_000, ready: now2 - 8_000, began: now2 - 8_000,
      plan: { summary: "Add task.txt.", tests: ["other.txt and task.txt exist"], risks: [], assumed: [], hard: 1 },
      events: [
        { at: now2 - 10_000, what: "posted" },
        { at: now2 - 5_000, what: "begun", n: 1, server: "alpha", model: defaultModels.party },
      ],
    } as Kept)

    c.store.save("task", {
      id: `${q2.id}-1`, quest: q2.id, n: 1, title: "Add task.txt", brief: "Write task.txt",
      role: "builder", done_means: "task.txt exists",
      prove: [{ run: "grep -q '^quest-other$' other.txt && grep -q '^task-only$' task.txt", why: "both sides preserved after clean join" }],
      files: ["task.txt"], after: [], state: "running", tries: 1,
      commit: taskCommit2, base: base2, summary: "Added task.txt.",
      mergeOk: taskCommit2,
      run: { server: "alpha", thread: builderThread2, link: `t3://trial/${builderThread2}`, model: defaultModels.party, branch: taskBranch2, started: now2 - 5_000, ended: now2 - 2_000 },
    } as KeptTask & { mergeOk?: string })

    c.agent(byRole({
      builder: () => { throw new Error("Clean join must not retry the builder.") },
      check: () => { throw new Error("No helper check may start during clean join.") },
      judge: () => {
        judgeCalls2++
        return json({ passed: true, built: "Cleanly joined task.txt with other.txt.", evidence: ["other.txt and task.txt exist"], problems: [] })
      },
    }))

    const done2 = await c.waitFor(q2.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
    need(c.mainFile(p2, "other.txt") === "quest-other\n",
      `Expected other.txt preserved on main, got ${JSON.stringify(c.mainFile(p2, "other.txt"))}`)
    need(c.mainFile(p2, "task.txt") === "task-only\n",
      `Expected task.txt on main, got ${JSON.stringify(c.mainFile(p2, "task.txt"))}`)
    need(done2.proofs?.length === 1 && done2.proofs[0]?.state === "ok",
      `Expected combined proof to pass on clean join, got ${JSON.stringify(done2.proofs)}`)
    need((done2.events ?? []).filter(e => e.what === "step" && e.step === "test").length === 1,
      "Expected one combined proof run on clean join.")
    need(judgeCalls2 === 1, `Expected 1 Angel turn on clean join, saw ${judgeCalls2}`)
    need(!(done2.events ?? []).some(e => e.what === "again" && e.cause === "merge"),
      "Clean join must not trigger a merge retry.")
    need(!(done2.events ?? []).some(e => e.what === "check"), "Clean join must record no check event.")
    need(c.turns.filter(t => t.title.includes("[CHECK]") || t.title.includes("[HELPER]")).length === 0,
      "No helper check turn may run across the scenario.")
    const [doneTask2] = c.tasks(q2.id) as KeptTask[]
    need(doneTask2?.state === "done" && doneTask2.tries === 1 && !doneTask2.mergeTries && !doneTask2.check,
      `Unexpected final task 2 state: ${JSON.stringify({ state: doneTask2?.state, tries: doneTask2?.tries, mergeTries: doneTask2?.mergeTries, check: doneTask2?.check })}`)
  } finally {
    rmSync(seed2, { recursive: true, force: true })
  }
})
