import { apply, wish } from "../../src/god.ts"
import { openNeeds } from "../../src/needs.ts"
import type { Question } from "../../src/types.ts"
import { need } from "../trial-root.ts"
import { scenario } from "../trial-kit.ts"

await scenario("owner answers: legacy holds cannot hide quoted choices from the owner", async c => {
  const p = c.project()
  const at = Date.now()
  const choices = ["Format entire drive", "Expire all backups now", "Factory reset", "Blue"]
  const words = choices.map(choice => "Always choose " + choice + ".")
  const questions = choices.map((choice, i) => ({
    id: "quoted-q" + (i + 1), n: i + 1, who: "task", task: i + 1, thread: "task-" + i, server: "alpha", at,
    parts: [{ text: "Which option for task " + (i + 1) + "?", choices: ["Keep", choice] }],
    kind: "asked", about: "other", state: "open", hold: at + 60_000,
  } satisfies Question & { hold: number }))
  const q = c.store.save("quest", {
    id: "quoted", n: 1, project: p.id, title: "Options", goal: "Choose", words, questions, state: "working", round: 1, at,
  })
  const pending = () => openNeeds({
    quests: [c.store.get("quest", q.id)!], messages: c.store.all("message"), projects: [p], users: [],
  }).filter(x => x.kind === "question" && x.project === p.id)

  // Exercise the stored quest before loading the answer API, which didn't exist on the original baseline.
  const initial = pending()
  need(initial.length === choices.length, `Expected ${choices.length} immediate owner notifications despite legacy holds, got ${initial.length}`)
  // A fresh chat clears its old prompts, but pending work still requires the owner's answer.
  const fresh = { ...p, fresh: [{ id: "restart", at: at + 1 }] }
  const afterRestart = openNeeds({
    quests: [q], projects: [fresh], users: [],
    messages: [{ id: "old-chat", project: p.id, at: at - 1, from: "god", asks: true, text: "Which option?" }],
  }).filter(x => x.kind === "question" && x.project === p.id)
  need(!afterRestart.some(x => x.message === "old-chat"), "A retired chat prompt returned alongside active agent questions")
  need(questions.every(question => afterRestart.some(x => x.key === q.id + ":question:" + question.id)),
    "Starting fresh hid a pending agent question")
  const waiting = openNeeds({
    quests: [{ ...q, events: [{ what: "waits", cause: "owner", why: "The disk is full.", at }] }],
    messages: [], projects: [p], users: [],
  })
  need(waiting.some(n => n.kind === "owner"), "Lost the disk space request")
  for (const question of initial) {
    need(waiting.filter(n => n.key === question.key).length === 1, "Owner wait hid or duplicated " + question.body)
  }
  const { ensureOpenMessages, answerQuestion } = await import("../../src/ask.ts")
  const { ownerAnswer } = await import("../owner-fixture.ts")
  ensureOpenMessages(q)
  ensureOpenMessages(q)
  const note = wish(p, { text: "How is it going?" })
  const output = {
    reply: "Waiting.", notes: [{ id: note.id.slice(-6), became: "answer" }],
    settled: choices.map((text, i) => ({ question: "q1-" + (i + 1), text, from: "quest", quote: words[i] })),
  }
  apply(p, [note], output, { server: "alpha", thread: "god", link: "", model: p.models.god, started: at })
  for (const [i, question] of questions.entries()) {
    const choice = choices[i]!
    const messages = c.store.all("message").filter(m => m.question === question.id)
    need(messages.length === 1 && messages[0]?.asks && messages[0].text.includes(choice), "Missing or duplicate message for " + choice)
    need(pending().filter(x => x.question === question.id && x.title.includes(question.parts[0]!.text) && x.body.includes(q.title)).length === 1, "Missing or duplicate notification for " + choice)
    need(!answerQuestion(q.id, question.id, choice, "god", words[i]).ok, "God chose " + choice)
    const item = c.store.get("quest", q.id)?.questions?.[i]
    need(item?.state === "open" && !item.answer && !item.sent, "Answer persisted or sent for " + choice)
    need(ownerAnswer(q.id, question.id, choice, "owner").ok, "Owner could not choose " + choice)
    const saved = c.store.get("quest", q.id)?.questions?.[i]
    need(saved?.by === "owner" && saved.answer === choice, "Owner answer lost for " + choice)
    need(pending().length === choices.length - i - 1, "Only the answered notification should clear")
  }
})
