/** Tests for open God questions: member notes, suggestions, joins, owner answers, and the quest hour. */
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Project, Quest, Run, Task } from "../../src/types.ts"

const ownHome = !process.env.ICHOR_GOD_QUESTION_SUB
if (ownHome) {
  const tmp = mkdtempSync(join(tmpdir(), "ichor-god-question-"))
  try {
    const env: Record<string, string | undefined> = {
      ...process.env,
      HOME: tmp,
      ICHOR_HOME: tmp,
      T3CODE_HOME: join(tmp, ".t3"),
      ICHOR_TEST: "1",
      ICHOR_GOD_QUESTION_SUB: "1",
    }
    delete env.TS_KEY
    delete env.TS_KEY_FILE
    const r = Bun.spawnSync([process.execPath, import.meta.path], {
      env,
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

const { asksOwner, HOUR, spent } = await import("../../src/clock.ts")
const { needsYou } = await import("../../src/needs.ts")
const god = await import("../../src/god.ts")
const { act, add, keepHour, tasksOf } = await import("../../src/quests.ts")
const { joinInto } = await import("../../src/same.ts")
const { get, save } = await import("../../src/store.ts")

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

const MIN = 60_000
const NOW = Date.now()
const T0 = NOW - 10 * MIN

const models: Project["models"] = {
  god: "claudeAgent/claude-opus-5-6:medium",
  leader: "claudeAgent/claude-opus-5-6:high",
  party: "claudeAgent/claude-opus-5-6:medium",
  judge: "claudeAgent/claude-opus-5-6:high",
  helper: "claudeAgent/claude-haiku-5-5:low",
}

const proj = save("project", {
  id: "proj-god-q",
  name: "GodQuestion",
  url: join(home, "missing.git"),
  branch: "main",
  rule: "any",
  servers: [],
  push: "alone",
  models,
})

const owner = save("user", { id: "u-owner", name: "Mario", email: "owner@test.invalid", role: "owner", at: 1 })
const member = save("user", { id: "u-member", name: "  Ana\nSilva  ", email: "ana@test.invalid", role: "guest", at: 2 })
const nameless = save("user", { id: "u-nameless", name: "   ", email: "anon@test.invalid", role: "guest", at: 3 })
const longName = save("user", { id: "u-long", name: "A".repeat(80), email: "long@test.invalid", role: "guest", at: 4 })

const mkRun = (thread: string, started: number, ended?: number): Run => ({
  server: "missing-srv",
  thread,
  link: `t3://${thread}`,
  model: models.party,
  started,
  ...(ended !== undefined && { ended }),
})

const mkQuest = (id: string, n: number, over: Partial<Quest> = {}): Quest => save("quest", {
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

const mkTask = (quest: string, n: number, over: Partial<Task> = {}): Task => save("task", {
  id: `${quest}-${n}`,
  quest,
  n,
  title: `Task ${n}`,
  brief: `Work on task ${n}`,
  role: "builder",
  after: [],
  state: "running",
  tries: 1,
  ...over,
})

// 1. Member's note on an asked slow step leaves question open, stores name without "The owner answered"; owner's words close it.
{
  const question = "May I use another model for this part? Yes or no."
  const q = mkQuest("q-slow-ask", 1, {
    title: "Slow build quest",
    goal: "Build dark mode toggle",
    help: {
      state: "asked",
      n: 1,
      reasons: [],
      total: 0,
      question,
      case: {
        what: "slow",
        key: "build:thr-slow-1",
        step: "build",
        n: 1,
        thread: "thr-slow-1",
        server: "missing-srv",
        since: T0,
        line: "usual here: 5 minutes, from 5 runs",
        fromHistory: true,
      },
    },
  })
  mkTask(q.id, 1, { state: "running", run: mkRun("thr-slow-1", T0) })
  need(needsYou(q) && asksOwner(q), "Asked slow step must need the owner.")

  act(q, "say", "Keep the dark borders too", member.id)
  const afterMember = get("quest", q.id)!
  need(afterMember.help?.state === "asked", `Member note must keep help.state "asked", got ${afterMember.help?.state}`)
  need(afterMember.help?.question === question, `Member note must keep question unchanged, got ${afterMember.help?.question}`)
  need(afterMember.help?.case?.key === "build:thr-slow-1" && !afterMember.help.pending, "Member note must keep case and add no pending.")
  need(needsYou(afterMember) && asksOwner(afterMember), "Member note must leave needsYou() and asksOwner() true.")
  need(afterMember.state === "working" && tasksOf(afterMember).length === 1, "Member note must keep state and add no task.")
  need(afterMember.words?.includes("Note from Ana Silva: Keep the dark borders too"), `Stored word must name member on one line: ${JSON.stringify(afterMember.words)}`)
  need(!afterMember.words?.some(w => w.includes("The owner answered")), `Member note must never say "The owner answered": ${JSON.stringify(afterMember.words)}`)
  const addedEv = afterMember.events?.at(-1)
  need(addedEv?.what === "added" && addedEv.who === member.id && addedEv.why === "Keep the dark borders too",
    `Added event must record who and plain text: ${JSON.stringify(addedEv)}`)

  // Nameless and >60-char member names fall back / truncate cleanly without closing the question.
  add(afterMember, "Second note", ["m1"], { by: nameless.id })
  add(get("quest", q.id)!, "Third note", undefined, { by: longName.id })
  const afterMore = get("quest", q.id)!
  need(afterMore.help?.state === "asked" && afterMore.help.question === question, "Further member notes must leave question open.")
  need(afterMore.words?.includes("Note from a member: Second note"), `Blank member name must fall back to "a member": ${JSON.stringify(afterMore.words)}`)
  need(afterMore.media?.includes("m1"), "Member note must keep media.")
  need(afterMore.words?.includes(`Note from ${"A".repeat(60)}: Third note`), `Member name must be capped at 60 chars: ${JSON.stringify(afterMore.words)}`)

  // Owner's words close the asked slow step.
  act(afterMore, "say", "Yes")
  const afterOwner = get("quest", q.id)!
  need(afterOwner.help?.state === "looking" && !afterOwner.help.question && afterOwner.help.pending?.do === "owner",
    `Owner answer must close asked slow step: ${JSON.stringify(afterOwner.help)}`)
  need(!needsYou(afterOwner) && !asksOwner(afterOwner), "Owner answer must clear needsYou() and asksOwner().")
  need(afterOwner.words?.some(w => w.includes("The owner answered") && w.includes("Yes")),
    `Owner answer must be formatted with formatOwnerAnswer(): ${JSON.stringify(afterOwner.words)}`)
}

// 1b. An addition of the owner that was written before the question is no answer to it, and a cut quest keeps count of its whole wish.
{
  const question = "Keep waiting on the slow builder? Yes or no."
  const before = Array.from({ length: 30 }, (_, i) => `Word ${i + 1}`)
  const q = mkQuest("q-addition-first", 3, { words: before, part: { from: "q-whole", goal: "The whole wish", words: 2 } })
  mkTask(q.id, 1, { state: "running", run: mkRun("thr-addition-1", T0) })
  const res = act(q, "say", "Round the corners of the export button", owner.id)
  need(!!res?.note, "An addition to a working quest must go to the God first.")
  save("quest", {
    ...get("quest", q.id)!,
    help: {
      state: "asked", n: 1, reasons: [], total: 0, question,
      case: { what: "slow", key: "build:thr-addition-1", step: "build", n: 1, thread: "thr-addition-1", server: "missing-srv", since: T0, line: "usual here: 5 minutes, from 5 runs", fromHistory: true },
    },
  })
  const note = get("message", res!.note!)!, tag = note.id.slice(-6)
  god.apply(proj, [note as Parameters<typeof god.apply>[1][number]], {
    reply: "Told the builder.", asks: false,
    notes: [{ id: tag, became: "steer", quest: q.n }],
    steer: [{ quest: q.n, do: "add", text: "Round the corners of the export button" }],
  }, mkRun("thr-god-1", NOW))
  const now = get("quest", q.id)!
  need(now.help?.state === "asked" && now.help.question === question && asksOwner(now), `An earlier addition must leave the question open: ${JSON.stringify(now.help)}`)
  need(now.words?.at(-1) === "Round the corners of the export button" && get("message", note.id)!.note === "done", `The exact words must be in the quest once: ${JSON.stringify(now.words?.slice(-2))}`)
  need(now.words!.length === 30 && now.part?.words === 1, `One word of the whole wish left the list, so one is counted: ${now.words!.length}, ${now.part?.words}`)
}

// 2. Member's note on an asked twice-ended step leaves question open; owner's words close it.
{
  const question = "Try task 1 with a smaller brief? Yes or no."
  const key = `task:1:${T0 + 1_000}`
  const q = mkQuest("q-twice-ask", 2, {
    title: "Twice ended quest",
    goal: "Fix the parser",
    events: [
      { at: T0 + 1_000, what: "again", n: 1, cause: "answer", why: "No JSON 1" },
      { at: T0 + 2_000, what: "again", n: 1, cause: "answer", why: "No JSON 2" },
    ],
    help: {
      state: "asked",
      n: 1,
      reasons: [],
      total: 0,
      question,
      case: {
        what: "twice",
        key,
        step: "task",
        n: 1,
        since: T0 + 2_000,
        line: "stopped twice without a result (answer, answer)",
        reasons: ["No JSON 1", "No JSON 2"],
        causes: ["answer", "answer"],
      },
    },
  })
  mkTask(q.id, 1, { state: "stuck", tries: 2, run: mkRun("thr-tw-1", T0, T0 + 2_000) })
  need(needsYou(q) && asksOwner(q), "Asked twice-ended step must need the owner.")

  act(q, "say", "Do not drop empty input handling", member.id)
  const afterMember = get("quest", q.id)!
  need(afterMember.help?.state === "asked" && afterMember.help.question === question && afterMember.help.case?.key === key,
    `Member note must keep twice-ended question open: ${JSON.stringify(afterMember.help)}`)
  need(afterMember.twiceReset === undefined, "Member note must not set twiceReset.")
  need(needsYou(afterMember) && asksOwner(afterMember), "Member note must leave needsYou() and asksOwner() true.")
  const tAfterMember = tasksOf(afterMember)
  need(tAfterMember.length === 1 && tAfterMember[0]!.state === "stuck" && tAfterMember[0]!.tries === 2,
    `Member note must leave stuck task untouched: ${JSON.stringify(tAfterMember)}`)
  need(afterMember.words?.includes("Note from Ana Silva: Do not drop empty input handling"),
    `Stored word must name member: ${JSON.stringify(afterMember.words)}`)
  need(!afterMember.words?.some(w => w.includes("The owner answered")),
    `Member note must never say "The owner answered": ${JSON.stringify(afterMember.words)}`)

  // Owner's words (passing owner.id as well) close the twice-ended question and retry task 1.
  add(afterMember, "Yes, make it smaller", undefined, { by: owner.id })
  const afterOwner = get("quest", q.id)!
  need(afterOwner.help?.state !== "asked" && !afterOwner.help?.question && !afterOwner.help?.case,
    `Owner answer must close twice-ended question: ${JSON.stringify(afterOwner.help)}`)
  need(!needsYou(afterOwner) && !asksOwner(afterOwner), "Owner answer must clear needsYou() and asksOwner().")
  need(afterOwner.twiceReset?.["task:1"] !== undefined, "Owner answer must set twiceReset for task:1.")
  const tAfterOwner = tasksOf(afterOwner)
  need(tAfterOwner[0]!.state === "waiting" && tAfterOwner[0]!.tries === 0,
    `Owner answer must reset task 1 for retry: ${JSON.stringify(tAfterOwner[0])}`)
  need(afterOwner.words?.some(w => w.includes("The owner answered") && w.includes("Yes, make it smaller")),
    `Owner answer must be formatted with formatOwnerAnswer(): ${JSON.stringify(afterOwner.words)}`)
}

// 3. A suggestion (act("make")) and a join (joinInto) do not close an open question and get no name prefix.
{
  const question = "Keep waiting on the slow builder? Yes or no."
  const qTarget = mkQuest("q-target", 10, {
    title: "Export audit logs as CSV",
    goal: "Export audit logs as CSV",
    help: {
      state: "asked",
      n: 1,
      reasons: [],
      total: 0,
      question,
      case: {
        what: "slow",
        key: "build:thr-target-1",
        step: "build",
        n: 1,
        thread: "thr-target-1",
        server: "missing-srv",
        since: T0,
        line: "usual here: 5 minutes, from 5 runs",
        fromHistory: true,
      },
    },
  })
  mkTask(qTarget.id, 1, { state: "running", run: mkRun("thr-target-1", T0) })

  const qReport = mkQuest("q-report", 11, {
    state: "delivered",
    title: "Audit report",
    goal: "Review audit features",
    ended: T0,
    report: {
      short: "Found improvement",
      text: "Details",
      suggests: [{ title: "Export audit logs as CSV", goal: "Export audit logs as CSV" }],
    },
  })
  act(qReport, "make", "0")
  need(get("quest", qReport.id)!.report!.suggests[0]!.quest === qTarget.n, "Suggestion must go into matching open quest.")
  const afterSuggest = get("quest", qTarget.id)!
  need(afterSuggest.help?.state === "asked" && afterSuggest.help.question === question && needsYou(afterSuggest),
    `Suggestion must not close open question: ${JSON.stringify(afterSuggest.help)}`)
  need(afterSuggest.words?.includes("Export audit logs as CSV: Export audit logs as CSV"),
    `Suggestion must be stored without a name prefix: ${JSON.stringify(afterSuggest.words)}`)
  need(!afterSuggest.words?.some(w => w.includes("The owner answered") || w.startsWith("Note from ")),
    `Suggestion must have neither owner-answer framing nor member prefix: ${JSON.stringify(afterSuggest.words)}`)

  const qFrom = mkQuest("q-from", 12, {
    state: "planning",
    title: "Add actor column to CSV",
    goal: "Include the actor column in the exported CSV",
    words: ["Include the actor column in the exported CSV"],
    by: member.id,
  })
  const joined = joinInto(qFrom, afterSuggest, o => act(o, "stop"))
  need(joined && get("quest", qFrom.id)!.joined === qTarget.n, "joinInto must join qFrom into qTarget.")
  const afterJoin = get("quest", qTarget.id)!
  need(afterJoin.help?.state === "asked" && afterJoin.help.question === question && needsYou(afterJoin),
    `Join must not close open question: ${JSON.stringify(afterJoin.help)}`)
  need(afterJoin.words?.includes("Include the actor column in the exported CSV"),
    `Joined words must be stored without a name prefix: ${JSON.stringify(afterJoin.words)}`)
  need(!afterJoin.words?.some(w => w.includes("The owner answered") || w.startsWith("Note from ")),
    `Joined words must have neither owner-answer framing nor member prefix: ${JSON.stringify(afterJoin.words)}`)
}

// 4. Clock 61 minutes old with an open question: keepHour() neither cuts nor replans, and after the answer waiting time is not counted.
{
  const question = "Keep waiting on part 2? Yes or no."
  const qHour = mkQuest("q-hour-open", 20, {
    title: "Long quest with open question",
    goal: "Two parts",
    at: NOW - 61 * MIN,
    clock: { from: NOW - 61 * MIN },
    help: {
      state: "asked",
      n: 1,
      reasons: [],
      total: 0,
      question,
      case: {
        what: "slow",
        key: "build:thr-hour-2",
        step: "build",
        n: 2,
        thread: "thr-hour-2",
        server: "missing-srv",
        since: NOW - 35 * MIN,
        line: "usual here: 5 minutes, from 5 runs",
        fromHistory: true,
      },
    },
  })
  mkTask(qHour.id, 1, { state: "done", title: "Part 1", run: mkRun("thr-hour-1", NOW - 60 * MIN, NOW - 40 * MIN) })
  mkTask(qHour.id, 2, { state: "running", title: "Part 2", run: mkRun("thr-hour-2", NOW - 35 * MIN) })
  need(asksOwner(qHour) && needsYou(qHour), "Quest with open question must satisfy asksOwner() and needsYou().")

  keepHour(proj, qHour)
  const q1 = get("quest", qHour.id)!
  need(q1.state === "working" && !q1.rest && q1.help?.state === "asked" && needsYou(q1),
    `First keepHour with open question must neither cut nor replan: ${JSON.stringify({ state: q1.state, rest: q1.rest, help: q1.help })}`)
  need(tasksOf(q1).length === 2 && tasksOf(q1)[1]!.state === "running", "Tasks must stay intact while question is open.")
  need(q1.clock?.owner?.length === 1 && q1.clock.owner[0]!.to === undefined,
    `keepHour must open an owner interval on clock: ${JSON.stringify(q1.clock)}`)

  // Second call while still open: no-op, returns false, neither cuts nor replans.
  need(keepHour(proj, q1) === false, "Repeated keepHour while question stays open must return false.")
  const q2 = get("quest", qHour.id)!
  need(q2.state === "working" && !q2.rest && q2.help?.state === "asked" && needsYou(q2),
    "Second keepHour must still neither cut nor replan.")

  // Simulate 30 minutes spent waiting for the owner (61m total - 30m owner = 31m counted).
  save("quest", { ...q2, clock: { from: NOW - 61 * MIN, owner: [{ from: NOW - 30 * MIN }] } })
  need(keepHour(proj, get("quest", qHour.id)!) === false, "keepHour with 30m open owner wait must return false.")

  // Owner answers: waiting time closes and is not counted against the hour.
  add(get("quest", qHour.id)!, "Yes, keep going")
  const qAnswered = get("quest", qHour.id)!
  need(!asksOwner(qAnswered) && !needsYou(qAnswered), "After owner answer, question must be closed.")
  need(keepHour(proj, qAnswered) === true, "keepHour right after answer must close the owner interval on clock.")
  const qClosed = get("quest", qHour.id)!
  need(qClosed.clock?.owner?.[0]?.to !== undefined, `Owner interval must be closed: ${JSON.stringify(qClosed.clock)}`)
  const elapsed = spent(qClosed)
  need(elapsed >= 29 * MIN && elapsed < HOUR.cut,
    `Waiting time must not be counted after answer (expected ~31m, got ${(elapsed / MIN).toFixed(1)}m)`)
  need(keepHour(proj, qClosed) === false, "After answer with ~31m spent, keepHour must neither cut nor replan.")
  need(get("quest", qHour.id)!.state === "working" && !get("quest", qHour.id)!.rest, "Quest must stay working.")
}

// 5. Closing a question does not release an active writer. Once it has
// ended, unfinished work without an owner wait can be replanned.
{
  const qNoQ = mkQuest("q-hour-noq", 21, {
    title: "Over hour without question",
    goal: "Finish everything",
    at: NOW - 61 * MIN,
    clock: { from: NOW - 61 * MIN },
  })
  const active = mkTask(qNoQ.id, 1, { state: "running", title: "Slow task", run: mkRun("thr-noq-1", NOW - 61 * MIN) })
  need(keepHour(proj, qNoQ) === false, "An elapsed hour cannot end an active writer.")
  need(get("task", active.id) === active && get("quest", qNoQ.id) === qNoQ, "The original worker must remain protected.")
  save("task", { ...active, state: "stuck", run: { ...active.run!, ended: NOW } })
  need(keepHour(proj, qNoQ) === true, "Without a question at 61m, keepHour() must replan.")
  const qReplanned = get("quest", qNoQ.id)!
  need(qReplanned.state === "planning" && qReplanned.clock?.again === 1 && /Not done in time/.test(qReplanned.replanned ?? ""),
    `Expected quest to replan after 61m without a question: ${JSON.stringify({ state: qReplanned.state, clock: qReplanned.clock, replanned: qReplanned.replanned })}`)
}

console.log("All god-question tests passed.")
process.exit(0)
