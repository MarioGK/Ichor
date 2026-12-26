/** Member view when the God asks the owner about a slow step, a twice-ended step, or a stuck quest. */
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Me } from "../../src/auth.ts"
import type { Quest, QuestState, Run, Task } from "../../src/types.ts"

const ownHome = !process.env.ICHOR_MEMBER_Q_SUB
if (ownHome) {
  const tmp = mkdtempSync(join(tmpdir(), "ichor-member-q-"))
  try {
    const r = Bun.spawnSync([process.execPath, import.meta.path], {
      env: {
        ...process.env,
        HOME: tmp,
        ICHOR_HOME: tmp,
        T3CODE_HOME: join(tmp, ".t3"),
        ICHOR_TEST: "1",
        ICHOR_MEMBER_Q_SUB: "1",
      },
      stdout: "inherit",
      stderr: "inherit",
    })
    rmSync(tmp, { recursive: true, force: true })
    process.exit(r.exitCode ?? 1)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

const home = process.env.ICHOR_HOME!
process.env.ICHOR_TEST = "1"

const store = await import("../../src/store.ts")
const shared = await import("../../src/shared.ts")
const status = await import("../../src/status.ts")
const needs = await import("../../src/needs.ts")
const glance = await import("../../src/web/game/glance.ts")

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

const MIN = 60_000
const T0 = 1_700_000_000_000

const mkRun = (id: string, started: number, ended?: number): Run => ({
  server: "local",
  thread: id,
  link: `t3://${id}`,
  model: "claudeAgent/claude-opus-5-6:high",
  started,
  ...(ended !== undefined && { ended }),
})

const models = {
  god: "claudeAgent/claude-opus-5-6:medium",
  leader: "claudeAgent/claude-opus-5-6:high",
  party: "claudeAgent/claude-opus-5-6:medium",
  judge: "claudeAgent/claude-opus-5-6:high",
  helper: "claudeAgent/claude-haiku-5-5:low",
}

const owner = store.save("user", { id: "u-mq-owner", name: "Owner", email: "o@test.invalid", role: "owner", at: 1 })
const memberUser = store.save("user", { id: "u-mq-member", name: "Member", email: "m@test.invalid", role: "guest", at: 2 })
const outUser = store.save("user", { id: "u-mq-out", name: "Outsider", email: "out@test.invalid", role: "guest", at: 3 })
const memberMe: Me = { id: memberUser.id, owner: false, session: "sess-m" }
const outMe: Me = { id: outUser.id, owner: false, session: "sess-o" }

const proj = store.save("project", {
  id: "proj-mq",
  name: "MemberQuestionProj",
  url: `${home}/missing.git`,
  branch: "main",
  rule: "any",
  servers: [],
  push: "alone",
  models,
  allowed: { party: ["claudeAgent/claude-sonnet-4-6:medium"] },
})
store.savePeople(proj.id, [memberUser.id], [])

const mkQuest = (id: string, n: number, over: Partial<Quest>): Quest => ({
  id,
  n,
  project: proj.id,
  title: `Quest ${n}`,
  goal: `Goal ${n}`,
  state: "working",
  round: 1,
  at: T0,
  ...over,
})

const mkTask = (id: string, quest: string, n: number, over: Partial<Task> = {}): Task => ({
  id,
  quest,
  n,
  title: `Task ${n}`,
  brief: "Do work",
  role: "builder",
  after: [],
  state: "running",
  tries: 1,
  ...over,
})

function assertNoHelpLeak(label: string, view: Quest | undefined, secrets: string[]): asserts view is Quest {
  need(view, `${label}: member view missing`)
  need(Array.isArray(view.may), `${label}: member view must set may`)
  const h = view.help
  need(h, `${label}: member view must keep help`)
  need(h.state === "asked", `${label}: expected help.state "asked", got ${h.state}`)
  need(Array.isArray(h.reasons) && h.reasons.length === 0, `${label}: reasons must be empty, got ${JSON.stringify(h.reasons)}`)
  need(h.total === 0, `${label}: total must be 0, got ${h.total}`)
  need(h.question === undefined, `${label}: question must be stripped, got ${JSON.stringify(h.question)}`)
  need(h.tried === undefined, `${label}: tried must be stripped, got ${JSON.stringify(h.tried)}`)
  need(h.then === undefined, `${label}: then must be stripped, got ${JSON.stringify(h.then)}`)
  need(h.mustAsk === undefined, `${label}: mustAsk must be stripped, got ${JSON.stringify(h.mustAsk)}`)
  const json = JSON.stringify(view)
  for (const s of secrets) {
    need(!json.includes(s), `${label}: member JSON leaked "${s}": ${json}`)
  }
}

// 1. Asked slow step (all CASE_STATES, including working).
{
  const slowQuestion = "May I use another model for this part? Yes or no."
  const slowSecrets = [
    slowQuestion,
    "May I use another model",
    "slow:build",
    "tried-secret-slow",
    "then-secret-slow",
    "build:thr-slow-1",
    "thr-slow-1",
    "usual here: 8 minutes",
  ]
  const caseStates: QuestState[] = ["posted", "planning", "working", "judging", "pushing"]
  for (let i = 0; i < caseStates.length; i++) {
    const stName = caseStates[i]!
    const qSlow = store.save("quest", mkQuest(`q-slow-${stName}`, 10 + i, {
      state: stName,
      by: owner.id,
      help: {
        state: "asked",
        n: 3,
        reasons: [{ key: "slow:build", tries: 2 }],
        total: 2,
        mustAsk: true,
        then: { text: "then-secret-slow", model: "claudeAgent/claude-sonnet-4-6:medium", tier: "party" },
        question: slowQuestion,
        tried: [{ n: 1, do: "repair", text: "tried-secret-slow", at: T0 + 1000 }],
        case: {
          what: "slow",
          key: "build:thr-slow-1",
          step: "build",
          n: 1,
          thread: "thr-slow-1",
          server: "local",
          since: T0,
          line: "usual here: 8 minutes, from 5 runs",
          fromHistory: true,
        },
      },
    }))
    const tSlow = mkTask(`t-slow-${stName}`, qSlow.id, 1, { run: mkRun("thr-slow-1", T0) })
    const tasks = stName === "working" ? [tSlow] : []

    need(shared.view(outMe, "quest", qSlow) === undefined, `slow ${stName}: outsider must not see quest`)
    const mSlow = shared.view(memberMe, "quest", qSlow) as Quest | undefined
    assertNoHelpLeak(`slow ${stName}`, mSlow, slowSecrets)
    need(
      mSlow.help?.n === 3
        && mSlow.help.case?.what === "slow"
        && mSlow.help.case.step === "build"
        && mSlow.help.case.n === 1
        && mSlow.help.case.since === T0
        && mSlow.help.case.fromHistory === true
        && mSlow.help.case.key === ""
        && mSlow.help.case.line === "",
      `slow ${stName}: member help.case mismatch: ${JSON.stringify(mSlow.help)}`,
    )

    // Member card, page, and badge all agree: "It waits for the owner.", "Waiting", no Answer button.
    need(!needs.needsYou(mSlow), `slow ${stName}: needsYou must be false for member`)
    const mSay = status.say(mSlow, tasks)
    need(mSay.now === "It waits for the owner." && !mSay.needs && mSay.group === "wait" && !mSay.act,
      `slow ${stName}: member say() mismatch: ${JSON.stringify(mSay)}`)
    const mGlance = glance.questGlance(mSlow, { tasks, project: proj, now: T0 + 5 * MIN })
    need(mGlance.why === "It waits for the owner." && mGlance.why === mSay.now,
      `slow ${stName}: member page and card must both say "It waits for the owner.", got why=${JSON.stringify(mGlance.why)} now=${JSON.stringify(mSay.now)}`)
    need(mGlance.you === undefined, `slow ${stName}: member must see no You box or Answer button: ${JSON.stringify(mGlance.you)}`)
    need(mGlance.state === "Waiting" && mGlance.tone === "wait",
      `slow ${stName}: member glance state must be Waiting/wait, got ${JSON.stringify({ state: mGlance.state, tone: mGlance.tone })}`)
    need(status.badge(mSlow) === "Waiting", `slow ${stName}: member badge must be Waiting, got ${status.badge(mSlow)}`)

    // Owner view is unchanged: sees the full question, Needs you, and Answer button.
    need(needs.needsYou(qSlow), `slow ${stName}: needsYou must be true for owner`)
    const oSay = status.say(qSlow, tasks)
    need(oSay.now === slowQuestion && oSay.needs && oSay.group === "you",
      `slow ${stName}: owner say() mismatch: ${JSON.stringify(oSay)}`)
    const oGlance = glance.questGlance(qSlow, { tasks, project: proj, now: T0 + 5 * MIN })
    need(oGlance.why === slowQuestion && oGlance.state === "Needs you" && oGlance.tone === "you",
      `slow ${stName}: owner glance mismatch: ${JSON.stringify({ why: oGlance.why, state: oGlance.state, tone: oGlance.tone })}`)
    need(oGlance.you?.text === slowQuestion && oGlance.you.moves.some(m => m.id === "open" && m.say === "Answer"),
      `slow ${stName}: owner must still see question and Answer button: ${JSON.stringify(oGlance.you)}`)
    need(status.badge(qSlow) === "Needs you", `slow ${stName}: owner badge must be Needs you, got ${status.badge(qSlow)}`)
  }
}

// 2. Asked twice-ended step (even on a quest created by the member).
{
  const twiceQuestion = "Should I split task 1 into smaller parts? Yes or no."
  const twiceSecrets = [
    twiceQuestion,
    "Should I split task 1",
    "twice:task:1",
    "tried-secret-twice",
    "then-secret-twice",
    "task:1:1700000060000",
    "thr-twice-1",
    "First silent end reason",
    "Second silent end reason",
    "stopped twice without a result",
  ]
  const qTwice = store.save("quest", mkQuest("q-twice-asked", 20, {
    state: "working",
    by: memberUser.id,
    help: {
      state: "asked",
      n: 2,
      reasons: [{ key: "twice:task:1", tries: 2 }],
      total: 2,
      mustAsk: true,
      then: { text: "then-secret-twice" },
      question: twiceQuestion,
      tried: [{ n: 1, do: "repair", text: "tried-secret-twice", at: T0 + 2000 }],
      case: {
        what: "twice",
        key: "task:1:1700000060000",
        step: "task",
        n: 1,
        thread: "thr-twice-1",
        server: "local",
        since: T0 + 2 * MIN,
        line: "stopped twice without a result (answer, answer)",
        reasons: ["First silent end reason", "Second silent end reason"],
        causes: ["answer", "answer"],
        run: mkRun("thr-twice-1", T0 + MIN, T0 + 2 * MIN),
      },
    },
  }))
  const tTwice = mkTask("t-twice-1", qTwice.id, 1, {
    state: "stuck",
    tries: 2,
    run: mkRun("thr-twice-1", T0 + MIN, T0 + 2 * MIN),
  })

  need(shared.view(outMe, "quest", qTwice) === undefined, "twice: outsider must not see quest")
  const mTwice = shared.view(memberMe, "quest", qTwice) as Quest | undefined
  assertNoHelpLeak("twice", mTwice, twiceSecrets)
  need(
    mTwice.help?.n === 2
      && mTwice.help.case?.what === "twice"
      && mTwice.help.case.step === "task"
      && mTwice.help.case.n === 1
      && mTwice.help.case.since === T0 + 2 * MIN
      && mTwice.help.case.key === ""
      && mTwice.help.case.line === ""
      && mTwice.help.case.reasons === undefined
      && mTwice.help.case.causes === undefined
      && mTwice.help.case.run === undefined,
    `twice: member help.case mismatch: ${JSON.stringify(mTwice.help)}`,
  )

  need(!needs.needsYou(mTwice), "twice: needsYou must be false for member even on own quest")
  const mSay = status.say(mTwice, [tTwice])
  need(mSay.now === "It waits for the owner." && !mSay.needs && mSay.group === "wait" && !mSay.act,
    `twice: member say() mismatch: ${JSON.stringify(mSay)}`)
  const mGlance = glance.questGlance(mTwice, { tasks: [tTwice], project: proj, now: T0 + 5 * MIN })
  need(mGlance.why === "It waits for the owner." && mGlance.why === mSay.now,
    `twice: member page and card must both say "It waits for the owner.", got why=${JSON.stringify(mGlance.why)} now=${JSON.stringify(mSay.now)}`)
  need(mGlance.you === undefined, `twice: member must see no You box or Answer button: ${JSON.stringify(mGlance.you)}`)
  need(mGlance.state === "Waiting" && mGlance.tone === "wait",
    `twice: member glance state must be Waiting/wait, got ${JSON.stringify({ state: mGlance.state, tone: mGlance.tone })}`)
  need(status.badge(mTwice) === "Waiting", `twice: member badge must be Waiting, got ${status.badge(mTwice)}`)

  // Owner view is unchanged.
  need(needs.needsYou(qTwice), "twice: needsYou must be true for owner")
  const oSay = status.say(qTwice, [tTwice])
  need(oSay.now === twiceQuestion && oSay.needs && oSay.group === "you",
    `twice: owner say() mismatch: ${JSON.stringify(oSay)}`)
  const oGlance = glance.questGlance(qTwice, { tasks: [tTwice], project: proj, now: T0 + 5 * MIN })
  need(oGlance.why === twiceQuestion && oGlance.state === "Needs you" && oGlance.tone === "you",
    `twice: owner glance mismatch: ${JSON.stringify({ why: oGlance.why, state: oGlance.state, tone: oGlance.tone })}`)
  need(oGlance.you?.text === twiceQuestion && oGlance.you.moves.some(m => m.id === "open" && m.say === "Answer"),
    `twice: owner must still see question and Answer button: ${JSON.stringify(oGlance.you)}`)
  need(status.badge(qTwice) === "Needs you", `twice: owner badge must be Needs you, got ${status.badge(qTwice)}`)
}

// 3. Asked stuck quest: member gets no question/reasons/tried and reads the usual stuck sentence.
{
  const stuckQuestion = "May I drop the old migration before retrying? Yes or no."
  const stuckSecrets = [
    stuckQuestion,
    "May I drop the old migration",
    "plans:fault|a.ts",
    "tried-secret-stuck",
    "then-secret-stuck",
  ]
  const qStuck = store.save("quest", mkQuest("q-stuck-asked", 30, {
    state: "stuck",
    by: owner.id,
    why: "Both plans failed.",
    events: [{ at: T0, what: "stuck", cause: "plans", why: "Both plans failed." }],
    help: {
      state: "asked",
      n: 4,
      reasons: [{ key: "plans:fault|a.ts", tries: 2 }],
      total: 2,
      mustAsk: true,
      after: 12,
      afterId: "q-after-12",
      forIchor: false,
      until: T0 + 10 * MIN,
      then: { text: "then-secret-stuck", model: "claudeAgent/claude-sonnet-4-6:medium", tier: "party" },
      question: stuckQuestion,
      tried: [{ n: 1, do: "repair", text: "tried-secret-stuck", at: T0 + 3000 }],
    },
  }))

  need(shared.view(outMe, "quest", qStuck) === undefined, "stuck: outsider must not see quest")
  const mStuck = shared.view(memberMe, "quest", qStuck) as Quest | undefined
  assertNoHelpLeak("stuck", mStuck, stuckSecrets)
  need(
    mStuck.help?.n === 4
      && mStuck.help.after === 12
      && mStuck.help.afterId === "q-after-12"
      && mStuck.help.forIchor === false
      && mStuck.help.until === T0 + 10 * MIN,
    `stuck: member help must keep n/after/afterId/forIchor/until: ${JSON.stringify(mStuck.help)}`,
  )

  const mSay = status.say(mStuck, [])
  need(mSay.now === "Two plans failed, so the quest stopped and needs your help." && !mSay.now.includes("migration"),
    `stuck: member say() must show usual stuck sentence without question: ${JSON.stringify(mSay)}`)
  const mGlance = glance.questGlance(mStuck, { tasks: [], project: proj, now: T0 + 5 * MIN })
  need(mGlance.why === "Two plans failed, so the quest stopped." && !mGlance.why.includes("migration"),
    `stuck: member glance.why must show usual stuck sentence without question: ${JSON.stringify(mGlance.why)}`)
  need(mGlance.state === "Stuck" && !!mGlance.you && !mGlance.you.text.includes("migration") && !mGlance.you.moves.some(m => m.id === "say" || m.say === "Answer"),
    `stuck: member glance.you must hide question and have no Answer button: ${JSON.stringify(mGlance.you)}`)

  // The owner opens the question before choosing a retry or a custom answer.
  const oSay = status.say(qStuck, [])
  need(oSay.now === stuckQuestion && oSay.needs && oSay.group === "you" && !oSay.act && oSay.you?.includes("Inbox"),
    `stuck: owner say() mismatch: ${JSON.stringify(oSay)}`)
  const oGlance = glance.questGlance(qStuck, { tasks: [], project: proj, now: T0 + 5 * MIN })
  need(oGlance.why === stuckQuestion && oGlance.you?.text === stuckQuestion && oGlance.you.moves.some(m => m.id === "open" && m.say === "Answer") && !oGlance.you.moves.some(m => m.id === "again"),
    `stuck: owner glance mismatch: ${JSON.stringify({ why: oGlance.why, you: oGlance.you })}`)
}

console.log("Member question isolation checks passed.")
process.exit(0)
