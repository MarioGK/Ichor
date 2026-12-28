/**
 * Pure tests for quest 23: plan limits without silent truncation, full-length preservation through
 * readTasks and prompt builders (>30,000 chars), and the repair, redoMerge, Judge and Leader prompt rules.
 */
import * as prompts from "../../src/prompts.ts"
import { FINDING_MAX, FINDINGS_MAX, PLAN_TASKS_MAX, PLAN_TOTAL_MAX, planLimits, proofWas, readTasks } from "../../src/quests.ts"
import type { Project, Quest, Task } from "../../src/types.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

function eq<T>(actual: T, expected: T, what: string) {
  if (actual !== expected) throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
}

const project: Project = {
  id: "proj-q23",
  name: "Ichor",
  url: "https://example.invalid/ichor.git",
  branch: "main",
  rule: "any",
  servers: [],
  push: "alone",
  models: { god: "m", leader: "m", party: "m", judge: "m", helper: "m" },
}

const makeStr = (len: number, start = "S_ ", end = " _E") => {
  const fill = len - start.length - end.length
  return `${start}${"a ".repeat(Math.floor(fill / 2))}${fill % 2 ? "a" : ""}${end}`
}

// --- 1. planLimits: exactly at and one over each limit, total, and counts ---

eq(planLimits(undefined).length, 0, "undefined plan has no limit errors")
eq(planLimits({}).length, 0, "empty plan has no limit errors")

// Exactly at each per-field limit (50,000)
eq(planLimits({ tasks: [{ n: 1, title: "T", brief: "a".repeat(FINDING_MAX) }] }).length, 0, "brief at 50,000 passes")
eq(planLimits({ tasks: [{ n: 1, title: "T", brief: "ok", done_means: "a".repeat(FINDING_MAX) }] }).length, 0, "done_means at 50,000 passes")
eq(planLimits({ tasks: [{ n: 1, title: "T", brief: "ok" }], tests: ["a".repeat(FINDING_MAX)] }).length, 0, "test at 50,000 passes")
eq(planLimits({ tasks: [{ n: 1, title: "T", brief: "ok" }], assumed: ["a".repeat(FINDING_MAX)] }).length, 0, "assumed at 50,000 passes")

// Exactly at total limit (80,000) across brief + done_means + tests + assumed
eq(planLimits({
  tasks: [{ n: 1, title: "T", brief: "a".repeat(40_000), done_means: "b".repeat(20_000) }],
  tests: ["c".repeat(10_000)],
  assumed: ["d".repeat(10_000)],
}).length, 0, "plan total at 80,000 passes")

// Exactly at count limits (20 tasks, 100 tests, 100 assumed)
eq(planLimits({
  tasks: Array.from({ length: PLAN_TASKS_MAX }, (_, i) => ({ n: i + 1, title: `T${i + 1}`, brief: "b", done_means: "d" })),
  tests: Array.from({ length: FINDINGS_MAX }, () => "t"),
  assumed: Array.from({ length: FINDINGS_MAX }, () => "a"),
}).length, 0, "counts at 20 tasks, 100 tests, 100 assumed pass")

// One over each per-field limit
{
  const overBrief = planLimits({
    tasks: [
      { n: 1, title: "T1", brief: "ok" },
      { n: 2, title: "T2", brief: "a".repeat(FINDING_MAX + 1) },
    ],
  })
  eq(overBrief.length, 1, "one over brief gives 1 line")
  eq(overBrief[0], "task 2, brief: 50,001 characters, at most 50,000", "brief over-limit message")

  const overDone = planLimits({ tasks: [{ n: 1, title: "T1", brief: "ok", done_means: "a".repeat(FINDING_MAX + 1) }] })
  eq(overDone.length, 1, "one over done_means gives 1 line")
  eq(overDone[0], "task 1, done_means: 50,001 characters, at most 50,000", "done_means over-limit message")

  const overTest = planLimits({ tasks: [{ n: 1, title: "T1", brief: "ok" }], tests: ["ok", "a".repeat(FINDING_MAX + 1)] })
  eq(overTest.length, 1, "one over test gives 1 line")
  eq(overTest[0], "test 2: 50,001 characters, at most 50,000", "test over-limit message")

  const overAssumed = planLimits({ tasks: [{ n: 1, title: "T1", brief: "ok" }], assumed: ["a".repeat(FINDING_MAX + 1)] })
  eq(overAssumed.length, 1, "one over assumed gives 1 line")
  eq(overAssumed[0], "assumed 1: 50,001 characters, at most 50,000", "assumed over-limit message")
}

// One over total (80,001) while each individual entry is under 50,000
{
  const overTotal = planLimits({
    tasks: [
      { n: 1, title: "T1", brief: "a".repeat(40_000) },
      { n: 2, title: "T2", brief: "b".repeat(40_000) },
    ],
    tests: ["c"],
  })
  eq(overTotal.length, 1, "one over total gives 1 line")
  eq(overTotal[0], `plan total: ${(PLAN_TOTAL_MAX + 1).toLocaleString("en-US")} characters, at most ${PLAN_TOTAL_MAX.toLocaleString("en-US")}`, "total over-limit message")
}

// One over each count limit
{
  const overTasks = planLimits({
    tasks: Array.from({ length: PLAN_TASKS_MAX + 1 }, (_, i) => ({ n: i + 1, title: `T${i + 1}`, brief: "b" })),
  })
  eq(overTasks.length, 1, "21 tasks gives 1 line")
  eq(overTasks[0], "tasks: 21 tasks, at most 20", "tasks count over-limit message")

  const overTests = planLimits({
    tasks: [{ n: 1, title: "T1", brief: "b" }],
    tests: Array.from({ length: FINDINGS_MAX + 1 }, () => "t"),
  })
  eq(overTests.length, 1, "101 tests gives 1 line")
  eq(overTests[0], "tests: 101 entries, at most 100", "tests count over-limit message")

  const overAssumed = planLimits({
    tasks: [{ n: 1, title: "T1", brief: "b" }],
    assumed: Array.from({ length: FINDINGS_MAX + 1 }, () => "a"),
  })
  eq(overAssumed.length, 1, "101 assumed gives 1 line")
  eq(overAssumed[0], "assumed: 101 entries, at most 100", "assumed count over-limit message")
}

// prompts.shorter names the lines, says to use fewer words or split the task, and asks for the whole plan in the same JSON block
{
  const lines = ["task 2, brief: 51,200 characters, at most 50,000", "plan total: 82,000 characters, at most 80,000"]
  const msg = prompts.shorter(lines)
  for (const l of lines) need(msg.includes(l), `shorter prompt missing line: ${l}`)
  need(/fewer words/i.test(msg) && /split the task/i.test(msg), `shorter prompt must say fewer words or split the task:\n${msg}`)
  need(/whole plan/i.test(msg) && /same JSON block/i.test(msg), `shorter prompt must ask for whole plan in same JSON block:\n${msg}`)
}

// --- 2. Long plan stays whole through readTasks (no silent cut) ---

{
  const longBrief = makeStr(45_000, "BRIEF_START_", "_BRIEF_END_45000")
  const longDone = makeStr(35_000, "DONE_START_", "_DONE_END_35000")
  const rawPlan = { tasks: [{ n: 1, title: "Big task", brief: longBrief, done_means: longDone, role: "builder", files: ["src/a.ts"], after: [] }] }
  eq(planLimits(rawPlan).length, 0, "45k brief + 35k done_means = 80k must pass planLimits")
  const parsed = readTasks(rawPlan.tasks, project)
  eq(parsed.length, 1, "readTasks kept the long task")
  eq(parsed[0]!.brief, longBrief, "readTasks must keep 45,000-char brief completely intact")
  eq(parsed[0]!.done_means, longDone, "readTasks must keep 35,000-char done_means completely intact")
}

// --- 3. Tests and assumed over 30,000 characters stay whole in Judge and repair prompts ---

{
  const longTest = makeStr(35_000, "TEST_HEAD_35K_", "_TEST_TAIL_35K")
  const longAssumed = makeStr(35_000, "ASSUMED_HEAD_35K_", "_ASSUMED_TAIL_35K")
  const qLong: Quest = {
    id: "q-long",
    n: 23,
    project: project.id,
    title: "Long plan texts",
    goal: "Keep everything whole",
    plan: { summary: "S", tests: [longTest], risks: [], assumed: [longAssumed] },
    state: "judging",
    round: 1,
    at: Date.now(),
  }
  const tRepair: Task = {
    id: "q-long-1",
    quest: qLong.id,
    n: 1,
    title: "Repair bug",
    brief: "- Fix the bug",
    role: "repair",
    done_means: "Fixed and checks pass.",
    after: [],
    state: "waiting",
    tries: 0,
  }
  const judgeOut = prompts.judge(project, qLong, { tasks: [tRepair], files: "" })
  need(judgeOut.includes("TEST_HEAD_35K_") && judgeOut.includes("_TEST_TAIL_35K") && judgeOut.includes(longTest),
    "Judge prompt must keep 35,000-char test whole without 30k bullets cut")
  need(judgeOut.includes("ASSUMED_HEAD_35K_") && judgeOut.includes("_ASSUMED_TAIL_35K") && judgeOut.includes(longAssumed),
    "Judge prompt must keep 35,000-char assumed whole without 30k bullets cut")

  const repairOut = prompts.repair(project, qLong, tRepair, { base: "origin/ichor/q23", branch: "ichor/q23-1", questBranch: "ichor/q23" })
  need(repairOut.includes("TEST_HEAD_35K_") && repairOut.includes("_TEST_TAIL_35K") && repairOut.includes(longTest),
    "Repair prompt must keep 35,000-char test whole without 30k bullets cut")
}

// --- 4. Part B: Repair and redoMerge prompt rules ---

{
  const longEarlierMust = `Earlier must finding with\nnewlines\tand   spaces ${"detail ".repeat(40)}END_OF_LONG_FINDING`
  const shortEarlierMust = "Short earlier must\nwith newline"
  const currentMust = "Current failing bug in brief"
  const laterFinding = "Small later polish nit MUST_NOT_APPEAR"

  const qRep: Quest = {
    id: "q-rep",
    n: 23,
    project: project.id,
    title: "Repair rules",
    goal: "Goal",
    plan: { summary: "Plan", tests: ["bun run check passes", "API returns 200"], risks: [], assumed: [] },
    findings: [
      { n: 1, text: longEarlierMust, weight: "must", rounds: [1], open: false },
      { n: 2, text: shortEarlierMust, weight: "must", rounds: [1], open: false },
      { n: 3, text: currentMust, weight: "must", rounds: [2], open: true },
      { n: 4, text: laterFinding, weight: "later", rounds: [1], open: true },
    ],
    state: "working",
    round: 2,
    at: Date.now(),
  }
  const tRep: Task = {
    id: "q-rep-2",
    quest: qRep.id,
    n: 2,
    title: "Repair what the Angel found",
    brief: `- ${currentMust}`,
    role: "repair",
    done_means: "Each of these is fixed and the checks pass.",
    files: ["src/prompts.ts"],
    after: [],
    state: "waiting",
    tries: 0,
  }

  const normalRepair = prompts.repair(project, qRep, tRep, {
    base: "origin/ichor/q23",
    branch: "ichor/q23-2",
    questBranch: "ichor/q23",
  })

  need(normalRepair.includes("Keep these passing:"), "repair prompt must have Keep these passing section")
  need(normalRepair.includes("- bun run check passes") && normalRepair.includes("- API returns 200"), "repair prompt must list plan tests")

  need(normalRepair.includes("Repaired earlier, must not come back:"), "repair prompt must have Repaired earlier section")
  const earlierSection = normalRepair.split("Repaired earlier, must not come back:\n")[1]?.split("\n\n")[0]?.split("\nFiles:")[0] ?? ""
  const earlierLines = earlierSection.split("\n").filter(l => l.startsWith("- "))
  eq(earlierLines.length, 2, `Expected 2 earlier must lines (excluding currentMust and laterFinding), got: ${JSON.stringify(earlierLines)}`)
  need(earlierLines[0]!.length <= 202 && earlierLines[0]!.endsWith("…") && !earlierLines[0]!.includes("\n") && earlierLines[0]!.includes("Earlier must finding with newlines and spaces"),
    `Long earlier must must be whitespace-joined, <=200 chars + ellipsis: ${earlierLines[0]}`)
  eq(earlierLines[1], "- Short earlier must with newline", "Short earlier must must be whitespace-joined without ellipsis")
  need(!earlierSection.includes(currentMust), "Current task brief finding must not repeat in Repaired earlier")
  need(!normalRepair.includes(laterFinding), "Later findings must NEVER appear in repair prompt")

  need(/smallest change/i.test(normalRepair), "repair prompt must require smallest change")
  need(/change a rule or a prompt/i.test(normalRepair) && /measure again/i.test(normalRepair), "repair prompt must say to re-measure changed rules or prompts")
  need(!normalRepair.includes("Fix only what is listed above"), "Old 'Fix only what is listed above' wording must be gone")
  need(!normalRepair.includes("git diff origin/main...HEAD") && !normalRepair.includes("nothing of this quest may be gone"),
    "Non-merge repair prompt must NOT include the merge diff sentence")

  const mergeRepair = prompts.repair(project, qRep, tRep, {
    base: "origin/ichor/q23",
    branch: "ichor/q23-3",
    questBranch: "ichor/q23",
    merge: { other: "Quest 22", ours: "Quest 23" },
  })
  need(mergeRepair.includes("git diff origin/main...HEAD")
    && mergeRepair.includes("git diff origin/main...origin/ichor/q23")
    && /nothing of this quest may be gone/i.test(mergeRepair),
    `Merge repair prompt must include quest diff check:\n${mergeRepair}`)

  const redoMergeOut = prompts.redoMerge("ichor/q23", ["src/prompts.ts"], "ichor/q23-1")
  need(redoMergeOut.includes("keep both sides"), "redoMerge must keep 'keep both sides'")
  need(redoMergeOut.includes("git diff origin/ichor/q23...HEAD") && /nothing of this task's own work may be gone/i.test(redoMergeOut),
    `redoMerge must check that nothing of the task's own work is gone:\n${redoMergeOut}`)

  // Merge task running before a waiting repair task must omit findings whose repair task is not done yet,
  // while still keeping findings whose repair task is done (even when Finding.open is still true before the next Judge).
  const qMergeWait: Quest = {
    id: "q-merge-wait",
    n: 23,
    project: project.id,
    title: "Merge before waiting repair",
    goal: "Goal",
    findings: [
      { n: 1, text: "b.txt must say v2", weight: "must", rounds: [1], open: true },
    ],
    state: "working",
    round: 2,
    at: Date.now(),
  }
  const waitingRepair: Task = {
    id: "q-merge-wait-2",
    quest: qMergeWait.id,
    n: 2,
    title: "Repair what the Angel found",
    brief: "- b.txt must say v2",
    role: "repair",
    done_means: "Each of these is fixed and the checks pass.",
    after: [3],
    state: "waiting",
    tries: 0,
  }
  const mergeFirst: Task = {
    id: "q-merge-wait-3",
    quest: qMergeWait.id,
    n: 3,
    title: "Bring it together with what others changed",
    brief: "- The branch origin/ichor/q23 no longer merges with origin/main. Merge origin/main into your branch and solve the conflicts without losing either side.",
    role: "repair",
    done_means: "Each of these is fixed and the checks pass.",
    after: [],
    state: "waiting",
    tries: 0,
  }
  const mergeBeforeWait = prompts.repair(project, qMergeWait, mergeFirst, {
    base: "origin/ichor/q23",
    branch: "ichor/q23-3",
    questBranch: "ichor/q23",
    merge: { other: "Quest 22", ours: "Quest 23" },
    tasks: [waitingRepair, mergeFirst],
  })
  need(!mergeBeforeWait.includes("Repaired earlier, must not come back:"),
    `Merge task before waiting repair must omit 'Repaired earlier' when nothing is repaired yet:\n${mergeBeforeWait}`)
  need(!mergeBeforeWait.includes("b.txt must say v2"),
    `Merge task before waiting repair must not claim waiting finding was repaired earlier:\n${mergeBeforeWait}`)

  const qMergeMix: Quest = {
    id: "q-merge-mix",
    n: 23,
    project: project.id,
    title: "Merge with mixed findings",
    goal: "Goal",
    findings: [
      { n: 1, text: "round 1 issue", weight: "must", rounds: [1], open: false },
      { n: 2, text: "repaired before next judge", weight: "must", rounds: [2], open: true },
      { n: 3, text: "round 3 waiting issue", weight: "must", rounds: [3], open: true },
      { n: 4, text: "still running repair issue", weight: "must", rounds: [3], open: true },
      { n: 5, text: "stuck repair issue", weight: "must", rounds: [3], open: true },
      { n: 6, text: "unassigned left issue", weight: "must", rounds: [3], open: true },
    ],
    left: { findings: [6] },
    state: "working",
    round: 3,
    at: Date.now(),
  }
  const mixTasks: Task[] = [
    { id: "m-2", quest: qMergeMix.id, n: 2, title: "Repair", brief: "- round 1 issue", role: "repair", after: [], state: "done", tries: 1 },
    { id: "m-3", quest: qMergeMix.id, n: 3, title: "Repair", brief: "- repaired before next judge", role: "repair", after: [], state: "done", tries: 1 },
    { id: "m-4", quest: qMergeMix.id, n: 4, title: "Repair", brief: "- round 3 waiting issue", role: "repair", after: [7], state: "waiting", tries: 0 },
    { id: "m-5", quest: qMergeMix.id, n: 5, title: "Repair", brief: "- still running repair issue", role: "repair", after: [], state: "running", tries: 1 },
    { id: "m-6", quest: qMergeMix.id, n: 6, title: "Repair", brief: "- stuck repair issue", role: "repair", after: [], state: "stuck", tries: 2 },
    { ...mergeFirst, id: "m-7", quest: qMergeMix.id, n: 7 },
  ]
  const mergeMixOut = prompts.repair(project, qMergeMix, mixTasks[5]!, {
    base: "origin/ichor/q23",
    branch: "ichor/q23-7",
    questBranch: "ichor/q23",
    merge: { other: "Quest 22", ours: "Quest 23" },
    tasks: mixTasks,
  })
  const mixEarlier = mergeMixOut.split("Repaired earlier, must not come back:\n")[1]?.split("\n\n")[0]?.split("\nFiles:")[0]?.split("\nWhat each side wanted:")[0] ?? ""
  const mixLines = mixEarlier.split("\n").filter(l => l.startsWith("- "))
  eq(mixLines.length, 2, `Expected exactly 2 really-repaired findings, got: ${JSON.stringify(mixLines)}`)
  eq(mixLines[0], "- round 1 issue", "Closed earlier finding must be listed")
  eq(mixLines[1], "- repaired before next judge", "Open finding whose repair task is done must still be listed")
  need(!mergeMixOut.includes("round 3 waiting issue"), "Waiting repair finding must be omitted")
  need(!mergeMixOut.includes("still running repair issue"), "Running repair finding must be omitted")
  need(!mergeMixOut.includes("stuck repair issue"), "Stuck repair finding must be omitted")
  need(!mergeMixOut.includes("unassigned left issue"), "Left finding without repair must be omitted")

  // The Leader replaced failed repair 2. Only the new builder and the merge remain.
  const replanned: Quest = {
    ...qMergeWait,
    replanned: "Task 2, Repair what the Angel found: try 1: failed; try 2: failed",
  }
  const builder: Task = {
    id: "q-merge-wait-3", quest: replanned.id, n: 3, role: "builder",
    title: "Update the version", brief: "Write the second version marker to b.txt.",
    after: [4], state: "waiting", tries: 0,
  }
  const conflict: Task = { ...mergeFirst, id: "q-merge-wait-4", n: 4, state: "running", tries: 1 }
  const mergePrompt = (q: Quest, tasks: Task[]) => prompts.repair(project, q, tasks.at(-1)!, {
    base: "origin/ichor/q23", branch: "ichor/q23-4", questBranch: "ichor/q23",
    merge: { ours: "Quest 23" }, tasks,
  })
  const heading = "Repaired earlier, must not come back:\n"
  const history = (prompt: string) => prompt.split(heading)[1]?.split("\n\n")[0]
  need(!mergePrompt(replanned, [builder, conflict]).includes(heading),
    "A merge before the replacement builder must omit the empty repair history")

  const mixed: Quest = {
    ...replanned,
    findings: [
      ...replanned.findings!,
      { n: 2, text: "a.txt must say v2", weight: "must", rounds: [1], open: false },
    ],
  }
  eq(history(mergePrompt(mixed, [builder, conflict])), "- a.txt must say v2",
    "Only the closed finding belongs in repair history during the merge")
  const merged: Task = { ...conflict, state: "done" }
  eq(history(mergePrompt(mixed, [builder, merged])), "- a.txt must say v2",
    "The waiting builder alone keeps the open finding out of repair history")
  eq(history(mergePrompt(mixed, [{ ...builder, state: "done", tries: 1 }, merged])),
    "- b.txt must say v2\n- a.txt must say v2", "Finished replanned work awaits the next Angel assessment")
}

// --- 5. Part C: Judge prompt rules ---

{
  const qJudge: Quest = {
    id: "q-judge",
    n: 23,
    project: project.id,
    title: "Judge rules",
    goal: "Primary goal",
    words: ["Extra person wish"],
    plan: {
      summary: "Plan",
      tests: ["bun run check"],
      risks: [],
      assumed: ["Assume SQLite stays local"],
    },
    state: "judging",
    round: 1,
    at: Date.now(),
  }
  const out = prompts.judge(project, qJudge, { tasks: [], files: "" })
  need(/took this for granted/i.test(out) && /words win/i.test(out) && out.includes("- Assume SQLite stays local"),
    `Judge prompt must include q.plan.assumed with words-win rule:\n${out}`)
  need(/every wish and every test to the end/i.test(out) && /after finding a fault/i.test(out) && /all faults at once/i.test(out),
    `Judge prompt must check every wish and test to the end even after finding a fault:\n${out}`)
  need(/"must": it is broken in normal use, unsafe, untrue, loses data, or a wish is not met/i.test(out) && /only a real fault stops a quest/i.test(out) && /whole check of the repository runs after it is live/i.test(out),
    `Judge prompt must stop only real faults, and say who runs the whole check:\n${out}`)
  need(/Everything else is "later"/i.test(out) && /rare conditions/i.test(out),
    `Judge prompt must put multi-rare-condition faults in later:\n${out}`)
  need(!/when unsure, use/i.test(out), `Judge prompt must NOT contain 'When unsure, use must':\n${out}`)
  need(!/ALWAYS\s+"?must"?/i.test(out), `Judge prompt must NOT contain 'ALWAYS must, however small':\n${out}`)
  need(out.includes('When "there": false, set "was" as in "findings"'), "Judge prompt must keep asked/was sentence")
  need(out.includes('"was" is 0 when new'), "Judge prompt must keep was sentence")
  need(out.includes('"gone": numbers of earlier "later" findings that are no longer there.'), "Judge prompt must keep gone sentence")

  const outNoAssumed = prompts.judge(project, { ...qJudge, plan: { summary: "Plan", tests: [], risks: [], assumed: [] } }, { tasks: [], files: "" })
  need(!/took this for granted/i.test(outNoAssumed), "Judge prompt omits assumed section when empty")
}

// --- 6. Part D: Leader and replan shared prompt rules ---

{
  const qLead: Quest = { id: "q-lead", n: 23, project: project.id, title: "Leader rules", goal: "Goal", state: "planning", round: 1, at: Date.now() }
  const tDone: Task = { id: "q-lead-1", quest: qLead.id, n: 1, title: "Done", brief: "b", role: "builder", done_means: "d", after: [], state: "done", tries: 1 }
  const leaderOut = prompts.leader(project, qLead, { brief: "You are a Leader.", tavern: "", files: "" })
  const replanOut = prompts.replan(project, qLead, { brief: "You are a Leader.", tavern: "", files: "", questBranch: "ichor/q23", done: [tDone], failed: [], left: [], startAt: 2 })

  for (const [label, text] of [["leader", leaderOut], ["replan", replanOut]] as const) {
    need(text.includes("Give each file one writer") && text.includes("Shared files serialize edits."), `${label} must keep shared-file ordering rule`)
    need(/No task that only measures, tests, tries out/i.test(text) && /the Angel tries/i.test(text), `${label} must forbid a final test-only task`)
    need(/never tell a builder to merge the main branch/i.test(text) && /Ichor does it/i.test(text), `${label} must forbid telling builders to merge main`)
    need(/prefer new files where useful/i.test(text), `${label} must tell Leaders to put new code in new files where it fits`)
    need(text.includes("your lasting field of work"), `${label} must keep field rule`)
    need(text.includes('"plain":'), `${label} must keep plain rule`)
    const dmLine = text.split("\n").find(l => l.startsWith('"done_means":'))
    need(dmLine && /repository and commands alone/i.test(dmLine) && /never from a picture/i.test(dmLine), `${label} must keep quest 22 done_means rule`)
  }
}

// A check that fails over something else is new; the same part again is not, whatever its times say.
{
  const text = (part: string, ms: string) => `$ bun run check\nNow: exit 1 in ${ms}s\nWhy: Exited with 1, expected 0.\nWhat failed:\nFAIL ${part} (exit 1, ${ms}s)\nFailed: ${part}\nerror: script "check" exited with code 1`
  const had = [{ n: 1, text: text("deploy/tests/atlas-perf.ts", "8.2"), weight: "must" as const, rounds: [2], open: true }]
  if (proofWas(text("deploy/tests/phone.ts", "34.2"), had) !== 0) throw new Error("Another failing part must count as new")
  if (proofWas(text("deploy/tests/atlas-perf.ts", "4.0"), had) !== undefined) throw new Error("The same failing part must not count as new")
  const bare = [{ ...had[0]!, text: "$ make\nNow: exit 2 in 1.0s\nerror: 44 of 60 fps" }]
  if (proofWas("$ make\nNow: exit 2 in 3.0s\nerror: 51 of 60 fps", bare) !== undefined) throw new Error("Other numbers do not make an error new")
  if (proofWas("$ make\nNow: exit 2 in 3.0s\nerror: no such file", bare) !== 0) throw new Error("Another error must count as new")
}

console.log("All repairs tests passed.")
