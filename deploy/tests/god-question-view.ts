import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { QuestionCardProps } from "../../src/web/game/question.tsx"
import type { Message, Quest, Question } from "../../src/types.ts"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { questionVersion } from "../../src/web/decisions.ts"
import { GodQuestionView, replyToGod } from "../../src/web/game/god-question.tsx"

const note: Message = {
  id: "god", project: "map", from: "god", asks: true, at: 1, text: "",
  answers: ["Export as Markdown", "Export as plain text"],
}
const view = (text: string, connected = true, answers = note.answers) => renderToStaticMarkup(createElement(GodQuestionView, {
  note: { ...note, text, answers }, connected, projects: [], quests: [], reply: replyToGod,
}))
const must = (ok: unknown, reason: string) => { if (!ok) throw new Error(reason) }

const safe = view("Both formats open in a text editor. Which export format?\nRecommended: Export as Markdown")
must(safe.includes('>Recommended</span>') && safe.includes("Which export format?"), "The marked choice and question must appear.")
must(/data-kind="you"[^>]*><span class="gk-btn-label"><span class="gask-recommended">Recommended<\/span>Export as Markdown</.test(safe), "Only the exact recommended choice receives emphasis.")
must(view("Which export format?", true, ["Export as Markdown (Recommended)", "Export as plain text"]).includes('>Recommended</span>Export as Markdown'), "Recognize a recommendation marked on the original option.")
must(!view("Should I buy a paid exporter?", true, ["Buy it (Recommended)", "Keep the current exporter"]).includes('>Recommended</span>'), "A suffix cannot recommend spending.")
must(!view("Approve the paid export?\nRecommended: Export as Markdown").includes('>Recommended</span>'), "Spending must be left to the owner.")
must(!view("Which export format?\nRecommended: Export as PDF").includes('>Recommended</span>'), "An unavailable choice cannot be recommended.")
must(!view("Please paste your API key.").includes("<textarea"), "Credential questions must go to Settings.")
must(view("Which export format?", false).includes("Your draft is kept"), "A disconnected question must explain its behavior.")
const optionsOnly: Message = {
  ...note, text: "Which edition?", answers: undefined,
  options: [{ label: "Short (Recommended)", detail: "Includes a summary" },
    { label: "Short", detail: "Headings only" }, { label: "Long" }],
}
function optionButtons(message: Message) {
  const markup = renderToStaticMarkup(createElement(GodQuestionView, {
    note: message, connected: true, projects: [], quests: [], reply: replyToGod,
  }))
  return [...markup.matchAll(/data-option-btn="([^"]+)"[^>]*>(.*?)<\/button>/gs)]
    .map(m => [m[1], m[2]] as const)
}
const editions = optionButtons(optionsOnly)
assert.deepEqual(editions.map(([label]) => label), ["Short (Recommended)", "Short", "Long"])
assert.match(editions[0]![1]!, /Includes a summary/)
assert.match(editions[1]![1]!, /Headings only/)
assert.doesNotMatch(editions[1]![1]!, /Recommended|Includes a summary/)
assert.deepEqual(optionButtons({ ...optionsOnly, answers: ["Long"] }).map(([label]) => label), ["Long"])
assert.deepEqual(optionButtons({ ...optionsOnly, answers: [] }), [])
assert.deepEqual(optionButtons({ ...optionsOnly, text: "Should I buy a paid exporter?" }), [])
assert.deepEqual(optionButtons({ ...optionsOnly, options: [{ label: "Yes" }, { label: "No" }] }), [])
console.log("God questions render the recommended choice, preserve exact answers and protect credentials and spending decisions.")

const home = mkdtempSync("/tmp/ichor-written-god-")
process.env.ICHOR_HOME = home
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
process.env.ICHOR_TEST = "1"
try {
  const { get, openStore, save } = await import("../../src/store.ts")
  const { apply, wish } = await import("../../src/god.ts")
  await openStore()
  const p = save("project", {
    id: "forge", name: "Forge", url: "https://example.invalid/f.git", branch: "main",
    rule: "any", servers: [], push: "ask",
    models: { god: "", leader: "a/b", party: "a/b", judge: "a/b", helper: "a/b" },
  })
  const me = save("user", { id: "owner", name: "Owner", role: "owner", email: "owner@example.invalid", at: 1 })
  const q = save("quest", { id: "export", n: 1, project: p.id, state: "working", title: "Export",
    goal: "Export notes", at: 1, round: 1, events: [] } as Quest)
  let started = Date.now()
  function ask(reply: string, answers: unknown, asks = true, questChat?: string) {
    const input = wish(p, { text: "Discuss the export format", by: me.id, questChat })
    const run = { server: "s1", thread: "t1", link: "", model: "a/b", started: started++ }
    apply(p, [input], { reply, asks, answers, notes: [{ id: input.id.slice(-6), became: "answer" }] }, run)
    const saved = get("message", `reply-${input.id}-${run.started}`)
    assert.ok(saved)
    return saved
  }

  const text = "Which format fits these notes?"
  const suggestion = { text: "Use Markdown.", why: "It keeps the headings." }
  const written = ask(text, [suggestion])
  assert.deepEqual(written.suggestion, suggestion)
  assert.equal(written.answers, undefined)
  const render = (note: Message) => renderToStaticMarkup(createElement(GodQuestionView, {
    note, connected: true, projects: [p], quests: [q], reply: replyToGod,
  }))
  const html = render(written)
  for (const phrase of [suggestion.text, suggestion.why, "Use suggestion", "<textarea"]) assert.ok(html.includes(phrase), phrase)
  const marked = ask(text + "\nRecommended: Use Markdown.", undefined)
  assert.deepEqual(marked.suggestion, { text: "Use Markdown." })
  assert.ok(render(marked).includes("Use suggestion"))
  assert.ok(!render(marked).includes("Recommended: Use Markdown."))
  assert.equal(ask(text + "\nRecommended: me@example.invalid", undefined).suggestion, undefined)
  assert.equal(ask(text + "\nRecommended: Use Markdown.", ["Yes", "No"]).suggestion, undefined)
  for (const question of ["Approve this?", "Spend $10?", "Delete the notes?", "Grant access?"]) {
    assert.equal(ask(question, [suggestion]).suggestion, undefined)
    assert.ok(!render({ ...written, text: question }).includes("Use suggestion"))
  }
  for (const answers of [suggestion, [suggestion, suggestion], [suggestion, "Markdown"], [{ text: "Delete everything." }]]) {
    assert.equal(ask(text, answers).suggestion, undefined)
  }
  assert.equal(ask(text, [suggestion], false).suggestion, undefined)
  const scoped = ask(text, [suggestion], true, q.id)
  assert.deepEqual(scoped.suggestion, suggestion)
  assert.equal(scoped.questChat, q.id)
  assert.equal(scoped.ownerOnly, true)
  const rewritten = ask("I changed the format.", [suggestion], true, q.id)
  assert.notEqual(rewritten.text, "I changed the format.")
  assert.equal(rewritten.suggestion, undefined)

  const choices = ["Markdown (Recommended)", "Plain  text"]
  const choice = ask(text, choices)
  assert.deepEqual(choice.answers, choices)
  assert.ok(!render({ ...choice, suggestion }).includes("Use suggestion"))
  assert.ok(render({ ...choice, suggestion }).includes("Edit recommended answer"))
  assert.ok(!render({ ...choice, suggestion }).includes(suggestion.why))
  assert.ok(!render({ ...choice, answers: ["Markdown", "Plain text"], suggestion }).includes("Edit recommended answer"))
  assert.ok(!render({ ...choice, answers: ["Markdown (Recommended)", "Markdown"] }).includes("Edit recommended answer"))
  assert.ok(!render({ ...choice, answers: ["Markdown (Recommended)", "Plain text [Recommended]"] }).includes("Edit recommended answer"))
  assert.ok(!render({ ...choice, answers: ["me@example.invalid (Recommended)", "Other"] }).includes("Edit recommended answer"))
  assert.ok(!render({ ...choice, text: "Grant access?" }).includes("Edit recommended answer"))
  const sent: string[] = []
  function answer(note: Message, value: string) {
    const card = GodQuestionView({ note, connected: true, projects: [p], quests: [q],
      reply: (_, original, _who, text) => { assert.equal(original, note); sent.push(text); return true } })
    const props = card.props as QuestionCardProps
    assert.equal(props.onAnswer(props.question.id, value), true)
  }
  answer(choice, "Markdown")
  answer(choice, "Plain  text")
  answer(written, "Use plain text, with headings.")
  assert.deepEqual(sent, [...choices, "Use plain text, with headings."])

  const { queuedReply, removeQueued } = await import("../../src/web/outbox.ts")
  const storage = Object.getOwnPropertyDescriptor(globalThis, "localStorage")
  const data = new Map<string, string>()
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => data.set(key, value),
    removeItem: (key: string) => data.delete(key),
  } })
  try {
    assert.equal(replyToGod(me.id, scoped, "God", "Use plain text."), true)
    const queued = queuedReply(me.id, p.id, scoped.id)
    assert.ok(queued)
    assert.equal(queued.chat, `quest-chat:${me.id}:${p.id}:${q.id}`)
    assert.deepEqual(queued.target, { project: p.id, questChat: q.id })
    assert.deepEqual(queued.re, { message: scoped.id, who: "God", text: "Question", question: questionVersion(scoped) })
    assert.equal(queued.text, "Use plain text.")
    assert.ok(!JSON.stringify(queued).includes(suggestion.why))
    removeQueued(queued.id)
  } finally {
    if (storage) Object.defineProperty(globalThis, "localStorage", storage)
    else Reflect.deleteProperty(globalThis, "localStorage")
  }

  const { replySuggestion } = await import("../../src/web/game/reply-suggestion.ts")
  const live = { project: [p], me, user: [me], quest: [q], message: [written, scoped] }
  const re = { message: written.id, who: "God", text }
  const target = { project: p.id }
  assert.deepEqual(replySuggestion(live, re, target)?.suggestion, suggestion)
  assert.equal(replySuggestion(live, { ...re, message: scoped.id }, target), undefined)
  assert.deepEqual(replySuggestion(live, { ...re, message: scoped.id }, { ...target, questChat: q.id })?.suggestion, suggestion)
  const restored = { ...re, text: "", question: questionVersion(written) }
  assert.deepEqual(replySuggestion(live, restored, target)?.suggestion, suggestion)
  assert.equal(replySuggestion({ ...live, message: [{ ...written, suggestion: { text: "Different." } }] }, restored, target), undefined)
  const original = replySuggestion(live, re, target)
  assert.ok(original)
  assert.equal(replySuggestion(live, { ...re, text: "An earlier question" }, target), undefined)
  assert.equal(replySuggestion(live, re, { project: "elsewhere" }), undefined)
  assert.equal(replySuggestion(live, re, { ...target, questChat: q.id }), undefined)
  assert.equal(replySuggestion(live, { ...re, message: scoped.id }, { ...target, questChat: "other" }), undefined)
  assert.equal(replySuggestion({ ...live, project: [{ ...p, archived: 1 }] }, re, target), undefined)
  assert.equal(replySuggestion({ ...live, me: { ...me, role: "member" } }, re, target), undefined)
  for (const multi of [false, true]) {
    const offered = { ...choice, multi, suggestion }
    const resolve = (m: Message) => replySuggestion({ ...live, message: [m] }, { ...re, message: m.id, text: m.text }, target)
    assert.deepEqual(resolve(offered)?.suggestion, { text: "Markdown" })
    assert.equal(resolve({ ...offered, text: "Who can edit this?" }), undefined)
    assert.equal(resolve({ ...offered, answers: ["Markdown", "Plain text"] }), undefined)
    assert.equal(resolve({ ...offered, answers: ["Markdown (Recommended)", "Markdown"] }), undefined)
    assert.equal(resolve({ ...offered, answers: ["me@example.invalid (Recommended)"] }), undefined)
  }
  for (const text of ["Approve this?", "Spend $10?", "Delete the notes?", "Grant access?"]) {
    assert.equal(replySuggestion({ ...live, message: [{ ...written, text }] }, { ...re, text }, target), undefined)
  }
  const revised = replySuggestion({ ...live, message: [{ ...written, suggestion: { text: "Use plain text." } }] }, re, target)
  assert.ok(revised)
  assert.notEqual(revised.identity, original.identity)
  const settled: Message = { id: "later", from: "you", project: p.id, by: me.id, text: "Plain text", at: written.at + 1 }
  assert.equal(replySuggestion({ ...live, message: [written, settled] }, re, target), undefined)
  assert.equal(replySuggestion({ ...live, message: [written, { ...settled, questChat: q.id }] }, re, target)?.identity, original.identity)
  const part = { text, choices: [], suggestion }
  const question: Question = { id: "format", kind: "asked", about: "other", state: "open", parts: [part],
    n: 1, at: 1, who: "leader", server: "s", thread: "t" }
  const linked = { ...written, suggestion: undefined, quest: q.id, question: question.id }
  const resolve = (item: Question) => replySuggestion({ ...live, message: [linked], quest: [{ ...q, questions: [item] }] }, re, target)
  assert.deepEqual(resolve(question)?.suggestion, suggestion)
  const { questionMessageText } = await import("../../src/ask.ts")
  const { QuestionCard } = await import("../../src/web/game/question.tsx")
  for (const multi of [true, false]) {
    const options = { ...question, parts: [{ text, choices: ["Outline", "Summary"], multi, recommended: "Summary" }] }
    const message = { ...linked, text: questionMessageText(q, options) }
    const offer = (m: Message, quest = q) => replySuggestion({ ...live, message: [m], quest: [{ ...quest, questions: [options] }] },
      { ...re, text: m.text }, target)
    assert.deepEqual(offer(message)?.suggestion, { text: "Summary" })
    assert.equal(offer({ ...message, text: message.text.replace("Outline", "Timeline") }), undefined)
    assert.equal(offer(message, { ...q, may: [] }), undefined)
    for (const item of [options, question]) {
      const scoped = renderToStaticMarkup(createElement(QuestionCard, {
        question: item, quest: { ...q, may: [] }, connected: true, onAnswer: () => true,
      }))
      assert.doesNotMatch(scoped, /Use suggestion|Edit recommended answer|It keeps the headings/)
    }
  }
  for (const risk of ["LGTM", "Use my backup codes", "Top up the account", "Give Sam write rights",
    "Clear saved data", "Skip TLS checks", "Pode compartilhar com todos"]) {
    assert.equal(ask(text, [{ text: risk }]).suggestion, undefined, risk)
    assert.equal(ask(text, [{ text: risk }], true, q.id).suggestion, undefined, risk)
    assert.ok(!render({ ...written, suggestion: { text: risk } }).includes("Use suggestion"), risk)
    assert.equal(replySuggestion({ ...live, message: [{ ...written, text: risk }] }, { ...re, text: risk }, target), undefined, risk)
    assert.equal(resolve({ ...question, parts: [{ ...part, suggestion: { text: risk } }] }), undefined, risk)
  }
  const flagged = { ...linked, secret: true }
  assert.equal(replySuggestion({ ...live, message: [flagged], quest: [{ ...q, questions: [question] }] }, re, target), undefined)
  assert.equal(replySuggestion({ ...live, message: [linked], quest: [{ ...q, questions: [question, question] }] }, re, target), undefined)
  const linkedReply = (line: string) => replySuggestion({ ...live, message: [{ ...linked, text: line }],
    quest: [{ ...q, questions: [question] }] }, { ...re, text: line }, target)
  assert.deepEqual(linkedReply("Quest 1: Notes — Leader asks:\n" + text)?.suggestion, suggestion)
  assert.equal(linkedReply("Grant editing access?\n" + text), undefined)
  assert.equal(linkedReply("A different question?"), undefined)
  assert.equal(resolve({ ...question, state: "answered" }), undefined)
  assert.equal(resolve({ ...question, parts: [part, part] }), undefined)
  assert.equal(resolve({ ...question, kind: "approval" }), undefined)
  assert.equal(resolve({ ...question, id: "replacement" }), undefined)
  assert.equal(resolve({ ...question, secret: true }), undefined)
  assert.equal(resolve({ ...question, parts: [{ ...part, choices }] }), undefined)
  for (const about of ["delete", "money", "keys", "live"] as const) {
    assert.equal(resolve({ ...question, about }), undefined)
  }
  const changed = resolve({ ...question, thread: "replacement" })
  assert.ok(changed)
  assert.notEqual(changed.identity, resolve(question)?.identity)
  console.log("Written God replies keep safe suggestions, exact choice labels, manual edits and the current question target.")
} finally {
  rmSync(home, { recursive: true, force: true })
}
