/** Agents that ask, and what becomes of their question. */
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import * as store from "../../src/store.ts"
import * as god from "../../src/god.ts"
import * as prompts from "../../src/prompts.ts"
import * as quests from "../../src/quests.ts"
import * as t3 from "../../src/t3.ts"
import * as statusMod from "../../src/status.ts"
import { ownerAnswer } from "../owner-fixture.ts"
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
      need(ownerAnswer(q.id, question.id, "blue, green, and gold", "owner").ok, "Answer to redirected question failed.")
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
      need(ownerAnswer(q.id, question.id, "Try again", "owner").ok, "Try again answer failed.")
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
      need(ownerAnswer(q.id, question.id, "Try again", "owner").ok, "Try again failed.")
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
      need(ownerAnswer(q.id, question.id, ownerReply, "owner").ok, "Owner answer to recovered multi-question failed.")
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
      need(ownerAnswer(q.id, question.id, "Try again", "owner").ok, "Try again failed.")
      const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.closed && !!x.cleanup, 120_000)
      const leftoverThreads = (done.cleanup?.left ?? []).flatMap(l => l.kind === "thread" ? [l.thread] : [])
      need(leftoverThreads.length === 1 && leftoverThreads[0] === firstThread,
        `Cleanup must record only the unsettled incomplete-question thread ${firstThread}: ${JSON.stringify(done.cleanup)}`)
      need(c.tasks(done.id)[0]!.tries === 1 && c.mainFile(p, "tool-e.txt") === "unread-fallback\n",
      "Incomplete multi-question Try again must deliver with tries=1.")
    }
  })
}
