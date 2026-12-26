import { apply, wish } from "../../src/god.ts"
import { needsYou } from "../../src/status.ts"
import { ownerAnswer } from "../owner-fixture.ts"
import { defaultModels } from "../trial-kit.ts"
import type { Trial } from "../trial.ts"

// Read saved work through the same public status API on both versions.
export async function loadAsk() {
  const question = {
    id: "saved", n: 1, who: "leader", thread: "saved", server: "alpha", at: Date.now(),
    parts: [{ text: "Which layout?", choices: ["List", "Grid"] }], kind: "asked", about: "other", state: "open",
  } satisfies import("../../src/types.ts").Question
  if (!needsYou({ state: "working", questions: [question] })) {
    throw new Error("The owner cannot see a stored question on a working quest")
  }
  return await import("../../src/ask.ts")
}

export default async (t: Trial) => {
  const need: Trial["need"] = t.need
  const { scenario, json, byRole } = t
  await scenario("owner answers: immediate publication even when the quest and memory agree", async c => {
    const text = "Always use JSON for CLI output."
    const p = c.project({ memory: [{ id: "format", text, from: "the owner", at: Date.now() }] })
    const note = c.store.save("message", { id: "original", project: p.id, text, from: "you", at: Date.now(), note: "done" })
    c.agent(byRole({
      leader: json({ ask: [{ question: "Which CLI output format?", choices: ["JSON", "Text"] }], about: "other" }),
      god: json({ settled: [{ question: "q1-1", text: "JSON", from: "quest", quote: text }] }),
    }))
    const q = c.post(p, { title: "CLI format", goal: text, words: [text], notes: [note.id] })
    const cur = await c.waitFor(q.id, x => !!x.questions?.length || x.state === "stuck" || x.state === "stopped" || x.state === "delivered")
    need(!!cur.questions?.length, "Expected an open agent question, got quest state " + cur.state)
    const item = cur.questions![0]!
    need(item.state === "open" && needsYou(cur) && !("hold" in item), "First read must already need the owner")
    const message = c.store.get("message", "ask-" + item.id)
    need(message?.asks && message.text.includes("JSON") && message.text.includes("Text"), "Missing choices at publication")
    need(!c.turns.some(x => x.title.includes("[SETTLE]")), "Unexpected automatic turn")
  })

  await scenario("owner answers: destructive, spending, live and ordinary choices go straight to the owner", async c => {
    const { answerQuestion, openQuestions, recordQuestion } = await loadAsk()
    const p = c.project()
    const at = Date.now()
    const q = c.store.save("quest", {
      id: "choices", n: 1, project: p.id, title: "Choices", goal: "Choose", state: "paused", round: 1, at,
    })
    for (const choice of ["Delete all saved backups", "Spend $50", "Deploy to production", "Blue", "Send archives to the void"]) {
      const run = { server: "alpha", thread: choice, link: "", model: defaultModels.leader, started: at }
      const { question } = recordQuestion(q, {
        who: "leader", kind: "asked", about: "other", run, parts: [{ text: "Which mode?", choices: ["Keep", choice] }],
      })
      need(c.store.get("message", "ask-" + question.id)?.text.includes(choice), "Missing choice " + choice)
      need(openQuestions(p.id).some(x => x.question.id === question.id), "Missing open question")
      const before = JSON.stringify(c.store.get("quest", q.id))
      need(!answerQuestion(q.id, question.id, choice, "god", "From your words: " + choice).ok, "God chose " + choice)
      need(JSON.stringify(c.store.get("quest", q.id)) === before, "Refusal changed the quest")
      need(ownerAnswer(q.id, question.id, choice, "owner").ok, "Owner could not choose " + choice)
    }
  })

  await scenario("owner answers: autonomous settled output is ignored even with an exact quote", async c => {
    const { recordQuestion } = await loadAsk()
    const p = c.project()
    const quote = "Always use blue for the background color."
    const q = c.post(p, { title: "Theme", goal: quote, words: [quote] })
    const run = { server: "alpha", thread: "leader", link: "", model: defaultModels.leader, started: Date.now() }
    const { question } = recordQuestion(q, {
      who: "leader", kind: "asked", about: "other", run, parts: [{ text: "Which color?", choices: ["Blue", "Gold"] }],
    })
    const m = wish(p, { text: "How is it going?" })
    const output = {
      reply: "Waiting.", notes: [{ id: m.id.slice(-6), became: "answer" }],
      settled: [{ question: "q1-1", text: "Blue", from: "quest", quote }],
    }
    apply(p, [m], output, { ...run, thread: "god", model: defaultModels.god })
    need(c.store.get("quest", q.id)?.questions?.[0]?.state === "open", "Autonomous output answered the question")
    need(!c.store.get("message", "settled-" + question.id), "Autonomous answer was announced")
  })

  await scenario("owner answers: repeated recording and publication create one message and one answer", async c => {
    const { answerQuestion, ensureOpenMessages, recordQuestion } = await loadAsk()
    const p = c.project()
    const q = c.store.save("quest", {
      id: "once", n: 1, project: p.id, title: "Once", goal: "Choose", state: "paused", round: 1, at: Date.now(),
    })
    const input: Parameters<typeof recordQuestion>[1] = {
      who: "leader", kind: "asked", about: "other",
      run: { server: "alpha", thread: "once", link: "", model: defaultModels.leader, started: Date.now() },
      parts: [{ text: "Which color?", choices: ["Blue", "Gold"] }],
    }
    const first = recordQuestion(q, input)
    need(!recordQuestion(q, input).created, "Same agent created a second question")
    ensureOpenMessages(first.quest)
    need(c.store.all("message").filter(m => m.question === first.question.id).length === 1, "Duplicate message")
    need(ownerAnswer(q.id, first.question.id, "Gold", "owner").ok, "First answer rejected")
    need(!ownerAnswer(q.id, first.question.id, "Blue", "owner").ok, "Double answer accepted")
    const saved = c.store.get("quest", q.id)!
    need(saved.questions?.[0]?.answer === "Gold" && saved.events?.filter(x => x.what === "answered").length === 1, "Answer overwritten")
  })
}
