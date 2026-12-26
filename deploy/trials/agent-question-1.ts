/** Agents that ask, and what becomes of their question. */
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import * as store from "../../src/store.ts"
import * as god from "../../src/god.ts"
import * as prompts from "../../src/prompts.ts"
import * as quests from "../../src/quests.ts"
import * as t3 from "../../src/t3.ts"
import * as statusMod from "../../src/status.ts"
import type { Quest, Task } from "../../src/types.ts"
import type { Trial } from "../trial.ts"

// This scenario also runs on the earlier, single-file trial runner.
async function agentQuestion() {
  const { needsYou } = statusMod
  const question = {
    id: "saved", n: 1, who: "leader", thread: "saved", server: "alpha", at: Date.now(),
    parts: [{ text: "Which format?", choices: ["JSON", "Text"] }], kind: "asked", about: "other", state: "open",
  } satisfies import("../../src/types.ts").Question
  if (!needsYou({ state: "working", questions: [question] })) {
    throw new Error("An open agent question on a working quest must appear in Needs you")
  }
  return import("../../src/ask.ts")
}

export default async (t: Trial) => {
  const need: Trial["need"] = t.need
  const { scenario, json, byRole, passCheck } = t

  await scenario("agent questions of Leader, builder and Judge leave tries unchanged and deliver", async c => {
    const askMod = await agentQuestion()
    const { assertPartsAddUp } = t.rig
    const p = c.project({ push: "alone" })
    const serversMod = await import("../../src/servers.ts")
    let leaderThread = "", leaderAnswerMsg = ""
    let b1Thread = "", b1AnswerMsg = ""
    let b2FinishedBeforeB1Answered = false
    let judgeThread = "", judgePrompt1 = "", judgeAnswerMsg = ""
    let b1Answered = false

    c.agent(byRole({
      leader: t => {
        if (t.title.includes("Overlapping")) {
          return json({
            summary: "Edit shared.txt.",
            hard: 2,
            tasks: [{ n: 1, title: "Touch shared", brief: "Write other.txt", role: "builder", done_means: "other.txt exists", files: ["shared.txt", "a.txt", "b.txt"], after: [] }],
            tests: ["other.txt exists"],
            ask: false,
          })
        }
        if (t.turn === 1) {
          leaderThread = t.thread
          need(t.message.includes(prompts.ASK_RULE), "Leader prompt must include ASK_RULE.")
          return json({
            ask: [{ question: "Should we use format A or format B?", choices: ["Format A", "Format B"] }],
            about: "other",
          })
        }
        leaderAnswerMsg = t.message
        return json({
          summary: "Build two parallel tasks using Format B.",
          hard: 2,
          tasks: [
            { n: 1, title: "Task one", brief: "Write one.txt", role: "builder", done_means: "one.txt exists", files: ["shared.txt", "a.txt", "b.txt"], after: [] },
            { n: 2, title: "Task two", brief: "Write two.txt", role: "builder", done_means: "two.txt exists", files: ["two.txt"], after: [] },
          ],
          tests: ["one.txt and two.txt exist"],
          ask: false,
        })
      },
      builder: t => {
        if (t.title.includes("Touch shared")) {
          t.write("other.txt", "other\n")
          t.ship("Write other.txt")
          return json({ done: true, summary: "Wrote other.txt", checks: [{ what: "cat other.txt", passed: true, saw: "other" }] })
        }
        if (t.title.includes("Task two")) {
          need(t.message.includes("Questions already answered:") && t.message.includes("Format B"),
            `Task two prompt must include answered Leader question:\n${t.message}`)
          t.write("two.txt", "two\n")
          t.ship("Write two.txt")
          if (!b1Answered) b2FinishedBeforeB1Answered = true
          return json({ done: true, summary: "Wrote two.txt", checks: [{ what: "cat two.txt", passed: true, saw: "two" }] })
        }
        if (t.turn === 1) {
          b1Thread = t.thread
          need(t.message.includes(prompts.ASK_RULE), "Builder prompt must include ASK_RULE.")
          return json({
            ask: [
              { question: "Delete the legacy file?", choices: ["Yes, delete it", "Keep it"] },
              { question: "Which header should one.txt use?", choices: ["v1", "v2"] },
            ],
            about: "delete",
          })
        }
        b1AnswerMsg = t.message
        t.write("one.txt", "v2\n")
        t.ship("Write one.txt")
        return json({ done: true, summary: "Wrote one.txt", checks: [{ what: "cat one.txt", passed: true, saw: "v2" }] })
      },
      check: passCheck,
      judge: t => {
        if (t.title.includes("Overlapping")) {
          return json({ passed: true, evidence: ["other.txt ok"], problems: [] })
        }
        if (t.turn === 1) {
          judgeThread = t.thread
          judgePrompt1 = t.message
          need(t.message.includes(prompts.ASK_RULE), "Judge prompt must include ASK_RULE.")
          return json({
            ask: [{ question: "Ready to ship to production?", choices: ["Ship it", "Hold"] }],
            about: "live",
          })
        }
        judgeAnswerMsg = t.message
        return json({ passed: true, built: "Added one.txt and two.txt.", evidence: ["both files verified"], problems: [] })
      },
    }))

    const q = c.post(p, { title: "Question flow", goal: "Build one.txt and two.txt" })

    // 1. Leader asks a question.
    const qLeaderAsk = await c.waitFor(q.id, x => (x.questions ?? []).some(k => k.who === "leader" && k.state === "open"), 60_000)
    const lq = qLeaderAsk.questions!.find(k => k.who === "leader")!
    need(lq.id === `${q.id}-q1` && lq.n === 1 && lq.kind === "asked" && lq.about === "other" && !("link" in lq),
      `Unexpected Leader question shape: ${JSON.stringify(lq)}`)
    need((qLeaderAsk.tries ?? 0) === 0, `Leader question must not count a try, got tries=${qLeaderAsk.tries}`)
    need(askMod.waitsForOwner(qLeaderAsk) && statusMod.needsYou(qLeaderAsk), "Quest with open Leader question must wait for owner.")
    const lSay = statusMod.say(qLeaderAsk, c.tasks(q.id))
    need(lSay.now === "The Leader asks you something." && lSay.group === "you" && lSay.needs, `Unexpected Leader status: ${JSON.stringify(lSay)}`)
    const lGuest = statusMod.say(qLeaderAsk, c.tasks(q.id), { guest: true })
    need(lGuest.you.includes("owner") && !lGuest.needs && lGuest.group === "you", `Unexpected guest status: ${JSON.stringify(lGuest)}`)
    const lMsg = c.store.get("message", `ask-${lq.id}`)
    need(lMsg && lMsg.asks === true && lMsg.quest === q.id && lMsg.question === lq.id, `Missing Leader question chat message: ${JSON.stringify(lMsg)}`)
    need(lMsg.text.includes(`Quest ${q.n}:`) && lMsg.text.includes("Question flow") && lMsg.text.includes("Should we use format A or format B?") && lMsg.text.includes("Format B"),
      `Leader question message missing expected fields:\n${lMsg.text}`)
    need(!/t3 code|t3:\/\/|https?:\/\/|\bthread\b/i.test(lMsg.text), `Question message must not contain links, T3 Code, or thread:\n${lMsg.text}`)
    need(!serversMod.running().some(r => r.thread === leaderThread), "Open Leader question run must take no server room.")
    const lAns = askMod.answerQuestion(q.id, lq.id, "Use Format B please", "owner")
    need(lAns.ok, `Leader answer failed: ${JSON.stringify(lAns)}`)

    // 2. Builder 1 asks a 2-part question while Builder 2 keeps going and finishes!
    const qB1Ask = await c.waitFor(q.id, x =>
      (x.questions ?? []).some(k => k.who === "task" && k.task === 1 && k.state === "open")
      && c.tasks(q.id).some(t => t.n === 2 && t.state === "done"),
    60_000)
    need(b2FinishedBeforeB1Answered, "Task 2 must continue and finish while Task 1 waits on a question.")
    const b1q = qB1Ask.questions!.find(k => k.who === "task" && k.task === 1)!
    need(b1q.parts.length === 2 && b1q.about === "delete", `Expected 2-part delete question: ${JSON.stringify(b1q)}`)
    const t1Before = c.tasks(q.id).find(t => t.n === 1)!
    need(t1Before.tries === 1 && t1Before.state === "running", `Task 1 tries must stay 1 while asking: ${JSON.stringify(t1Before)}`)
    need(!serversMod.running().some(r => r.thread === b1Thread), "Open builder question run must take no server room.")
    need(askMod.onlyQuestions(qB1Ask, c.tasks(q.id)), "Quest with only Task 1 question left must report onlyQuestions=true.")

    // Overlapping quest must NOT be held back when Quest 1 has only questions left!
    const qOverlap = c.post(p, { title: "Overlapping quest", goal: "Write other.txt while Q1 waits on question" })
    const overlapDone = await c.waitFor(qOverlap.id, x => x.state === "delivered", 60_000)
    need(!overlapDone.behind?.length, `Overlapping quest must not be blocked behind question-only quest: ${JSON.stringify(overlapDone.behind)}`)

    b1Answered = true
    const b1Ans = askMod.answerQuestion(q.id, b1q.id, "Keep it, and use v2.", "owner")
    need(b1Ans.ok, `Builder 1 answer failed: ${JSON.stringify(b1Ans)}`)

    // 3. Judge asks a question.
    const qJudgeAsk = await c.waitFor(q.id, x => (x.questions ?? []).some(k => k.who === "judge" && k.state === "open"), 120_000)
    const jq = qJudgeAsk.questions!.find(k => k.who === "judge")!
    need((qJudgeAsk.tries ?? 0) === 0, `Judge question must not increment tries: ${qJudgeAsk.tries}`)
    need(statusMod.say(qJudgeAsk, c.tasks(q.id)).now === "The Angel asks you something.", `Unexpected judge say: ${JSON.stringify(statusMod.say(qJudgeAsk, c.tasks(q.id)))}`)
    need(judgePrompt1.includes("Questions already answered:") && judgePrompt1.includes("Keep it, and use v2."),
      `Judge prompt must include earlier answered questions:\n${judgePrompt1}`)
    need(askMod.answerQuestion(q.id, jq.id, "Ship it now", "owner").ok, "Judge answer failed.")

    const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned, 120_000)
    need(leaderAnswerMsg === "Use Format B please", `Leader must get exact words, got: ${JSON.stringify(leaderAnswerMsg)}`)
    need(b1AnswerMsg.includes("Delete the legacy file?") && b1AnswerMsg.includes("Which header should one.txt use?") && b1AnswerMsg.includes("Keep it, and use v2."),
      `Multi-part answer must include each question and exact words:\n${b1AnswerMsg}`)
    need(judgeAnswerMsg === "Ship it now", `Judge must get exact words, got: ${JSON.stringify(judgeAnswerMsg)}`)
    need(c.tasks(q.id).find(t => t.n === 1)?.tries === 1, "Task 1 tries must remain 1 through builder question.")
    need((done.questions ?? []).length === 3 && (done.questions ?? []).every(k => k.state === "answered" && k.sent === true),
      `Expected all 3 questions answered and sent: ${JSON.stringify(done.questions)}`)
    need((done.events ?? []).filter(e => e.what === "asks").length === 3 && (done.events ?? []).filter(e => e.what === "answered").length === 3,
      "Expected 3 asks and 3 answered events.")
    assertPartsAddUp(done, c.tasks(q.id))
    need(c.mainFile(p, "one.txt") === "v2\n" && c.mainFile(p, "two.txt") === "two\n", "Both files must land on main.")
  })

  await scenario("agent question: restart while open and crash between saves", async c => {
    await agentQuestion()
    const { root, readFakeThread } = t.rig
    const p = c.project({ push: "alone" })
    let bThread = "", answerReceived = "", answerCount = 0
    c.agent(byRole({
      leader: json({
        summary: "Write restart-open.txt.",
        hard: 1,
        tasks: [{ n: 1, title: "Write file", brief: "Create restart-open.txt", role: "builder", done_means: "restart-open.txt exists", files: ["restart-open.txt"], after: [] }],
        tests: ["restart-open.txt exists"],
        ask: false,
      }),
      builder: t => {
        if (t.turn === 1) {
          bThread = t.thread
          return json({ ask: [{ question: "What text goes into restart-open.txt?", choices: ["alpha", "beta"] }], about: "other" })
        }
        answerCount++
        answerReceived = t.message
        t.write("restart-open.txt", `${t.message}\n`)
        t.ship("Write restart-open.txt")
        return json({ done: true, summary: "Wrote file", checks: [{ what: "cat", passed: true, saw: t.message }] })
      },
      check: passCheck,
      judge: json({ passed: true, evidence: ["ok"], problems: [] }),
    }))

    const q = c.post(p, { title: "Restart while open", goal: "restart-open.txt exists" })
    const qOpen = await c.waitFor(q.id, x => (x.questions ?? []).some(k => k.state === "open"), 60_000)
    const question = qOpen.questions![0]!
    // Simulate a crash right between saving q.questions and saving ask-${question.id}.
    c.store.remove("message", `ask-${question.id}`)
    need(!c.store.get("message", `ask-${question.id}`), "Message must be removed before simulated crash.")

    const childScript = `${root}/restart-q-open.ts`
    writeFileSync(childScript, `import * as store from ${JSON.stringify(join(import.meta.dir, "../../src/store.ts"))}
import * as quests from ${JSON.stringify(join(import.meta.dir, "../../src/quests.ts"))}
import * as ask from ${JSON.stringify(join(import.meta.dir, "../../src/ask.ts"))}
const freshLoad = () => ({ at: Date.now(), online: true, cores: 8, load1: 0.2, freeGb: 16, totalGb: 32, diskGb: 100 })
const syncLoads = () => { for (const s of store.all("server")) store.show("server", { ...s, load: freshLoad() }) }
syncLoads()
quests.tick()
const msg = store.get("message", ${JSON.stringify(`ask-${question.id}`)})
if (!msg || !msg.asks || msg.question !== ${JSON.stringify(question.id)}) throw new Error("Missing recreated ask message after restart: " + JSON.stringify(msg))
const res = ask.answerQuestion(${JSON.stringify(q.id)}, ${JSON.stringify(question.id)}, "beta-after-restart", "owner")
if (!res.ok) throw new Error("Answer failed after restart: " + JSON.stringify(res))
for (const end = Date.now() + 120_000; Date.now() < end;) {
  syncLoads()
  quests.tick()
  const cur = store.get("quest", ${JSON.stringify(q.id)})
  if (cur?.state === "delivered" && cur.cleaned) process.exit(0)
  await Bun.sleep(40)
}
throw new Error("Quest did not deliver after restart: " + JSON.stringify(store.get("quest", ${JSON.stringify(q.id)})))
`)
    const proc = Bun.spawn([process.execPath, childScript], { env: { ...process.env }, stdout: "pipe", stderr: "pipe" })
    const [exitCode, stdoutText, stderrText] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()])
    c.store.show("quest", { ...qOpen, state: "delivered", ended: Date.now(), closed: true, cleaned: true })
    need(exitCode === 0, `Restart-while-open child failed: ${stderrText || stdoutText}`)
    need(answerCount === 1 && answerReceived === "beta-after-restart", `Expected exact answer once in same thread, got count=${answerCount} text=${JSON.stringify(answerReceived)}`)
    need(readFakeThread(bThread)?.runCount === 2, "Answer must continue in same thread.")
    need(c.mainFile(p, "restart-open.txt") === "beta-after-restart\n", "File must contain exact answer.")
  })

  await scenario("agent question: restart between storing and sending, and paused quest", async c => {
    const askMod = await agentQuestion()
    const { root, readFakeThread } = t.rig
    // Part A: restart between storing the answer and sending it (sent is still unset).
    {
      const p = c.project({ push: "alone" })
      let bThread = "", sendCount = 0, received = ""
      c.agent(byRole({
        leader: json({
          summary: "Write between.txt.",
          hard: 1,
          tasks: [{ n: 1, title: "Write between", brief: "Create between.txt", role: "builder", done_means: "between.txt exists", files: ["between.txt"], after: [] }],
          tests: ["between.txt exists"],
          ask: false,
        }),
        builder: t => {
          if (t.turn === 1) {
            bThread = t.thread
            return json({ ask: [{ question: "Which mode?", choices: ["fast", "safe"] }], about: "other" })
          }
          sendCount++
          received = t.message
          t.write("between.txt", `${t.message}\n`)
          t.ship("Write between.txt")
          return json({ done: true, summary: "Wrote between.txt", checks: [{ what: "cat", passed: true, saw: t.message }] })
        },
        check: passCheck,
        judge: json({ passed: true, evidence: ["ok"], problems: [] }),
      }))

      const q = c.post(p, { title: "Restart between store and send", goal: "between.txt exists" })
      const qOpen = await c.waitFor(q.id, x => (x.questions ?? []).some(k => k.state === "open"), 60_000)
      const question = qOpen.questions![0]!
      // Persist the stored answer WITHOUT sending it (simulating crash right between store and send).
      c.store.save("quest", {
        ...qOpen,
        questions: [{ ...question, state: "answered", answer: "safe-mode", by: "owner", ended: Date.now() }],
      })

      const childScript = `${root}/restart-q-between.ts`
      writeFileSync(childScript, `import * as store from ${JSON.stringify(join(import.meta.dir, "../../src/store.ts"))}
import * as quests from ${JSON.stringify(join(import.meta.dir, "../../src/quests.ts"))}
const freshLoad = () => ({ at: Date.now(), online: true, cores: 8, load1: 0.2, freeGb: 16, totalGb: 32, diskGb: 100 })
const syncLoads = () => { for (const s of store.all("server")) store.show("server", { ...s, load: freshLoad() }) }
syncLoads()
for (const end = Date.now() + 120_000; Date.now() < end;) {
  syncLoads()
  quests.tick()
  const cur = store.get("quest", ${JSON.stringify(q.id)})
  if (cur?.state === "delivered" && cur.cleaned) {
    const q0 = cur.questions?.[0]
    if (!q0?.sent) throw new Error("Expected question marked sent=true after restart")
    process.exit(0)
  }
  await Bun.sleep(40)
}
throw new Error("Quest did not deliver after restart between store and send: " + JSON.stringify(store.get("quest", ${JSON.stringify(q.id)})))
`)
      const proc = Bun.spawn([process.execPath, childScript], { env: { ...process.env }, stdout: "pipe", stderr: "pipe" })
      const [exitCode, stdoutText, stderrText] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()])
      c.store.show("quest", { ...qOpen, state: "delivered", ended: Date.now(), closed: true, cleaned: true })
      need(exitCode === 0, `Restart-between child failed: ${stderrText || stdoutText}`)
      need(sendCount === 1 && received === "safe-mode", `Expected unsent answer delivered once, got count=${sendCount} text=${JSON.stringify(received)}`)
      need(readFakeThread(bThread)?.runCount === 2, "Must resume same thread.")
      need(c.mainFile(p, "between.txt") === "safe-mode\n", "between.txt must have safe-mode.")
    }

    // Part B: paused quest stores the answer and sends it only after resume.
    {
      const p = c.project({ push: "alone" })
      let sendCount = 0
      c.agent(byRole({
        leader: json({
          summary: "Write paused.txt.",
          hard: 1,
          tasks: [{ n: 1, title: "Write paused", brief: "Create paused.txt", role: "builder", done_means: "paused.txt exists", files: ["paused.txt"], after: [] }],
          tests: ["paused.txt exists"],
          ask: false,
        }),
        builder: t => {
          if (t.turn === 1) return json({ ask: [{ question: "Continue after pause?", choices: ["Yes"] }], about: "other" })
          sendCount++
          t.write("paused.txt", `${t.message}\n`)
          t.ship("Write paused.txt")
          return json({ done: true, summary: "Wrote paused.txt", checks: [{ what: "cat", passed: true, saw: t.message }] })
        },
        check: passCheck,
        judge: json({ passed: true, evidence: ["ok"], problems: [] }),
      }))

      const q = c.post(p, { title: "Paused answer", goal: "paused.txt exists" })
      const qOpen = await c.waitFor(q.id, x => (x.questions ?? []).some(k => k.state === "open"), 60_000)
      const question = qOpen.questions![0]!
      c.act(qOpen, "pause")
      const res = askMod.answerQuestion(q.id, question.id, "Yes after resume", "owner")
      need(res.ok, `Answer while paused must succeed: ${JSON.stringify(res)}`)
      // Run several ticks while paused: answer must stay stored and NOT sent yet.
      for (let i = 0; i < 6; i++) { quests.tick(); await Bun.sleep(50) }
      const pausedQ = c.store.get("quest", q.id)!
      const getSendCount = () => sendCount
      need(getSendCount() === 0 && pausedQ.questions![0]!.state === "answered" && !pausedQ.questions![0]!.sent,
        `Paused quest must hold answer until resume: sendCount=${getSendCount()} q=${JSON.stringify(pausedQ.questions![0])}`)
      c.act(pausedQ, "resume")
      const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned, 120_000)
      need(getSendCount() === 1 && done.questions![0]!.sent === true, `Expected answer sent once after resume, sendCount=${getSendCount()}`)
      need(c.mainFile(p, "paused.txt") === "Yes after resume\n", "paused.txt must match answer.")
    }
  })

  await scenario("agent question: double answer, late answer, secret question, and words added while open", async c => {
    const askMod = await agentQuestion()
    const p = c.project({ push: "alone" })
    let builderTurns = 0, builderMsg2 = ""
    c.agent(byRole({
      leader: json({
        summary: "Write secret-test.txt.",
        hard: 1,
        tasks: [{ n: 1, title: "Write secret test", brief: "Create secret-test.txt", role: "builder", done_means: "secret-test.txt exists", files: ["secret-test.txt"], after: [] }],
        tests: ["secret-test.txt exists"],
        ask: false,
      }),
      builder: t => {
        builderTurns++
        if (t.turn === 1) {
          return json({
            ask: [{ question: "Please share the production API key for the service.", choices: ["Paste key", "Skip"] }],
            about: "keys",
          })
        }
        builderMsg2 = t.message
        t.write("secret-test.txt", "done\n")
        t.ship("Write secret-test.txt")
        return json({ done: true, summary: "Done", checks: [{ what: "cat", passed: true, saw: "done" }] })
      },
      check: passCheck,
      judge: json({ passed: true, evidence: ["ok"], problems: [] }),
    }))

    const q = c.post(p, { title: "Secret and steer", goal: "secret-test.txt exists" })
    const qOpen = await c.waitFor(q.id, x => (x.questions ?? []).some(k => k.state === "open"), 60_000)
    const question = qOpen.questions![0]!
    need(question.secret === true && question.about === "keys", `Expected secret=true: ${JSON.stringify(question)}`)
    need(JSON.stringify(question.parts[0]!.choices) === JSON.stringify(["It is in the settings now", "Go on without it"]),
      `Secret question must have only the two fixed choices: ${JSON.stringify(question.parts)}`)
    const msg = c.store.get("message", `ask-${question.id}`)!
    need(msg.text.includes("Ichor's settings"), `Secret question message must mention Ichor's settings:\n${msg.text}`)

    // God cannot auto-answer risky/secret question.
    const godTry = askMod.answerQuestion(q.id, question.id, "Go on without it", "god", "guessed")
    need(!godTry.ok && !!godTry.why, `God must be refused on secret/risky question: ${JSON.stringify(godTry)}`)

    // Words added while open must NOT be sent directly into the thread yet (intoThread must defer them).
    const getBuilderTurns = () => builderTurns
    quests.add(qOpen, "Also make sure UTF-8 is preserved.")
    for (let i = 0; i < 6; i++) { quests.tick(); await Bun.sleep(40) }
    need(getBuilderTurns() === 1, `intoThread must never write directly into a thread with an open question, turns=${getBuilderTurns()}`)

    // Answering with a secret value must be refused and never stored!
    const secretReply = askMod.answerQuestion(q.id, question.id, "Here is api_key=sk_live_1234567890abcdef123456", "owner")
    need(!secretReply.ok && secretReply.why?.includes("settings"), `Secret reply must be refused: ${JSON.stringify(secretReply)}`)
    const stillOpen = c.store.get("quest", q.id)!.questions![0]!
    need(stillOpen.state === "open" && !stillOpen.answer, `Refused secret must never be stored: ${JSON.stringify(stillOpen)}`)

    // Valid answer succeeds.
    const ok1 = askMod.answerQuestion(q.id, question.id, "It is in the settings now", "owner")
    need(ok1.ok, `Valid answer must succeed: ${JSON.stringify(ok1)}`)

    // Double answer changes nothing and returns why.
    const dup = askMod.answerQuestion(q.id, question.id, "Go on without it", "owner")
    need(!dup.ok && !!dup.why, `Double answer must fail with why: ${JSON.stringify(dup)}`)
    need(c.store.get("quest", q.id)!.questions![0]!.answer === "It is in the settings now", "Double answer must not overwrite stored answer.")

    const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned, 120_000)
    need(getBuilderTurns() === 2, `Expected exactly 2 builder turns, got ${getBuilderTurns()}`)
    need(builderMsg2.includes("It is in the settings now") && builderMsg2.includes("Also make sure UTF-8 is preserved."),
      `Added words must travel along with the answer:\n${builderMsg2}`)

    // Late answer on delivered quest changes nothing and returns why.
    const late = askMod.answerQuestion(done.id, question.id, "Too late", "owner")
    need(!late.ok && !!late.why, `Late answer must fail with why: ${JSON.stringify(late)}`)
  })

  await scenario("agent question: tool question redirected to text, asked twice, and two questions at once", async c => {
    const askMod = await agentQuestion()
    const { readFakeThread } = t.rig
    // Part A: tool question redirected once -> agent replies with JSON ask -> answered in same thread.
    {
      const p = c.project({ push: "alone" })
      let bThread = "", sawRedirect = false, sawAnswer = ""
      c.agent(byRole({
        leader: json({
          summary: "Tool redirect test.",
          hard: 1,
          tasks: [{ n: 1, title: "Tool task", brief: "Write tool-a.txt", role: "builder", done_means: "tool-a.txt exists", files: ["tool-a.txt"], after: [] }],
          tests: ["tool-a.txt exists"],
          ask: false,
        }),
        builder: t => {
          if (t.turn === 1) {
            bThread = t.thread
            return { status: "running", pendingRequestCount: 1, pendingQuestionCount: 1 }
          }
          if (t.turn === 2) {
            sawRedirect = t.message.includes("Ichor cannot read questions of this tool")
            return json({ ask: [{ question: "Which colors for tool-a?", choices: ["red", "blue", "green"], multi: true }], about: "other" })
          }
          sawAnswer = t.message
          t.write("tool-a.txt", `${t.message}\n`)
          t.ship("Write tool-a.txt")
          return json({ done: true, summary: "Wrote tool-a.txt", checks: [{ what: "cat", passed: true, saw: t.message }] })
        },
        check: passCheck,
        judge: json({ passed: true, evidence: ["ok"], problems: [] }),
      }))

      const q = c.post(p, { title: "Tool redirect", goal: "tool-a.txt exists" })
      const qOpen = await c.waitFor(q.id, x => (x.questions ?? []).some(k => k.state === "open"), 120_000)
      const question = qOpen.questions![0]!
      need(sawRedirect, `Expected a text redirect for a tool question without IDs, got ${question.kind} without a redirect.`)
      need(question.kind === "asked" && question.parts[0]!.text === "Which colors for tool-a?" && question.parts[0]!.multi === true,
        `Redirected tool question must become a normal asked question with multi=true: ${JSON.stringify(question)}`)
      const message = c.store.get("message", `ask-${question.id}`)
      need(statusMod.needsYou(qOpen) && message?.from === "god" && message.asks && message.quest === q.id && message.question === question.id,
        "The redirected question must appear in Needs you and the God's conversation before the owner answers.")
      need(readFakeThread(bThread)?.runCount === 1, `Answering tool question with redirect must keep runCount=1, got ${readFakeThread(bThread)?.runCount}`)
      need(askMod.answerQuestion(q.id, question.id, "blue, green, and gold", "owner").ok, "Answer to redirected question failed.")
      const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned, 120_000)
      need(sawAnswer === "blue, green, and gold" && c.tasks(done.id)[0]!.tries === 1 && c.mainFile(p, "tool-a.txt") === "blue, green, and gold\n",
        `Redirected question must finish in same thread with tries=1: sawAnswer=${sawAnswer}`)
    }

    // Part B: tool question asked twice -> kind "unread", Try again starts new thread without counting a try.
    {
      const p = c.project({ push: "alone" })
      let firstThread = "", secondThread = ""
      c.agent(byRole({
        leader: json({
          summary: "Tool twice test.",
          hard: 1,
          tasks: [{ n: 1, title: "Tool twice", brief: "Write tool-b.txt", role: "builder", done_means: "tool-b.txt exists", files: ["tool-b.txt"], after: [] }],
          tests: ["tool-b.txt exists"],
          ask: false,
        }),
        builder: t => {
          if (!firstThread) {
            firstThread = t.thread
            return { status: "running", pendingRequestCount: 1, pendingQuestionRequestIds: ["req-1"] }
          }
          if (t.thread === firstThread && t.turn === 2) {
            return { status: "running", pendingRequestCount: 1, pendingQuestionRequestIds: ["req-2"] }
          }
          if (t.thread === firstThread) return "Stopped."
          secondThread = t.thread
          t.write("tool-b.txt", "retried\n")
          t.ship("Write tool-b.txt")
          return json({ done: true, summary: "Wrote tool-b.txt", checks: [{ what: "cat", passed: true, saw: "retried" }] })
        },
        check: passCheck,
        judge: json({ passed: true, evidence: ["ok"], problems: [] }),
      }))

      const q = c.post(p, { title: "Tool twice", goal: "tool-b.txt exists" })
      const qOpen = await c.waitFor(q.id, x => (x.questions ?? []).some(k => k.state === "open"), 120_000)
      const question = qOpen.questions![0]!
      need(question.kind === "unread" && JSON.stringify(question.parts[0]!.choices) === JSON.stringify(["Try again"]),
        `Second tool question must become unread with Try again: ${JSON.stringify(question)}`)
      const msg = c.store.get("message", `ask-${question.id}`)!
      need(!/t3 code|t3:\/\/|https?:\/\/|\bthread\b/i.test(msg.text) && /cannot read/i.test(msg.text) && /try again/i.test(msg.text),
        `Unread message must be plain without links/T3 Code/thread:\n${msg.text}`)
      need(askMod.answerQuestion(q.id, question.id, "Try again", "owner").ok, "Try again answer failed.")
      const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned, 120_000)
      need(secondThread && secondThread !== firstThread, "Try again must start a new thread.")
      need(c.tasks(done.id)[0]!.tries === 1, `Try again must count no try, got tries=${c.tasks(done.id)[0]!.tries}`)
      need(c.mainFile(p, "tool-b.txt") === "retried\n", "tool-b.txt must land on main.")
    }

    // Part C: two tool questions at once -> t3 send refused -> kind "unread" -> Try again delivers.
    {
      const p = c.project({ push: "alone" })
      let firstThread = ""
      c.agent(byRole({
        leader: json({
          summary: "Two tool questions.",
          hard: 1,
          tasks: [{ n: 1, title: "Two tool", brief: "Write tool-c.txt", role: "builder", done_means: "tool-c.txt exists", files: ["tool-c.txt"], after: [] }],
          tests: ["tool-c.txt exists"],
          ask: false,
        }),
        builder: t => {
          if (!firstThread) {
            firstThread = t.thread
            return { status: "running", pendingRequestCount: 2, pendingQuestionRequestIds: ["q-1", "q-2"] }
          }
          t.write("tool-c.txt", "two-q\n")
          t.ship("Write tool-c.txt")
          return json({ done: true, summary: "Wrote tool-c.txt", checks: [{ what: "cat", passed: true, saw: "two-q" }] })
        },
        check: passCheck,
        judge: json({ passed: true, evidence: ["ok"], problems: [] }),
      }))

      const q = c.post(p, { title: "Two tool questions", goal: "tool-c.txt exists" })
      const qOpen = await c.waitFor(q.id, x => (x.questions ?? []).some(k => k.state === "open"), 120_000)
      const question = qOpen.questions![0]!
      need(question.kind === "unread", `Two tool questions must become unread: ${JSON.stringify(question)}`)
      need(question.parts[0]!.text.includes("2 questions that Ichor cannot read"),
        `Unread two-question message must state 2 questions cannot be read: ${question.parts[0]!.text}`)
      need(askMod.answerQuestion(q.id, question.id, "Try again", "owner").ok, "Try again failed.")
      const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.closed && !!x.cleanup, 120_000)
      const leftoverThreads = (done.cleanup?.left ?? []).flatMap(l => l.kind === "thread" ? [l.thread] : [])
      need(leftoverThreads.length === 1 && leftoverThreads[0] === firstThread,
        `Cleanup must record only the unsettled two-question thread ${firstThread}: ${JSON.stringify(done.cleanup)}`)
      need(c.tasks(done.id)[0]!.tries === 1 && c.mainFile(p, "tool-c.txt") === "two-q\n", "Two-question Try again must deliver with tries=1.")
    }

    // Part D: multi-question tool request exposed via pendingRequests (5 questions, 7 choices on Q1, CLI refuses 1-text send)
    // recovers all parts & choices as kind "asked", then restarts builder without counting a try with Questions already answered.
    {
      const p = c.project({ push: "alone" })
      let firstThread = "", secondPrompt = ""
      c.agent(byRole({
        leader: json({
          summary: "Exposed multi-question tool recovery.",
          hard: 1,
          tasks: [{ n: 1, title: "Multi tool task", brief: "Write tool-d.txt", role: "builder", done_means: "tool-d.txt exists", files: ["tool-d.txt"], after: [] }],
          tests: ["tool-d.txt exists"],
          ask: false,
        }),
        builder: t => {
          if (!firstThread) {
            firstThread = t.thread
            return {
              status: "running",
              pendingRequestCount: 1,
              pendingQuestionCount: 5,
              pendingRequests: [{
                requestId: "req-multi-1",
                questions: [
                  { question: "Pick color?", options: [{ label: "A" }, { label: "B" }, { label: "C" }, { label: "D" }, { label: "E" }, { label: "F" }, { label: "G" }] },
                  { question: "Pick animals?", options: ["Otter", "Falcon", "Fox"], multiSelect: true },
                  { question: "Target port?", choices: ["3000", "8080"] },
                  { question: "Include docs?", choices: ["Yes", "No"] },
                  { question: "Extra note?" },
                ],
              }],
            }
          }
          secondPrompt = t.message
          t.write("tool-d.txt", "recovered-5\n")
          t.ship("Write tool-d.txt")
          return json({ done: true, summary: "Wrote tool-d.txt", checks: [{ what: "cat", passed: true, saw: "recovered-5" }] })
        },
        check: passCheck,
        judge: json({ passed: true, evidence: ["ok"], problems: [] }),
      }))

      const q = c.post(p, { title: "Exposed multi-question tool", goal: "tool-d.txt exists" })
      const qOpen = await c.waitFor(q.id, x => (x.questions ?? []).some(k => k.state === "open"), 120_000)
      const question = qOpen.questions![0]!
      need(question.kind === "asked", `Exposed multi-question tool request must recover as kind "asked", got ${JSON.stringify(question)}`)
      need(question.parts.length === 5, `All 5 questions must be preserved, got ${question.parts.length}`)
      need(question.parts[0]!.choices.length === 7 && question.parts[0]!.choices[6] === "G",
        `All 7 choices must be preserved, got ${JSON.stringify(question.parts[0]!.choices)}`)
      need(question.parts[1]!.multi === true, "multiSelect must be preserved as multi=true")
      need(question.parts[4]!.text === "Extra note?", "5th question must be preserved")
      const ownerReply = "1. G\n2. Otter, Falcon\n3. 8080\n4. Yes\n5. Keep short"
      need(askMod.answerQuestion(q.id, question.id, ownerReply, "owner").ok, "Owner answer to recovered multi-question failed.")
      const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.closed && !!x.cleanup, 120_000)
      const leftoverThreads = (done.cleanup?.left ?? []).flatMap(l => l.kind === "thread" ? [l.thread] : [])
      need(leftoverThreads.length === 1 && leftoverThreads[0] === firstThread,
        `Cleanup must record only the unsettled multi-question thread ${firstThread}: ${JSON.stringify(done.cleanup)}`)
      need(secondPrompt.includes("Questions already answered:") && secondPrompt.includes("Extra note?") && secondPrompt.includes("1. G"),
      `Restarted builder must receive all answered questions in prompt:\n${secondPrompt.slice(0, 600)}`)
      need(c.tasks(done.id)[0]!.tries === 1 && c.mainFile(p, "tool-d.txt") === "recovered-5\n",
        `Recovered multi-question tool must deliver on tries=1, got tries=${c.tasks(done.id)[0]!.tries}`)
    }

    // Part E: single request with 2 questions where pendingRequests is incomplete -> explicitly surfaces unread (no partial question).
    {
      const p = c.project({ push: "alone" })
      let firstThread = ""
      c.agent(byRole({
        leader: json({
          summary: "Incomplete multi-question tool.",
          hard: 1,
          tasks: [{ n: 1, title: "Incomplete tool", brief: "Write tool-e.txt", role: "builder", done_means: "tool-e.txt exists", files: ["tool-e.txt"], after: [] }],
          tests: ["tool-e.txt exists"],
          ask: false,
        }),
        builder: t => {
          if (!firstThread) {
            firstThread = t.thread
            return {
              status: "running",
              pendingRequestCount: 1,
              pendingQuestionRequestIds: ["req-inc-1"],
              pendingQuestionCount: 2,
              pendingRequests: [{ questions: [{ question: "Only first?" }, { question: "" }] }],
            }
          }
          t.write("tool-e.txt", "unread-fallback\n")
          t.ship("Write tool-e.txt")
          return json({ done: true, summary: "Wrote tool-e.txt", checks: [{ what: "cat", passed: true, saw: "unread-fallback" }] })
        },
        check: passCheck,
        judge: json({ passed: true, evidence: ["ok"], problems: [] }),
      }))

      const q = c.post(p, { title: "Incomplete multi-question tool", goal: "tool-e.txt exists" })
      const qOpen = await c.waitFor(q.id, x => (x.questions ?? []).some(k => k.state === "open"), 120_000)
      const question = qOpen.questions![0]!
      need(question.kind === "unread", `Incomplete multi-question request must surface unread, got ${JSON.stringify(question)}`)
      need(question.parts[0]!.text.includes("2 questions that Ichor cannot read"),
        `Incomplete multi-question unread text must mention 2 unreadable questions: ${question.parts[0]!.text}`)
      need(askMod.answerQuestion(q.id, question.id, "Try again", "owner").ok, "Try again failed.")
      const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.closed && !!x.cleanup, 120_000)
      const leftoverThreads = (done.cleanup?.left ?? []).flatMap(l => l.kind === "thread" ? [l.thread] : [])
      need(leftoverThreads.length === 1 && leftoverThreads[0] === firstThread,
        `Cleanup must record only the unsettled incomplete-question thread ${firstThread}: ${JSON.stringify(done.cleanup)}`)
      need(c.tasks(done.id)[0]!.tries === 1 && c.mainFile(p, "tool-e.txt") === "unread-fallback\n",
      "Incomplete multi-question Try again must deliver with tries=1.")
    }
  })
}
