/** Agents that ask, and what becomes of their question. */
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import * as god from "../../src/god.ts"
import * as prompts from "../../src/prompts.ts"
import * as quests from "../../src/quests.ts"
import * as t3 from "../../src/t3.ts"
import * as careMod from "../../src/care.ts"
import type { KeptTask } from "../../src/quests.ts"
import { agentQuestion } from "../trial-t3.ts"
import type { Trial } from "../trial.ts"

export default async (t: Trial) => {
  const need: Trial["need"] = t.need
  const rig = t.rig
  const { scenario, json, byRole, passCheck, gitCmd, finishFakeThread } = t

  await scenario("agent question: approval, Try again, and t3.send no-repeat", async c => {
    const askMod = await agentQuestion()
    const { defaultModels, dropAfterSend, readFakeThread } = t.rig
    // Part A: permission approval -> kind "approval" without calling t3 send -> Try again delivers.
    {
      const p = c.project({ push: "alone" })
      let firstThread = "", firstTurns = 0
      c.agent(byRole({
        leader: json({
          summary: "Approval test.",
          hard: 1,
          tasks: [{ n: 1, title: "Approval task", brief: "Write tool-d.txt", role: "builder", done_means: "tool-d.txt exists", files: ["tool-d.txt"], after: [] }],
          tests: ["tool-d.txt exists"],
          ask: false,
        }),
        builder: t => {
          if (!firstThread) {
            firstThread = t.thread
            firstTurns++
            return { status: "running", pendingRequestCount: 1, pendingQuestionRequestIds: null }
          }
          if (t.thread === firstThread) { firstTurns++; return "Should never be sent" }
          t.write("tool-d.txt", "approved-retry\n")
          t.ship("Write tool-d.txt")
          return json({ done: true, summary: "Wrote tool-d.txt", checks: [{ what: "cat", passed: true, saw: "approved-retry" }] })
        },
        check: passCheck,
        judge: json({ passed: true, evidence: ["ok"], problems: [] }),
      }))

      const q = c.post(p, { title: "Approval", goal: "tool-d.txt exists" })
      const qOpen = await c.waitFor(q.id, x => (x.questions ?? []).some(k => k.state === "open"), 60_000)
      const question = qOpen.questions![0]!
      need(question.kind === "approval" && JSON.stringify(question.parts[0]!.choices) === JSON.stringify(["Try again"]),
        `Approval must have kind=approval and Try again: ${JSON.stringify(question)}`)
      need(firstTurns === 1, `Approval must never call t3 thread send, saw turns=${firstTurns}`)
      const msg = c.store.get("message", `ask-${question.id}`)!
      need(/permission/i.test(msg.text) && /try again/i.test(msg.text) && !/t3 code|t3:\/\/|https?:\/\/|\bthread\b/i.test(msg.text),
        `Approval message must be plain:\n${msg.text}`)
      need(askMod.answerQuestion(q.id, question.id, "Try again", "owner").ok, "Try again on approval failed.")
      const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.closed && (!!x.cleaned || (x.cleanup?.tries ?? 0) >= 1), 60_000)
      const leftoverThreads = (done.cleanup?.left ?? []).flatMap(l => l.kind === "thread" ? [l.thread] : [])
      need(done.cleaned || (leftoverThreads.length === 1 && leftoverThreads[0] === firstThread),
        `Only the unsettled approval thread may remain after cleanup, got ${JSON.stringify(done.cleanup)}`)
      need(c.tasks(done.id)[0]!.tries === 1 && c.mainFile(p, "tool-d.txt") === "approved-retry\n", "Approval Try again must deliver with tries=1.")
    }

    // Part B: t3.send must not repeat when a pending question disappeared after a failed try.
    {
      const p = c.project({ push: "alone" })
      let sendCalls = 0
      c.agent(t => {
        if (t.turn === 1) return { status: "running", pendingRequestCount: 1, pendingQuestionRequestIds: ["req-drop"] }
        sendCalls++
        return { text: "continued", status: "completed" }
      })
      const s = c.store.get("server", "alpha")!
      const run = await t3.start(s, p, { title: "[TEST] drop send", message: "start", model: defaultModels.party, base: "origin/main", branch: "ichor/drop-test" })
      const getSendCalls = () => sendCalls
      const waiting = readFakeThread(run.thread)
      need(waiting?.pendingRequestCount === 1 && waiting.pendingQuestionRequestIds?.[0] === "req-drop",
        "The simulated agent must be waiting for the question before the refused send.")
      let refused = false
      try {
        await t3.send(run, "not an answer", s)
      } catch (e) {
        refused = e instanceof t3.Asking
      }
      need(refused && getSendCalls() === 0, `t3.send without answers:true must refuse with t3.Asking and send nothing: refused=${refused} sendCalls=${getSendCalls()}`)
      const after = readFakeThread(run.thread)
      need(after && after.status === waiting.status && after.runCount === waiting.runCount &&
        after.pendingRequestCount === waiting.pendingRequestCount &&
        JSON.stringify(after.pendingQuestionRequestIds) === JSON.stringify(waiting.pendingQuestionRequestIds),
        "Refusing a non-answer must leave the waiting turn and its pending question unchanged.")
      dropAfterSend(run.thread, 1)
      await t3.send(run, "my answer", s, { answers: true })
      const ft = readFakeThread(run.thread)!
      need(getSendCalls() === 1 && ft.runCount === 1,
        `t3.send must not repeat after pending question disappeared: sendCalls=${getSendCalls()} runCount=${ft.runCount}`)
    }
  })

  await scenario("agent question: thread gone, went on by itself, and unreachable after answer", async c => {
    const askMod = await agentQuestion()
    const { syncServerLoads, readFakeThread, deleteFakeThread } = t.rig
    askMod.askTiming.watchMs = 50

    // Part A: thread gone while open -> offline server closes nothing; awake server closes and restarts without counting a try.
    {
      const p = c.project({ push: "alone" })
      let firstThread = "", secondThread = ""
      c.agent(byRole({
        leader: json({
          summary: "Thread gone test.",
          hard: 1,
          tasks: [{ n: 1, title: "Gone task", brief: "Write gone.txt", role: "builder", done_means: "gone.txt exists", files: ["gone.txt"], after: [] }],
          tests: ["gone.txt exists"],
          ask: false,
        }),
        builder: t => {
          if (!firstThread) {
            firstThread = t.thread
            return json({ ask: [{ question: "Still here?", choices: ["Yes"] }], about: "other" })
          }
          secondThread = t.thread
          t.write("gone.txt", "recovered\n")
          t.ship("Write gone.txt")
          return json({ done: true, summary: "Recovered", checks: [{ what: "cat", passed: true, saw: "recovered" }] })
        },
        check: passCheck,
        judge: json({ passed: true, evidence: ["ok"], problems: [] }),
      }))

      const q = c.post(p, { title: "Thread gone", goal: "gone.txt exists" })
      await c.waitFor(q.id, x => (x.questions ?? []).some(k => k.state === "open"), 60_000)
      // Make servers offline and delete thread: silent/offline server must close NOTHING.
      rig.offlineServers = true
      syncServerLoads()
      deleteFakeThread(firstThread)
      await Bun.sleep(100)
      quests.tick()
      await Bun.sleep(100)
      need(c.store.get("quest", q.id)!.questions![0]!.state === "open", "Offline server must not close an open question.")

      // Bring servers back online: engine detects thread gone, closes question, starts new builder without counting a try.
      rig.offlineServers = false
      syncServerLoads()
      const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned, 120_000)
      need(secondThread && secondThread !== firstThread, "Gone thread must start a new builder.")
      need(done.questions![0]!.state === "closed", `Expected closed question after gone thread: ${JSON.stringify(done.questions![0])}`)
      need(c.tasks(done.id)[0]!.tries === 1 && c.mainFile(p, "gone.txt") === "recovered\n", "Gone thread must not count a try.")
    }

    // Part B: agent went on by itself -> closes with "The agent went on" and delivers.
    {
      const p = c.project({ push: "alone" })
      let bThread = "", wt = ""
      c.agent(byRole({
        leader: json({
          summary: "Went on test.",
          hard: 1,
          tasks: [{ n: 1, title: "Went on", brief: "Write wenton.txt", role: "builder", done_means: "wenton.txt exists", files: ["wenton.txt"], after: [] }],
          tests: ["wenton.txt exists"],
          ask: false,
        }),
        builder: t => {
          bThread = t.thread
          wt = t.worktree
          return json({ ask: [{ question: "Maybe ask?", choices: ["Yes"] }], about: "other" })
        },
        check: passCheck,
        judge: json({ passed: true, evidence: ["ok"], problems: [] }),
      }))

      const q = c.post(p, { title: "Went on", goal: "wenton.txt exists" })
      await c.waitFor(q.id, x => (x.questions ?? []).some(k => k.state === "open"), 120_000)
      const ft = readFakeThread(bThread) as { branch: string }
      writeFileSync(join(wt, "wenton.txt"), "self\n")
      gitCmd(["add", "-A"], wt)
      gitCmd(["commit", "-q", "-m", "Self ship"], wt)
      gitCmd(["push", "-q", "-u", "origin", `HEAD:${ft.branch}`], wt)
      finishFakeThread(bThread, json({ done: true, summary: "Continued alone", checks: [{ what: "cat", passed: true, saw: "self" }] }))

      const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned, 120_000)
      const q0 = done.questions![0]!
      need(q0.state === "closed" && q0.why === "The agent went on", `Expected closed with 'The agent went on': ${JSON.stringify(q0)}`)
      need(c.mainFile(p, "wenton.txt") === "self\n", "wenton.txt must land on main.")
    }

    // Part C: thread unreachable after answer -> new agent starts with "Questions already answered".
    {
      const p = c.project({ push: "alone" })
      let firstThread = "", secondPrompt = ""
      c.agent(byRole({
        leader: json({
          summary: "Unreachable test.",
          hard: 1,
          tasks: [{ n: 1, title: "Unreachable", brief: "Write unreach.txt", role: "builder", done_means: "unreach.txt exists", files: ["unreach.txt"], after: [] }],
          tests: ["unreach.txt exists"],
          ask: false,
        }),
        builder: t => {
          if (!firstThread) {
            firstThread = t.thread
            return json({ ask: [{ question: "Pick a greeting?", choices: ["Hi", "Hola"] }], about: "other" })
          }
          secondPrompt = t.message
          t.write("unreach.txt", "Hola\n")
          t.ship("Write unreach.txt")
          return json({ done: true, summary: "Wrote Hola", checks: [{ what: "cat", passed: true, saw: "Hola" }] })
        },
        check: passCheck,
        judge: json({ passed: true, evidence: ["ok"], problems: [] }),
      }))

      askMod.askTiming.watchMs = 60_000
      const q = c.post(p, { title: "Unreachable after answer", goal: "unreach.txt exists" })
      const qOpen = await c.waitFor(q.id, x => (x.questions ?? []).some(k => k.state === "open"), 120_000)
      deleteFakeThread(firstThread)
      need(askMod.answerQuestion(q.id, qOpen.questions![0]!.id, "Hola", "owner").ok, "Answer before unreachable check failed.")
      const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned, 120_000)
      need(secondPrompt.includes("Questions already answered:") && secondPrompt.includes("Pick a greeting?") && secondPrompt.includes("Hola"),
        `Replacement agent must get Questions already answered:\n${secondPrompt}`)
      need(c.tasks(done.id)[0]!.tries === 1 && c.mainFile(p, "unreach.txt") === "Hola\n", "Replacement agent must deliver with tries=1.")
    }
  })

  await scenario("agent question: stop, archive, care and God tool stop", async c => {
    const askMod = await agentQuestion()
    // Part A: stop closes open questions and refuses late answers.
    {
      const p = c.project({ push: "alone" })
      c.agent(byRole({
        leader: json({ ask: [{ question: "Proceed?", choices: ["Yes", "No"] }], about: "other" }),
      }))
      const q = c.post(p, { title: "Stop while open", goal: "Will be stopped" })
      const qOpen = await c.waitFor(q.id, x => (x.questions ?? []).some(k => k.state === "open"), 60_000)
      const question = qOpen.questions![0]!
      c.act(qOpen, "stop")
      const stopped = c.store.get("quest", q.id)!
      need(stopped.state === "stopped" && stopped.questions![0]!.state === "closed",
        `Stop must close open questions: ${JSON.stringify(stopped.questions)}`)
      const late = askMod.answerQuestion(q.id, question.id, "Yes", "owner")
      need(!late.ok && !!late.why, `Answer after stop must be refused: ${JSON.stringify(late)}`)
    }

    // Part B: archive closes open questions.
    {
      const p = c.project({ push: "alone" })
      c.agent(byRole({
        leader: json({ ask: [{ question: "Archive me?", choices: ["Yes"] }], about: "other" }),
      }))
      const q = c.post(p, { title: "Archive while open", goal: "Will be archived" })
      await c.waitFor(q.id, x => (x.questions ?? []).some(k => k.state === "open"), 60_000)
      quests.archiveProject(p)
      const after = c.store.get("quest", q.id)!
      need(after.questions![0]!.state === "closed", `Archive must close open questions: ${JSON.stringify(after.questions)}`)
    }

    // Part C: Care run and God thread using question tool are stopped with a plain reason.
    {
      const p = c.project({
        push: "alone",
        memory: [
          { id: "m1", text: "Always use Bun", at: Date.now() },
          { id: "m2", text: "Use Bun runtime", at: Date.now() },
        ],
      })
      let godTries = 0
      c.agent(byRole({
        care: t => {
          if (t.turn === 1) return { status: "running", pendingRequestCount: 1, pendingQuestionRequestIds: ["care-q1"] }
          return "Stopped."
        },
        god: t => {
          godTries++
          if (godTries === 1) return { status: "running", pendingRequestCount: 1, pendingQuestionRequestIds: ["god-q1"] }
          if (t.message.includes("Stop now.")) return "Stopped."
          const tag = /\[([0-9a-f]{6})\]/.exec(t.message)?.[1] ?? ""
          return json({ reply: "Recovered cleanly.", asks: false, notes: [{ id: tag, became: "answer" }], quests: [] })
        },
      }))

      const careRun = careMod.begin(p, "tidy")
      await careRun.done
      const careDone = c.store.get("routine", careRun.routine.id)!
      need(careDone.state === "failed" && !!careDone.why && !/t3 code|\bthread\b/i.test(careDone.why),
        `Care tool-question run must fail with plain reason: ${JSON.stringify(careDone)}`)

      const note = god.wish(p, { text: "Say hello", by: "owner" })
      await c.waitUntil("god recovered after tool question", () => c.store.get("message", note.id)?.note === "done", 60_000)
      need(godTries >= 2, `Expected God to stop tool thread and recover on next try, tries=${godTries}`)
      need(!c.store.get("message", note.id)?.missed, `God tool question must not count a miss: ${JSON.stringify(c.store.get("message", note.id))}`)
    }
  })

  await scenario("agent question: words added before tool question is read arrive with answer (builder and Leader)", async c => {
    const askMod = await agentQuestion()
    const { readFakeThread } = t.rig
    // Part A: builder uses question tool; owner adds words BEFORE next tick reads it.
    {
      const p = c.project({ push: "alone" })
      let bTurn2 = "", bTurn3 = "", bTurns = 0
      c.agent(byRole({
        leader: json({
          summary: "Tool race builder.",
          hard: 1,
          tasks: [{ n: 1, title: "Race task", brief: "Write race-ta.txt", role: "builder", done_means: "race-ta.txt exists", files: ["race-ta.txt"], after: [] }],
          tests: ["race-ta.txt exists"],
          ask: false,
        }),
        builder: t => {
          bTurns++
          if (t.turn === 1) return { status: "running", pendingRequestCount: 1, pendingQuestionRequestIds: ["race-b-1"] }
          if (t.turn === 2) {
            bTurn2 = t.message
            return json({ ask: [{ question: "Which port for race-ta?", choices: ["3000", "8080"] }], about: "other" })
          }
          bTurn3 = t.message
          t.write("race-ta.txt", `${t.message}\n`)
          t.ship("Write race-ta.txt")
          return json({ done: true, summary: "Wrote race-ta.txt", checks: [{ what: "cat", passed: true, saw: "ok" }] })
        },
        check: passCheck,
        judge: json({ passed: true, evidence: ["ok"], problems: [] }),
      }))

      const q = c.post(p, { title: "Tool race builder", goal: "race-ta.txt exists" })
      // Wait for builder to start and write its pending tool question, BEFORE any question is recorded!
      const startedTask = await c.waitUntil("builder started with tool ask", () => {
        const t = c.tasks(q.id)[0] as KeptTask | undefined
        return t?.state === "running" && t.run ? t : undefined
      }, 60_000)
      const qBeforeAdd = c.store.get("quest", q.id)!
      need(!(qBeforeAdd.questions?.length), `No question should be recorded before tick yet: ${JSON.stringify(qBeforeAdd.questions)}`)
      need(readFakeThread(startedTask.run!.thread)?.pendingRequestCount === 1, "Fake thread must already have pendingRequestCount=1.")

      // Owner adds words BEFORE the next tick reads the tool question!
      quests.add(qBeforeAdd, "Also log startup time")
      await Bun.sleep(100)
      const qAfterAdd = c.store.get("quest", q.id)!
      const taskAfterAdd = c.tasks(q.id)[0] as KeptTask
      need(askMod.unheard(qAfterAdd, taskAfterAdd.run).includes("Also log startup time"), `Words must stay unheard until answer: ${JSON.stringify(taskAfterAdd.run)}`)
      need((taskAfterAdd.run?.heard ?? 0) === 0, `run.heard must not advance before words are sent, got ${taskAfterAdd.run?.heard}`)

      const qOpen = await c.waitFor(q.id, x => (x.questions ?? []).some(k => k.state === "open"), 60_000)
      need(bTurn2.includes("Ichor cannot read questions of this tool") && !bTurn2.includes("Also log startup time"),
        `Added words must never become the tool answer or leak into ASK_TOOL:\n${bTurn2}`)
      need(bTurns === 2, `Builder must not get an extra turn before the answer, turns=${bTurns}`)

      const question = qOpen.questions![0]!
      need(askMod.answerQuestion(q.id, question.id, "8080", "owner").ok, "Answer failed.")
      const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned, 120_000)
      need(bTurn3.includes("8080") && bTurn3.includes("Also log startup time"),
        `Added words must arrive together with the answer:\n${bTurn3}`)
      need(c.tasks(done.id)[0]!.tries === 1, `No try should be counted, got tries=${c.tasks(done.id)[0]!.tries}`)
    }

    // Part B: Leader uses question tool; owner adds words BEFORE next tick reads it.
    {
      const p = c.project({ push: "alone" })
      let lTurn2 = "", lTurn3 = "", lTurns = 0
      c.agent(byRole({
        leader: t => {
          lTurns++
          if (t.turn === 1) return { status: "running", pendingRequestCount: 1, pendingQuestionRequestIds: ["race-l-1"] }
          if (t.turn === 2) {
            lTurn2 = t.message
            return json({ ask: [{ question: "Keep legacy format?", choices: ["Yes", "No"] }], about: "other" })
          }
          lTurn3 = t.message
          return json({
            summary: "Write race-tl.txt.",
            hard: 1,
            tasks: [{ n: 1, title: "Write race-tl", brief: "Write race-tl.txt", role: "builder", done_means: "race-tl.txt exists", files: ["race-tl.txt"], after: [] }],
            tests: ["race-tl.txt exists"],
            ask: false,
          })
        },
        builder: t => {
          t.write("race-tl.txt", "ok\n")
          t.ship("Write race-tl.txt")
          return json({ done: true, summary: "Wrote race-tl.txt", checks: [{ what: "cat", passed: true, saw: "ok" }] })
        },
        check: passCheck,
        judge: json({ passed: true, evidence: ["ok"], problems: [] }),
      }))

      const q = c.post(p, { title: "Tool race leader", goal: "race-tl.txt exists" })
      const qStarted = await c.waitFor(q.id, x => x.state === "planning" && !!x.leader, 60_000)
      need(!(qStarted.questions?.length), "No Leader question recorded yet.")
      need(readFakeThread(qStarted.leader!.thread)?.pendingRequestCount === 1, "Leader fake thread must have pendingRequestCount=1.")

      quests.add(qStarted, "Also support JSON output")
      await Bun.sleep(100)
      const qLAfter = c.store.get("quest", q.id)!
      need(askMod.unheard(qLAfter, qLAfter.leader).includes("Also support JSON output"), "Leader words must stay unheard until answer.")

      const qOpen = await c.waitFor(q.id, x => (x.questions ?? []).some(k => k.state === "open"), 60_000)
      need(lTurn2.includes("Ichor cannot read questions of this tool") && !lTurn2.includes("Also support JSON output"),
        `Added words must never become Leader tool answer:\n${lTurn2}`)
      need(lTurns === 2, `Leader must not get an extra turn before the answer, turns=${lTurns}`)

      need(askMod.answerQuestion(q.id, qOpen.questions![0]!.id, "No", "owner").ok, "Leader answer failed.")
      const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned, 120_000)
      need(lTurn3.includes("No") && lTurn3.includes("Also support JSON output"),
        `Leader must get answer and added words together:\n${lTurn3}`)
      need((done.tries ?? 0) === 0, `Leader question must count no try, got tries=${done.tries}`)
    }
  })

  await scenario("agent question: words added before JSON question is read arrive with answer (builder and Leader)", async c => {
    const askMod = await agentQuestion()
    const { readFakeThread } = t.rig
    // Part A: builder ends turn 1 with JSON ask; owner adds words BEFORE next tick reads it.
    {
      const p = c.project({ push: "alone" })
      let bTurn2 = "", bTurns = 0
      c.agent(byRole({
        leader: json({
          summary: "JSON race builder.",
          hard: 1,
          tasks: [{ n: 1, title: "JSON race task", brief: "Write race-jb.txt", role: "builder", done_means: "race-jb.txt exists", files: ["race-jb.txt"], after: [] }],
          tests: ["race-jb.txt exists"],
          ask: false,
        }),
        builder: t => {
          bTurns++
          if (t.turn === 1) {
            return json({ ask: [{ question: "Which theme for race-jb?", choices: ["light", "dark"] }], about: "other" })
          }
          bTurn2 = t.message
          t.write("race-jb.txt", `${t.message}\n`)
          t.ship("Write race-jb.txt")
          return json({ done: true, summary: "Wrote race-jb.txt", checks: [{ what: "cat", passed: true, saw: "ok" }] })
        },
        check: passCheck,
        judge: json({ passed: true, evidence: ["ok"], problems: [] }),
      }))

      const q = c.post(p, { title: "JSON race builder", goal: "race-jb.txt exists" })
      const startedTask = await c.waitUntil("builder finished turn 1 with JSON ask", () => {
        const t = c.tasks(q.id)[0] as KeptTask | undefined
        return t?.state === "running" && t.run ? t : undefined
      }, 60_000)
      const qBeforeAdd = c.store.get("quest", q.id)!
      const getBTurns = () => bTurns
      need(!(qBeforeAdd.questions?.length), "No question recorded before tick yet.")
      need(readFakeThread(startedTask.run!.thread)?.messages?.some(m => m.role === "assistant" && m.text.includes("Which theme for race-jb?")),
        "Builder turn 1 must already have written the JSON ask.")

      // Owner adds words BEFORE the next tick reads turn 1's JSON ask!
      quests.add(qBeforeAdd, "Use rounded corners too")
      await Bun.sleep(400)
      need(getBTurns() === 1, `Engine must not send into a finished turn holding an unread JSON ask, turns=${getBTurns()}`)
      const qAfterAdd = c.store.get("quest", q.id)!
      const taskAfterAdd = c.tasks(q.id)[0] as KeptTask
      need(askMod.unheard(qAfterAdd, taskAfterAdd.run).includes("Use rounded corners too"), "Words must stay unheard until answer.")
      need((taskAfterAdd.run?.heard ?? 0) === 0, `run.heard must stay 0 before words are sent, got ${taskAfterAdd.run?.heard}`)

      const qOpen = await c.waitFor(q.id, x => (x.questions ?? []).some(k => k.state === "open"), 60_000)
      need(getBTurns() === 1, `Still only 1 turn until owner answers, turns=${getBTurns()}`)
      need(askMod.answerQuestion(q.id, qOpen.questions![0]!.id, "dark", "owner").ok, "Answer failed.")
      const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned, 120_000)
      need(getBTurns() === 2, `Expected exactly 2 turns, got ${getBTurns()}`)
      need(bTurn2.includes("dark") && bTurn2.includes("Use rounded corners too"),
        `Added words must arrive together with the answer:\n${bTurn2}`)
      need(bTurn2.includes("not an answer to a question"), `prompts.steer must carry the safety sentence:\n${bTurn2}`)
      need(c.tasks(done.id)[0]!.tries === 1, "No try counted.")
    }

    // Part B: Leader ends turn 1 with JSON ask; owner adds words BEFORE next tick reads it.
    {
      const p = c.project({ push: "alone" })
      let lTurn2 = "", lTurns = 0
      c.agent(byRole({
        leader: t => {
          lTurns++
          if (t.turn === 1) {
            return json({ ask: [{ question: "Split into two modules?", choices: ["Yes", "No"] }], about: "other" })
          }
          lTurn2 = t.message
          return json({
            summary: "Write race-jl.txt.",
            hard: 1,
            tasks: [{ n: 1, title: "Write race-jl", brief: "Write race-jl.txt", role: "builder", done_means: "race-jl.txt exists", files: ["race-jl.txt"], after: [] }],
            tests: ["race-jl.txt exists"],
            ask: false,
          })
        },
        builder: t => {
          t.write("race-jl.txt", "ok\n")
          t.ship("Write race-jl.txt")
          return json({ done: true, summary: "Wrote race-jl.txt", checks: [{ what: "cat", passed: true, saw: "ok" }] })
        },
        check: passCheck,
        judge: json({ passed: true, evidence: ["ok"], problems: [] }),
      }))

      const q = c.post(p, { title: "JSON race leader", goal: "race-jl.txt exists" })
      const qStarted = await c.waitFor(q.id, x => x.state === "planning" && !!x.leader, 60_000)
      const getLTurns = () => lTurns
      need(!(qStarted.questions?.length), "No Leader question recorded before tick yet.")

      quests.add(qStarted, "Keep public API tiny")
      await Bun.sleep(400)
      need(getLTurns() === 1, `Leader must not get added words before unread JSON ask is read, turns=${getLTurns()}`)

      const qOpen = await c.waitFor(q.id, x => (x.questions ?? []).some(k => k.state === "open"), 60_000)
      need(getLTurns() === 1, `Leader still on turn 1 while open, turns=${getLTurns()}`)
      need(askMod.answerQuestion(q.id, qOpen.questions![0]!.id, "Yes", "owner").ok, "Leader answer failed.")
      const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned, 120_000)
      need(getLTurns() === 2, `Expected exactly 2 Leader turns, got ${getLTurns()}`)
      need(lTurn2.includes("Yes") && lTurn2.includes("Keep public API tiny"),
        `Leader must get answer and added words together:\n${lTurn2}`)
      need((done.tries ?? 0) === 0, "No Leader try counted.")
    }
  })
}
