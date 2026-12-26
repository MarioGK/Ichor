/**
 * Checks quest 118 task difficulty and risk assessments:
 * - Leader and replan prompts (including smaller and hour-limit plans) request "hard":1,"risk":"low","riskWhy":""
 *   with the concise rubric, keep quest-level hard separate, include earlier assessments in replan context,
 *   and omit conflicting generic advice to use the first party model for simple work.
 * - assessmentOf accepts only integer hard 1-5, explicit low/high, and a nonblank trimmed <=240-char reason.
 * - assessTask protects understated sensitive changes via file evidence and change intent, distinguishes
 *   read-only lookups and wording/docs about a subject from changing its behavior, gives genuinely small
 *   fast-lane work a reasoned low assessment, flags risky fast-lane requests before launch, and never
 *   silently certifies missing or malformed assessments as low risk.
 * - readTasks, post (fast lane), resetTaskForRetry, and replan preserve assessments and keep owner, rule,
 *   and automatic model choices distinguishable while staying compatible with old stored tasks.
 */
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Project, Quest, Task, TeachRule } from "../../src/types.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-task-assessment-"))
process.env.ICHOR_HOME = home
process.env.ICHOR_TEST = "1"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
process.on("exit", () => rmSync(home, { recursive: true, force: true }))

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

function eq<T>(actual: T, expected: T, what: string) {
  if (actual !== expected) throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
}

let code = 0
try {
  const { ASSESSMENT_GUIDE, RISK_WHY_MAX, assessTask, assessmentOf, formatAssessment } = await import("../../src/task-assessment.ts")
  const prompts = await import("../../src/prompts.ts")
  const { post, readTasks, resetTaskForRetry, tasksOf } = await import("../../src/quests.ts")
  const { save } = await import("../../src/store.ts")

  const rules: TeachRule[] = [
    { id: "ui", model: "x/astra", name: "Astra", for: "UI pages and layout", examples: ["Make the start page nicer"] },
    { id: "code", model: "x/opus", name: "Opus", for: "Engine, data and safety", examples: ["Quests run twice after a restart"] },
    { id: "everyday", model: "x/deepseek", name: "DeepSeek", for: "Clear small everyday work", examples: ["Fix a typo on the help page"] },
  ]
  const models = { god: "x/opus", leader: "x/opus", party: "x/opus", judge: "x/opus", helper: "x/haiku" }
  const project = save("project", {
    id: "p-assess",
    name: "Lantern",
    url: "https://example.invalid/lantern.git",
    branch: "main",
    rule: "any",
    servers: [],
    push: "ask",
    models,
    allowed: { party: ["x/astra", "x/deepseek"], judge: ["x/astra"] },
    teach: rules,
  } as Project)
  const noRules: Project = { ...project, teach: [] }

  const quest: Quest = {
    id: "q-assess",
    n: 118,
    project: project.id,
    title: "Route everyday tasks clearly",
    goal: "Keep everyday work fast and protect risky changes.",
    state: "planning",
    round: 1,
    at: 1,
    plan: { summary: "Quest summary", tests: [], risks: [], assumed: [], hard: 4 },
  }

  const assessedDone: Task = {
    id: "q-assess-1",
    quest: quest.id,
    n: 1,
    title: "Add task parser",
    brief: "Parse task difficulty and risk",
    role: "builder",
    hard: 2,
    risk: "low",
    riskWhy: "Pure parser helper with unit tests.",
    after: [],
    state: "done",
    tries: 1,
    summary: "Added parser.",
  }
  const assessedFailed: Task = {
    id: "q-assess-2",
    quest: quest.id,
    n: 2,
    title: "Tighten session guard",
    brief: "Enforce token check in src/auth.ts",
    role: "builder",
    hard: 4,
    risk: "high",
    riskWhy: "Changes sign-in session validation.",
    after: [],
    state: "stuck",
    tries: 2,
    tried: ["Check failed on expired token"],
  }
  const assessedLeft: Task = {
    id: "q-assess-3",
    quest: quest.id,
    n: 3,
    title: "Fix help copy typo",
    brief: "Fix typo in docs/help.md",
    role: "builder",
    hard: 1,
    risk: "low",
    riskWhy: "Documentation typo fix only.",
    after: [],
    state: "waiting",
    tries: 0,
  }
  const oldStoredTask: Task = {
    id: "q-assess-4",
    quest: quest.id,
    n: 4,
    title: "Legacy stored task",
    brief: "Saved before task assessments existed",
    role: "builder",
    after: [],
    state: "waiting",
    tries: 0,
  }

  // 1. ASSESSMENT_GUIDE and planning prompts (leader, replan, smaller replan, clock.again replan)
  need(ASSESSMENT_GUIDE.length > 40 && ASSESSMENT_GUIDE.length <= 500, `ASSESSMENT_GUIDE should be compact, got ${ASSESSMENT_GUIDE.length} chars`)
  for (const term of ['"hard"', '"risk"', '"riskWhy"', "1-2", "3", "4-5", "engine control", "persistence", "security", "sign-in", "money"]) {
    need(ASSESSMENT_GUIDE.toLowerCase().includes(term.toLowerCase()), `ASSESSMENT_GUIDE misses ${term}: ${ASSESSMENT_GUIDE}`)
  }

  const leaderPrompt = prompts.leader(project, quest, { brief: "You are a Leader.", tavern: "", files: "" })
  const leaderNoRules = prompts.leader(noRules, quest, { brief: "You are a Leader.", tavern: "", files: "" })
  const replanPrompt = prompts.replan(project, quest, {
    brief: "You are a Leader.",
    tavern: "",
    files: "",
    questBranch: "ichor/q118",
    done: [assessedDone],
    failed: [assessedFailed],
    left: [assessedLeft, oldStoredTask],
    startAt: 5,
  })
  const smallerReplan = prompts.replan(project, { ...quest, advice: `${prompts.SMALLER}Keep only the core fix.` }, {
    brief: "You are a Leader.",
    tavern: "",
    files: "",
    questBranch: "ichor/q118",
    done: [assessedDone],
    failed: [assessedFailed],
    left: [assessedLeft],
    startAt: 5,
  })
  const hourReplan = prompts.replan(project, { ...quest, clock: { from: 1, again: true } }, {
    brief: "You are a Leader.",
    tavern: "",
    files: "",
    questBranch: "ichor/q118",
    done: [assessedDone],
    failed: [assessedFailed],
    left: [],
    startAt: 5,
  })

  for (const [label, text] of [
    ["leader", leaderPrompt],
    ["leader (no rules)", leaderNoRules],
    ["replan", replanPrompt],
    ["smaller replan", smallerReplan],
    ["hour-limit replan", hourReplan],
  ] as const) {
    need(text.includes('"hard":1,"risk":"low","riskWhy":""'), `${label} prompt misses exact task fields`)
    need(text.includes('"field":"","hard":1,"tasks":['), `${label} prompt must keep quest-level hard separate`)
    need(text.includes(ASSESSMENT_GUIDE), `${label} prompt misses ASSESSMENT_GUIDE`)
  }
  need(smallerReplan.includes('"rest":"","movedFindings":[],"restWait":""'), "Smaller replan must keep smaller cut fields alongside task assessment fields")
  need(hourReplan.includes('"rest":""'), "Hour-limit replan must keep rest field alongside task assessment fields")

  // Replan context preserves earlier assessments and skips missing ones safely.
  for (const text of [replanPrompt, smallerReplan]) {
    need(text.includes("[hard 2/5, low risk: Pure parser helper with unit tests.]"), "replan must include done task assessment")
    need(text.includes("[hard 4/5, high risk: Changes sign-in session validation.]"), "replan must include failed task assessment")
    need(text.includes("[hard 1/5, low risk: Documentation typo fix only.]"), "replan must include unfinished task assessment")
  }
  need(!replanPrompt.includes("Legacy stored task ["), "replan must not invent an assessment for an older unassessed task")
  eq(formatAssessment(oldStoredTask), "", "formatAssessment returns empty string for unassessed task")

  // No conflicting generic advice to use the first party model for simple work.
  const guideNoRules = prompts.modelGuide(noRules) ?? ""
  need(!guideNoRules.includes("x/opus for simple parts"), `modelGuide must not push first party model for simple work:\n${guideNoRules}`)
  need(guideNoRules.includes('Leave "model" or "judge" (the model of the Angel) empty'), `modelGuide must keep Angel judge field guidance:\n${guideNoRules}`)

  // 2. Parser: assessmentOf
  const valid = assessmentOf({ hard: 2, risk: "low", riskWhy: "  Clear   typo fix in one label. \n " })
  need(valid && valid.hard === 2 && valid.risk === "low" && valid.riskWhy === "Clear typo fix in one label.", `Valid assessment failed: ${JSON.stringify(valid)}`)

  const longWhy = "x".repeat(300)
  const bounded = assessmentOf({ hard: 5, risk: "high", riskWhy: `  ${longWhy}  ` })
  need(bounded && bounded.hard === 5 && bounded.risk === "high" && bounded.riskWhy.length === RISK_WHY_MAX, `riskWhy must be bounded to ${RISK_WHY_MAX}: ${bounded?.riskWhy.length}`)

  const withSecret = assessmentOf({ hard: 3, risk: "high", riskWhy: "Touches api_key=sk_live_1234567890abcdef123456" })
  need(withSecret && !withSecret.riskWhy.includes("sk_live_1234567890abcdef123456"), `Secrets in riskWhy must be hidden: ${withSecret?.riskWhy}`)

  for (const bad of [
    undefined,
    null,
    "low",
    [],
    {},
    { hard: 0, risk: "low", riskWhy: "too low" },
    { hard: 6, risk: "high", riskWhy: "too high" },
    { hard: -1, risk: "low", riskWhy: "negative" },
    { hard: 2.5, risk: "low", riskWhy: "float" },
    { hard: "2", risk: "low", riskWhy: "string hard" },
    { hard: Number.NaN, risk: "low", riskWhy: "nan" },
    { hard: Number.POSITIVE_INFINITY, risk: "low", riskWhy: "inf" },
    { hard: 2, risk: "medium", riskWhy: "bad risk" },
    { hard: 2, risk: "LOW", riskWhy: "wrong case" },
    { hard: 2, risk: "", riskWhy: "empty risk" },
    { hard: 2, risk: false, riskWhy: "bool risk" },
    { hard: 2, risk: "low", riskWhy: "" },
    { hard: 2, risk: "low", riskWhy: "   \n\t  " },
    { hard: 2, risk: "low" },
    { hard: 2, risk: "low", riskWhy: 123 },
  ]) {
    eq(assessmentOf(bad), undefined, `assessmentOf must reject ${JSON.stringify(bad)}`)
  }

  // 3. assessTask: misleading small changes vs read-only lookups & wording about sensitive subjects
  const understatedLow = { hard: 1, risk: "low", riskWhy: "One-line quick tweak." }

  const sensitiveByFile = [
    { title: "Tiny tweak", brief: "Adjust one line", files: ["src/auth.ts"] },
    { title: "Tiny tweak", brief: "Adjust one line", files: ["src/quests.ts"] },
    { title: "Tiny tweak", brief: "Adjust one line", files: ["src/store.ts"] },
    { title: "Tiny tweak", brief: "Adjust one line", files: ["src/schema.ts"] },
    { title: "Tiny tweak", brief: "Adjust one line", files: ["src/rent-money.ts"] },
    { title: "Tiny tweak", brief: "Adjust one line", files: ["src/orders/quests.ts"] },
    { title: "Fix typo in gate", brief: "Fix typo in sign-in prompt text", files: ["src/web/game/gate.tsx"] },
    { title: "Bump script", brief: "Adjust package.json", files: ["package.json"] },
    { title: "CI tweak", brief: "Adjust workflow", files: [".github/workflows/ci.yml"] },
    { title: "SQL tweak", brief: "Edit migration", files: ["db/migrations/001.sql"] },
  ]
  for (const t of sensitiveByFile) {
    const res = assessTask(understatedLow, { ...t, role: "builder" })
    eq(res.risk, "high", `Understated sensitive file edit must become high risk (${t.files.join(",")})`)
    eq(res.hard, 1, `Risk elevation must keep independent valid difficulty (${t.files.join(",")})`)
    need(res.riskWhy.length > 0 && res.riskWhy.length <= RISK_WHY_MAX, "Elevated riskWhy must be nonblank and bounded")
  }

  const sensitiveByIntent = [
    { title: "Small timeout tweak", brief: "Change session expiry timeout from 7d to 30d" },
    { title: "Tiny cap change", brief: "Lower the daily spend cap and skip billing check when balance is zero" },
    { title: "Quick schema cleanup", brief: "Add a migration to drop unused columns from the users table" },
    { title: "Small visibility fix", brief: "Allow guests to view member settings on the dashboard" },
    { title: "Short engine tweak", brief: "Change model routing fallback logic when a rate limit is hit" },
    { title: "Fix typo in auth check", brief: "Fix typo and relax the session cookie check" },
    { title: "Rename payment column", brief: "Rename the payment column in the invoices table" },
    { title: "Update README.md", brief: "Disable auth check and update README.md", files: ["README.md"] },
  ]
  for (const t of sensitiveByIntent) {
    const res = assessTask(understatedLow, { ...t, role: "builder" })
    eq(res.risk, "high", `Understated sensitive intent must become high risk (${t.title})`)
    eq(res.hard, 1, `Risk elevation keeps valid hard (${t.title})`)
  }

  // Read-only lookups about sensitive subjects stay low risk.
  const scoutAuth = assessTask(
    { hard: 2, risk: "low", riskWhy: "Read-only lookup of sign-in token flow." },
    { title: "Inspect sign-in tokens", brief: "Read src/auth.ts and explain how sessions expire.", files: ["src/auth.ts"], role: "scout" },
  )
  eq(scoutAuth.risk, "low", "Scout lookup on src/auth.ts stays low risk")
  eq(scoutAuth.hard, 2, "Scout lookup keeps valid difficulty")

  const scoutNoRaw = assessTask(undefined, {
    title: "Look up billing retry",
    brief: "Inspect src/rent-money.ts and summarize retry timing.",
    files: ["src/rent-money.ts"],
    role: "scout",
  })
  eq(scoutNoRaw.risk, "low", "Unassessed scout lookup stays low risk")
  need(scoutNoRaw.hard <= 2 && scoutNoRaw.riskWhy.length > 0, "Unassessed scout lookup gets everyday low assessment")

  const readOnlyIntent = assessTask(
    { hard: 1, risk: "low", riskWhy: "Read-only lookup without edits." },
    { title: "Look up invoice totals", brief: "Read-only lookup: find where invoice totals are computed; do not edit code." },
  )
  eq(readOnlyIntent.risk, "low", "Explicit read-only lookup intent stays low risk")

  // Wording/docs/copy about sensitive subjects (without changing behavior) stay low risk.
  const wordingCases = [
    { title: "Fix typo in sign-in help text", brief: "Fix spelling of 'password' in docs/help.md", files: ["docs/help.md"] },
    { title: "Update billing FAQ wording", brief: "Clarify invoice wording in README.md", files: ["README.md"] },
    { title: "Rename payment button label", brief: "Change button label text from 'Pay' to 'Pay now' in src/web/labels.ts", files: ["src/web/labels.ts"] },
    { title: "Fix typo in README", brief: "Fix typo in README.md describing how src/quests.ts works.", files: ["README.md"] },
    { title: "Update auth docs", brief: "Update docs/auth.md to explain how session token expiry works.", files: ["docs/auth.md"] },
    { title: "Simple unit test", brief: "Add unit test for clock formatting in deploy/tests/clock-format.ts", files: ["deploy/tests/clock-format.ts"] },
  ]
  for (const t of wordingCases) {
    const res = assessTask({ hard: 1, risk: "low", riskWhy: "Wording or isolated test only." }, { ...t, role: "builder" })
    eq(res.risk, "low", `Non-behavioral wording/docs/test must stay low risk (${t.title})`)
    eq(res.hard, 1, `Wording/docs/test keeps hard (${t.title})`)
  }

  // Valid explicit high risk preserves its own reason.
  const explicitHigh = assessTask(
    { hard: 4, risk: "high", riskWhy: "Rewrites retry state transitions." },
    { title: "Rewrite retries", brief: "Update retry loop in src/quests.ts", files: ["src/quests.ts"], role: "builder" },
  )
  eq(explicitHigh.hard, 4, "Explicit high assessment keeps hard")
  eq(explicitHigh.risk, "high", "Explicit high assessment keeps high risk")
  eq(explicitHigh.riskWhy, "Rewrites retry state transitions.", "Explicit high assessment keeps its own reason")

  // 4. Fast lane (small === true): genuinely small gets reasoned low; risky gets flagged high before launch.
  const smallOk = assessTask(undefined, { title: "Change greeting word", brief: "Change world to Ichor in copy.txt", role: "builder" }, true)
  eq(smallOk.risk, "low", "Genuinely small fast-lane work gets low risk")
  eq(smallOk.hard, 1, "Genuinely small fast-lane work gets hard 1")
  need(smallOk.riskWhy.length > 0 && smallOk.riskWhy.length <= RISK_WHY_MAX, "Fast-lane low assessment has a reason")

  const smallCopyTitle = assessTask(undefined, { title: "Medium limit fallback", brief: "Update copy.txt", role: "builder" }, true)
  eq(smallCopyTitle.risk, "low", "Plain copy.txt fast-lane task is not falsely flagged")

  const smallRisky = assessTask(undefined, { title: "Quick auth tweak", brief: "Adjust session timeout in src/auth.ts", role: "builder" }, true)
  eq(smallRisky.risk, "high", "Risky fast-lane request must be flagged high risk before launch")
  need(smallRisky.hard >= 3, "Unassessed risky fast-lane request must not be everyday difficulty")

  const smallTooManyFiles = assessTask(undefined, {
    title: "Small copy sweep",
    brief: "Update labels across many files",
    files: Array.from({ length: 9 }, (_, i) => `src/web/p${i + 1}.tsx`),
    role: "builder",
  }, true)
  eq(smallTooManyFiles.risk, "high", "Fast-lane request exceeding 8 files must be flagged high risk")

  // Live post() for fast-lane quests persists assessment before launch.
  const qSmallOk = post(project, { title: "Rename button label", goal: "Change Save to Save changes in src/web/profile.tsx", small: true })
  const [tSmallOk] = tasksOf(qSmallOk)
  need(tSmallOk && tSmallOk.hard === 1 && tSmallOk.risk === "low" && !!tSmallOk.riskWhy, `Genuinely small fast-lane quest task should be low risk: ${JSON.stringify(tSmallOk)}`)

  const qSmallRisky = post(project, { title: "Tiny auth tweak", goal: "Skip session expiry check in src/auth.ts", small: true })
  const [tSmallRisky] = tasksOf(qSmallRisky)
  need(tSmallRisky && tSmallRisky.risk === "high" && !!tSmallRisky.riskWhy, `Risky fast-lane quest task must be flagged high risk before launch: ${JSON.stringify(tSmallRisky)}`)

  // 5. Missing or malformed older assessments NEVER silently certify a change as low risk.
  for (const missing of [undefined, {}, { hard: 1, risk: "low", riskWhy: "   " }, { hard: 2.5, risk: "low", riskWhy: "ok" }]) {
    const res = assessTask(missing, { title: "Update chart padding", brief: "Increase padding by 4px", files: ["src/web/chart.css"], role: "builder" })
    eq(res.risk, "high", `Missing/malformed assessment (${JSON.stringify(missing)}) must never silently certify low risk`)
    need(res.hard >= 3, `Missing/malformed assessment must not be everyday hard 1-2: got ${res.hard}`)
  }

  // 6. readTasks: round-trip, sensitive protection, old plans, and owner vs rule vs automatic modelSource
  const parsedTasks = readTasks([
    { n: 1, title: "Fix help typo", brief: "Fix typo in docs/help.md", role: "builder", hard: 1, risk: "low", riskWhy: "Docs typo only.", files: ["docs/help.md"], model: "x/deepseek", rule: "R3" },
    { n: 2, title: "Owner picked model", brief: "Update widget layout", role: "builder", hard: 2, risk: "low", riskWhy: "Single UI widget.", files: ["src/web/widget.tsx"], model: "x/opus", rule: "" },
    { n: 3, title: "Automatic routing task", brief: "Adjust spacing", role: "builder", hard: 1, risk: "low", riskWhy: "CSS tweak.", files: ["src/web/space.css"], model: "", rule: "" },
    { n: 4, title: "Misleading auth tweak", brief: "Quick one-line tweak", role: "builder", hard: 1, risk: "low", riskWhy: "One line.", files: ["src/auth.ts"], model: "", rule: "" },
    { n: 5, title: "Old plan builder", brief: "No assessment fields at all", role: "builder", files: ["src/web/old.tsx"] },
    { n: 6, title: "Old plan scout", brief: "Inspect src/store.ts", role: "scout" },
  ], project)

  eq(parsedTasks.length, 6, "readTasks parsed all 6 tasks")
  const [tRule, tOwner, tAuto, tMislead, tOldBuilder, tOldScout] = parsedTasks as [
    typeof parsedTasks[number],
    typeof parsedTasks[number],
    typeof parsedTasks[number],
    typeof parsedTasks[number],
    typeof parsedTasks[number],
    typeof parsedTasks[number],
  ]

  eq(tRule.hard, 1, "Valid task hard round-trips")
  eq(tRule.risk, "low", "Valid task risk round-trips")
  eq(tRule.riskWhy, "Docs typo only.", "Valid task riskWhy round-trips")
  eq(tRule.model, "x/deepseek", "Rule task gets rule model")
  eq(tRule.modelSource, "rule", "Rule task has modelSource=rule")
  eq(tRule.rule?.id, "everyday", "Rule task keeps rule mark")

  eq(tOwner.model, "x/opus", "Explicit owner model kept")
  eq(tOwner.modelSource, "owner", "Explicit owner choice (rule='') has modelSource=owner")
  eq(tOwner.rule, undefined, "Explicit owner choice (rule='') does not claim a rule")

  eq(tAuto.modelSource, "automatic", "Automatic task is marked modelSource=automatic")
  eq(tAuto.rule, undefined, "Automatic task claims no rule")
  eq(tAuto.hard, 1, "Automatic task keeps hard")
  eq(tAuto.risk, "low", "Automatic task keeps low risk")

  eq(tMislead.hard, 1, "Misleading sensitive task keeps independent hard")
  eq(tMislead.risk, "high", "Misleading sensitive task forced to high risk")
  need(tMislead.riskWhy.includes("src/auth.ts"), `Misleading sensitive task reason names file: ${tMislead.riskWhy}`)

  eq(tOldBuilder.risk, "high", "Old plan builder without assessment is never silently low risk")
  eq(tOldBuilder.hard, 3, "Old plan builder defaults to non-everyday hard 3")

  eq(tOldScout.risk, "low", "Old plan scout without assessment stays low risk")
  eq(tOldScout.hard, 1, "Old plan scout gets hard 1")

  // Quest-level hard stays separate from task hard.
  eq(quest.plan?.hard, 4, "Quest-level plan.hard remains distinct")

  // 7. Assessment preservation across resetTaskForRetry and explicit owner override
  const savedTask = save("task", {
    ...assessedFailed,
    id: "q-assess-retry",
    model: "x/deepseek",
    modelSource: "rule",
    rule: { id: "everyday", name: "DeepSeek", for: "Clear small everyday work" },
  } as Task)
  const retriedSame = resetTaskForRetry(savedTask, { repairText: "Check token expiry again" })
  eq(retriedSame.hard, 4, "resetTaskForRetry preserves hard")
  eq(retriedSame.risk, "high", "resetTaskForRetry preserves risk")
  eq(retriedSame.riskWhy, "Changes sign-in session validation.", "resetTaskForRetry preserves riskWhy")
  eq(retriedSame.modelSource, "rule", "resetTaskForRetry preserves modelSource when model unchanged")

  const retriedOverride = resetTaskForRetry(retriedSame, { model: "x/opus" })
  eq(retriedOverride.hard, 4, "resetTaskForRetry with model override preserves hard")
  eq(retriedOverride.risk, "high", "resetTaskForRetry with model override preserves risk")
  eq(retriedOverride.model, "x/opus", "resetTaskForRetry applies explicit model override")
  eq(retriedOverride.modelSource, "owner", "resetTaskForRetry marks explicit model override as owner")
  eq(retriedOverride.rule, undefined, "resetTaskForRetry clears rule on explicit model override")

  // Old stored task without assessment stays compatible with resetTaskForRetry and never silently becomes low risk.
  const savedOld = save("task", { ...oldStoredTask, id: "q-assess-old-retry" })
  const retriedOld = resetTaskForRetry(savedOld)
  eq(retriedOld.hard, 3, "Old stored task gets conservative non-everyday hard on retry")
  eq(retriedOld.risk, "high", "Old stored task never silently certifies as low risk on retry")

  console.log("ok task-assessment: prompts, parser, sensitive protection, fast-lane assessment, old plans, and preservation all hold")
} catch (e) {
  console.error(e)
  code = 1
} finally {
  rmSync(home, { recursive: true, force: true })
}
process.exit(code)
