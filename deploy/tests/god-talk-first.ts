/**
 * The God talks before it makes quests: an idea, a bare wish or a question gets feedback, a question or an answer in
 * chat, and the conversation goes on through the reply. Clear requests, a go, answers and routines are not held up.
 */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { Answer, Note } from "../../src/god/shared.ts"
import type { Run } from "../../src/types.ts"

const home = mkdtempSync("/tmp/ichor-talk-first-")
process.env.ICHOR_HOME = home
process.env.ICHOR_DEV = "1"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  const { all, get, save } = await import("../../src/store.ts")
  const { applyStep } = await import("../../src/god/apply.ts")
  const { buildTurn } = await import("../../src/god/prompt.ts")
  const { tag } = await import("../../src/god/shared.ts")
  const { talkKind } = await import("../../src/god/talk-first.ts")
  const { answer } = await import("../../src/t3.ts")
  const { reply: streamed } = await import("../../src/saying.ts")
  const prompts = await import("../../src/prompts.ts")
  const { BALANCED } = await import("../../src/model-sets.ts")

  // 1. What the words alone say.
  const kinds: Record<string, string[]> = {
    explore: ["What if we add a dark mode?", "I'm thinking about a weekly report", "Maybe we should rethink the inbox",
      "How could we make onboarding easier?", "Should we use a list or a gallery?", "Any ideas for the landing page?",
      "Should we add CSV, change the format or keep it?", "Help me decide what to build next", "E se a gente tivesse um modo offline?", "Estou pensando em mudar o painel"],
    inform: ["How does the queue work?", "Explain how the Angel reviews a quest", "Show me the plan as a diagram",
      "Can you explain the release steps?", "Why is quest 3 waiting?", "Give me three name ideas", "Compare SQLite and Postgres for us", "Como funciona a fila?",
      "Why is the worker offline on the build server?", "What is using the disk on the server?"],
    vague: ["Improve onboarding", "Please make the inbox better", "Build a dashboard", "I want an app", "Melhore o painel"],
    hold: ["Don't create a quest yet, I want your opinion on exports", "Let's plan the export before creating any quests", "Não crie quests ainda. Quero pensar no painel."],
    direct: ["Add CSV export to the audit log", "Can you fix the login button on Safari?", "The export button crashes on save", "When I save the form it crashes",
      "Improve the export so that it finishes under 5 seconds", "What if we add CSV? Just build it", "Create a quest for dark mode", "Go ahead", "Yes, do it as discussed",
      "I'm thinking about exports, add CSV to the audit log", "Every Monday at 9 check the backups", "Schedule a backup check every Monday at 9",
      "Remind me tomorrow at 9 to rotate the logs", "Restart the worker on the build server", "Move the runner to the spare server",
      "I approve the dark mode change, build it now", "Make this button larger", "What do you think of tabs? Fix the broken link too.",
      "Update quest 4 to cover Safari", "Fix the retry bug so that we don't create duplicate quests on retry", "Maybe a dark mode. You decide.", "Crie uma quest para o modo escuro", "Arrume o botão de login", "Redesign the invoice print view"],
  }
  for (const [kind, texts] of Object.entries(kinds)) for (const text of texts)
    assert.equal(talkKind(text) ?? "direct", kind, text)
  console.log("Kinds:", Object.entries(kinds).map(([k, t]) => `${k} ${t.length}`).join(", "))

  // 2. The real answer pipeline.
  save("user", { id: "owner", name: "Owner", role: "owner", email: "o@example.invalid", at: 1 })
  let count = 0
  const place = () => save("project", { id: `p${++count}`, name: `P${count}`, branch: "main", url: `https://example.invalid/${count}`,
    push: "ask", rule: "any", servers: [], models: BALANCED })
  let clock = Date.now() - 100_000
  const say = (p: { id: string }, text: string, more: Partial<Note> = {}) => save("message", { id: `note-${++count}-${"x".repeat(6 - String(count).length)}${count}`, project: p.id,
    from: "you", by: "owner", ownerOnly: true, note: "open", text, at: ++clock, ...more } as Note) as Note
  const start = (): Run => ({ started: ++clock, server: "local", thread: "t", link: "", model: "a/b" })
  const quests = (p: { id: string }) => all("quest").filter(q => q.project === p.id)
  const making = (m: Note, title: string, quote = m.text): Answer => ({ reply: `Started ${title}.`, asks: false,
    notes: [{ id: tag(m.id), became: "quest" }],
    coverage: { items: [{ key: "1", note: tag(m.id), quote }], complete: true, remaining: [] },
    quests: [{ title, goal: `${title}. Check it in the browser.`, notes: [tag(m.id)], items: ["1"] }] })
  const asking = (m: Note): Answer => ({ reply: "The empty state is the weak spot. Which part should change first?", asks: true,
    answers: ["Guided first project", "Shorter sign-up"], options: [{ label: "Guided first project", detail: "More work, clearer result" }, { label: "Shorter sign-up", detail: "Quick" }],
    notes: [{ id: tag(m.id), became: "answer" }] })

  // An idea and a bare wish: the quest is held, nothing is saved, and the question goes out in its place.
  for (const text of ["What if we made onboarding friendlier?", "Improve onboarding"]) {
    const p = place(), m = say(p, text), run = start()
    const first = applyStep(p, [m], making(m, "Friendlier onboarding"), run, true)
    assert.equal(first.follow?.kind, "near", text)
    assert.equal(quests(p).length, 0, "No quest before the conversation")
    assert.equal(get("message", m.id)?.note, "open")
    assert.equal(get("message", m.id)?.coverage, undefined, "A held answer leaves no inventory behind")
    assert.ok(!all("message").some(x => x.project === p.id && x.from === "god"), "The false “Started” is never shown")
    const then = applyStep(p, [m], asking(m), { ...run, turn: first.turn }, true)
    assert.equal(then.left.length, 0)
    assert.equal(quests(p).length, 0)
    const q = all("message").find(x => x.project === p.id && x.from === "god")!
    assert.equal(q.asks, true)
    assert.deepEqual(q.answers, ["Guided first project", "Shorter sign-up"])
    assert.ok(q.options?.some(o => o.detail))

    // The reply goes on with the conversation and makes the quest without another round.
    const r = say(p, "Maybe the guided first project", { re: { from: "god", message: q.id, text: q.text } as Note["re"] })
    const next = buildTurn(p, [r], "", { on: false, skills: [] }, undefined).message
    assert.ok(next.includes(text) && next.includes("Which part should change first?"), "The reply is read with the wish and the question")
    assert.ok(!next.includes("no quest yet"), "An answer is not challenged")
    const made = applyStep(p, [r], making(r, "Guided first project"), start(), true)
    assert.equal(made.follow, undefined)
    assert.equal(quests(p).length, 1)
    assert.equal(get("message", r.id)?.became?.kind, "quest")
    console.log(`"${text}" → question with ${q.answers!.length} choices → reply → ${quests(p).length} quest`)
  }

  // Typed as the next message instead of with Reply.
  {
    const p = place(), m = say(p, "What about exports?"), run = start()
    applyStep(p, [m], asking(m), run, true)
    const q = all("message").find(x => x.project === p.id && x.from === "god")!
    save("message", { ...q, at: ++clock })
    const r = say(p, "Maybe the shorter one")
    assert.equal(applyStep(p, [r], making(r, "Shorter sign-up"), start(), true).follow, undefined)
    assert.equal(quests(p).length, 1)
  }

  // A direct answer in chat needs no question and makes no quest.
  {
    const p = place(), m = say(p, "Show me the release steps as a diagram"), run = start()
    const held = applyStep(p, [m], making(m, "Release diagram"), run, true)
    assert.match(held.follow?.kind === "near" ? held.follow.what.join() : "", /Answer it here in full, no quest/)
    const html = '```html\n<div style="color:#eee">Build → Review → Live</div>\n```'
    const text = "```json\n" + JSON.stringify({ reply: `## Release\n\n${html}`, asks: false, notes: [{ id: tag(m.id), became: "answer" }] }) + "\n```"
    assert.equal(streamed(text)?.text, `## Release\n\n${html}`)
    applyStep(p, [m], answer<Answer>(text)!, { ...run, turn: held.turn }, true)
    const said = all("message").find(x => x.project === p.id && x.from === "god")!
    assert.equal(said.text, `## Release\n\n${html}`, "Fenced HTML inside the JSON reply arrives whole")
    assert.equal(said.asks, false)
    assert.equal(quests(p).length, 0)
    console.log("A visual request is answered in chat with fenced html, 0 quests")
  }

  // A question about how the workspace or its infrastructure runs is answered in chat, not made a quest or an owner decision.
  {
    const p = place(), m = say(p, "Why is the worker offline on the build server?"), run = start()
    const held = applyStep(p, [m], making(m, "Offline worker"), run, true)
    assert.match(held.follow?.kind === "near" ? held.follow.what.join() : "", /Answer it here in full, no quest/)
    const text = "```json\n" + JSON.stringify({ reply: "The worker is offline because its server stopped answering.", asks: false, notes: [{ id: tag(m.id), became: "answer" }] }) + "\n```"
    applyStep(p, [m], answer<Answer>(text)!, { ...run, turn: held.turn }, true)
    const said = all("message").find(x => x.project === p.id && x.from === "god")!
    assert.equal(said.asks, false)
    assert.match(said.text, /worker is offline/)
    assert.ok(!all("message").some(x => x.project === p.id && x.from === "god" && x.asks), "An infrastructure question is no owner decision")
    assert.equal(quests(p).length, 0)
    console.log("An infrastructure question is answered in chat, 0 quests and no owner decision")
  }

  // Clear work, a go, and an approval right behind an idea start at once.
  for (const texts of [["Add CSV export to the audit log"], ["Create a quest for dark mode"], ["Go ahead with the dark mode we discussed"],
    ["What if we add dark mode?", "Go ahead"], ["I approve the dark mode change, build it now"],
    ["Schedule a backup check every Monday at 9"], ["Restart the worker on the build server"], ["Redesign the invoice print view"]]) {
    const p = place(), notes = texts.map(t => say(p, t))
    const res = applyStep(p, notes, { ...making(notes[0]!, "Dark mode"), notes: notes.map((m, i) => ({ id: tag(m.id), became: i ? "answer" : "quest" })) }, start(), true)
    assert.equal(res.follow, undefined, texts.join(" / "))
    assert.equal(quests(p).length, 1, texts.join(" / "))
  }
  // “Don't create a new quest” beside a quest number says where the change goes, and is no ban.
  {
    const p = place()
    save("quest", { id: "q42", n: 42, project: p.id, title: "Export", goal: "Cover Firefox.", state: "working", round: 1, at: 1 })
    const m = say(p, "Update Q42 to cover Safari, don't create a new quest")
    assert.equal(applyStep(p, [m], making(m, "Safari"), start(), true).follow, undefined)
    assert.equal(quests(p).length, 1)
    assert.equal(get("message", m.id)?.became?.quest, "q42")
  }
  // Work that comes from a routine or a to-do is never held.
  for (const more of [{ habit: "h" }, { todo: { id: "t", why: "after" } }] as Partial<Note>[]) {
    const p = place(), m = say(p, "Improve onboarding", more)
    const hints = buildTurn(p, [m], "", { on: false, skills: [] }, undefined).message
    assert.ok(!hints.includes("no quest yet"))
  }

  // Told once, the word of the God counts. Where the person forbade a quest it never does.
  {
    const p = place(), m = say(p, "Maybe a darker header"), run = start()
    const first = applyStep(p, [m], making(m, "Darker header"), run, true)
    assert.equal(applyStep(p, [m], making(m, "Darker header"), { ...run, turn: first.turn }, true).follow, undefined)
    assert.equal(quests(p).length, 1)
    const h = place(), n = say(h, "Don't create a quest yet, what do you think of a darker header?"), again = start()
    const told = applyStep(h, [n], making(n, "Darker header"), again, true)
    const stubborn = applyStep(h, [n], making(n, "Darker header"), { ...again, turn: told.turn }, true)
    assert.equal(stubborn.unhandled, true)
    assert.equal(quests(h).length, 0)
    assert.equal(get("message", n.id)?.note, "open")
  }

  // 3. What the God is told.
  {
    const p = place(), idea = say(p, "What if we add dark mode?"), clear = say(p, "Add CSV export to the audit log")
    const full = buildTurn(p, [idea, clear], "", { on: false, skills: [] }, undefined)
    assert.ok(full.message.includes(`Note ${tag(idea.id)} still thinks aloud`))
    assert.ok(!full.message.includes(`Note ${tag(clear.id)} `))
    assert.match(full.message, /one focused question whose answer changes the result/)
    assert.match(full.message, /Your own question tool reaches nobody/)
    assert.match(full.message, /schedules, to-dos and safe commands/)
    assert.match(full.message, /Explanations, information, opinions, comparisons, drafts and visuals are given here in "reply"/)
    assert.match(full.message, /something already approved or answered/)
    assert.match(full.message, /```html block: self-contained[^\n]*no scripts, forms, links or external resources/)
    const later = buildTurn(p, [idea], "", { on: false, skills: [] }, full.told)
    assert.equal(later.full, false)
    assert.ok(later.message.includes(`Note ${tag(idea.id)} still thinks aloud`), "A long thread hears it for each such note")
    const old = buildTurn(p, [clear], "", { on: false, skills: [] }, { ...full.told, rules: "before" })
    assert.ok(old.message.includes("Talk first. You are a partner"), "A thread from before gets the new rule once")
    assert.ok(prompts.GOD.length <= prompts.GOD_LIMIT)
  }
  console.log("Clear requests, go, answers, routines and forbidden quests behave as asked")
} finally {
  rmSync(home, { recursive: true, force: true })
}
