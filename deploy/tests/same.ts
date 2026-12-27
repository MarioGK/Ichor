/** One wish, one quest: every way that a message can go, with the real turns of the God and a make-believe model. */
import { cpSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { Message, Project, Quest, QuestState, Task } from "../../src/types.ts"
import { FAKE } from "../same.ts"

function need(ok: unknown, what: string): asserts ok { if (!ok) throw new Error(what) }
const repo = resolve(import.meta.dir, "../.."), root = mkdtempSync("/tmp/ichor-same-test-"), tree = join(root, "tree")
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
process.env.ICHOR_HOME = join(root, "home")
process.env.ICHOR_DEV = "1"
mkdirSync(tree)
cpSync(join(repo, "src"), join(tree, "src"), { recursive: true })
cpSync(join(repo, "deploy/rent/Dockerfile"), join(tree, "deploy/rent/Dockerfile"))
symlinkSync(join(repo, "node_modules"), join(tree, "node_modules"))
renameSync(join(tree, "src/t3.ts"), join(tree, "src/t3-real.ts"))
writeFileSync(join(tree, "src/t3.ts"), FAKE)
// The make-believe model answers at once, so nobody waits between two looks.
const engine = readFileSync(join(tree, "src/engine/threads.ts"), "utf8")
need(engine.includes("const LOOK_MS = 2_500"), "LOOK_MS has another name now.")
writeFileSync(join(tree, "src/engine/threads.ts"), engine.replace("const LOOK_MS = 2_500", "const LOOK_MS = 5"))

let code = 0
try {
  const store = await import(join(tree, "src/store.ts")) as typeof import("../../src/store.ts")
  const god = await import(join(tree, "src/god.ts")) as typeof import("../../src/god.ts")
  const quests = await import(join(tree, "src/quests.ts")) as typeof import("../../src/quests.ts")
  const same = await import(join(tree, "src/same.ts")) as typeof import("../../src/same.ts")
  const prompts = await import(join(tree, "src/prompts.ts")) as typeof import("../../src/prompts.ts")
  const { QuestPageView } = await import(join(tree, "src/web/game/quest.tsx")) as typeof import("../../src/web/game/quest.tsx")
  const { orders: retryOrders } = await import(join(tree, "src/orders/note-retry.ts")) as typeof import("../../src/orders/note-retry.ts")
  const { all, get, save } = store

  const readyHomes = (await import(join(tree, "src/private-store.ts"))).privateTable("gods_home_ready")
  save("server", { id: "beta-gods", only: "gods", ssh: null, on: true })
  const beat = () => store.show("server", { id: "beta-gods", only: "gods", ssh: null, on: true, load: { at: Date.now(), online: true, cores: 8, load1: 0, freeGb: 16, totalGb: 32, diskGb: 100 } })
  save("user", { id: "owner", name: "Alex", email: "a@example.test", role: "owner", at: 1 })
  save("user", { id: "sam", name: "Sam", email: "s@example.test", role: "guest", at: 1 })
  const models = { god: "claudeAgent/m", leader: "claudeAgent/m", party: "claudeAgent/m", judge: "claudeAgent/m", helper: "claudeAgent/m" }
  let made = 0, n = 0
  const project = (name = `W${++made}`) => save("project", { id: `p${name}`, name, url: "https://git.example.test/x", branch: "main", rule: "any", servers: [], push: "alone", models } as Project)
  const quest = (p: Project, title: string, goal: string, x: Partial<Quest> & { began?: number } = {}) => save("quest", { id: `q${++n}`, n, project: p.id, title, goal, words: [goal], state: "planning" as QuestState, round: 1, at: Date.now() - 60_000, by: "owner", ...x })
  const task = (q: Quest, k: number, x: Partial<Task>) => save("task", { id: `${q.id}-${k}`, quest: q.id, n: k, title: `Part ${k}`, brief: "", after: [], state: "waiting", tries: 0, ...x })

  type Say = (message: string, tags: string[]) => object
  /** Sends messages and lets the model answer, one answer for each turn. Gives back what was sent to it. */
  async function talk(p: Project, texts: { text: string; by?: string }[], ...answers: Say[]) {
    readyHomes.set(`beta-gods ${p.id}`, { at: Date.now() })
    beat()
    const sent: string[] = []
    const notes = texts.map(t => god.wish(p, { by: "owner", ...t }))
    ;(globalThis as { agent?: unknown }).agent = async (b: { message: string }) => {
      const say = answers[sent.length]
      sent.push(b.message)
      need(say, `One turn too many: ${b.message.slice(0, 600)}`)
      return `\`\`\`json\n${JSON.stringify(say(b.message, notes.map(m => m.id.slice(-6))))}\n\`\`\``
    }
    for (let i = 0; i < 400 && (sent.length < answers.length || get("project", p.id)!.reading?.length); i++) { await god.godStep(get("project", p.id)!); await Bun.sleep(i ? 15 : 0) }
    need(sent.length === answers.length, `"${texts[0]!.text}": ${answers.length} turns were expected, ${sent.length} came. ${JSON.stringify(notes.map(m => get("message", m.id)!.became))} ${all("quest").filter(q => q.project === p.id).map(q => `${q.n} ${q.state} ${q.title}: ${q.goal}`).join(" | ")}`)
    return { sent, notes: notes.map(m => get("message", m.id)!) as Message[], of: () => all("quest").filter(q => q.project === p.id), replies: () => all("message").filter(m => m.project === p.id && m.from === "god") }
  }
  const INBOX = ["An inbox for all questions", 'The owner\'s words: "I want an inbox to answer all questions". One page with every question.'] as const

  // The same as an open quest: nothing is made, the message points to it.
  {
    const p = project(), q = quest(p, ...INBOX)
    const r = await talk(p, [{ text: "ich will einen posteingang für alle fragen" }], (m, [a]) => {
      need(m.includes(prompts.GOD) && /Nearest quests/.test(m) && m.includes(`${q.n}. An inbox for all questions [open, still takes more]`), `The God is not told of the near quest:\n${m}`)
      return { reply: `Quest ${q.n} does it.`, notes: [{ id: a, became: "same", quest: q.n }] }
    })
    need(r.of().length === 1 && r.notes[0]!.became?.kind === "same" && r.notes[0]!.became.quest === q.id && get("quest", q.id)!.goal === q.goal, "The same wish changed something.")
  }
  // Better: the goal holds both, the old one stays, the person is named. Nothing is said twice.
  {
    const p = project(), q = quest(p, ...INBOX)
    const r = await talk(p, [{ text: "in the inbox i want to swipe to answer", by: "sam" }], (_, [a]) => ({ reply: "Added.", notes: [{ id: a, became: "steer", quest: q.n }], steer: [{ quest: q.n, do: "add", text: "Swipe to answer; no buttons." }] }))
    const now = get("quest", q.id)!
    need(r.of().length === 1 && now.wish === q.goal && now.goal.indexOf("Swipe to answer") < now.goal.indexOf(q.goal) && now.goal.includes("win over"), `The goal is not one wish:\n${now.goal}`)
    need(now.better?.length === 1 && now.better[0]!.by === "sam" && now.words?.at(-1) === "in the inbox i want to swipe to answer", "The words or the name are lost.")
    const html = renderToStaticMarkup(createElement(QuestPageView, { q: now, tasks: [], project: p, leaders: [], users: all("user"), media: [], backTo: "/", backLabel: "Back", backShort: "Back", tell: () => true, now: Date.now() }))
    need(html.includes("Improved") && html.includes("Sam") && html.includes("swipe to answer") && html.includes("The wish before"), "The page does not show who improved it.")
    same.improve(now, { text: "in the inbox i want to swipe to answer" })
    need(get("quest", q.id)!.better!.length === 1, "The same words went in twice.")
  }
  // The God can steer during review, but neither side of a join can be under review.
  {
    const p = project(), q = quest(p, ...INBOX, { state: "judging" })
    const other = quest(p, "Search", "Find recent answers.")
    const fail = () => { throw new Error("A rejected join stopped a quest.") }
    for (const review of [q, { ...q, state: "paused", before: "judging" } as Quest]) {
      need(same.stage(review) === "late", "Review has the wrong eligibility.")
      need(!same.joinInto(review, other, fail) && !same.joinInto(other, review, fail), "A review was joined.")
    }
    const r = await talk(p, [{ text: "the inbox should have a sound" }], (m, [a]) => {
      need(m.includes(`${q.n}. An inbox for all questions [open, still takes more]`), "Review was closed to additions.")
      return { reply: "Added.", notes: [{ id: a, became: "steer", quest: q.n }], steer: [{ quest: q.n, do: "add", text: "A sound." }] }
    })
    const now = get("quest", q.id)!
    need(r.of().length === 2 && now.state === "working" && now.better?.length === 1 && now.better[0]?.notes?.[0] === r.notes[0]?.id,
      "Review did not accept exactly one sourced improvement.")
  }
  // Nearly live: held back once, then the next quest that waits for it by name, in the same campaign.
  for (const state of ["pushing", "going"] as const) {
    const p = project(), q = quest(p, ...INBOX, { state })
    const r = await talk(p, [{ text: "the inbox should have a sound" }],
      (m, [a]) => { need(m.includes("nearly live, too late to change"), "The God is not told that it is too late."); return { reply: "Added.", notes: [{ id: a, became: "steer", quest: q.n }], steer: [{ quest: q.n, do: "add", text: "A sound." }] } },
      (m, [a]) => { need(m.includes(`builds on quest ${q.n}`), `Wrong question:\n${m}`); return { reply: "Next.", notes: [{ id: a, became: "quest" }], quests: [{ title: "A sound in the inbox", goal: `Builds on quest ${q.n}: a sound.`, notes: [a] }] } })
    const next = r.of().find(x => x.id !== q.id)
    const nowQ = get("quest", q.id)!
    need(next && quests.buildsOnNumbers(next).includes(q.n) && !nowQ.better && r.replies().at(-1)!.text === "Next." && r.replies().length === 1, `A quest that is ${state} was changed, or the wrong answer was shown.`)
    need(nowQ.campaign?.order === 1 && next.campaign?.id === nowQ.campaign.id && next.campaign.order === 2, `A quest that is ${state} did not put the next quest into the same campaign.`)
  }
  need(same.stage({ state: "working", began: Date.now() - 45 * 60_000 } as never, [{ state: "running" }] as never) === "late" && same.stage({ state: "working", began: Date.now() - 45 * 60_000 } as never, [{ state: "waiting" }] as never) === "open", "The 60 minutes are read wrongly.")
  // Live, and better wanted: Ichor names the old quest when the God forgot to.
  {
    const p = project(), q = quest(p, "Dark mode", "A dark theme.", { state: "delivered", ended: Date.now() - 3_600_000 })
    const r = await talk(p, [{ text: "dark mode is broken on the login page" }], (m, [a]) => { need(m.includes("[LIVE]"), "Live is not said."); return { reply: "On it.", notes: [{ id: a, became: "quest" }], quests: [{ title: "Repair dark mode on the login page", goal: "The text can be read.", notes: [a] }] } })
    need(r.of().find(x => x.id !== q.id)!.goal.includes(`Near: quest ${q.n} ("Dark mode"), which is live.`), "The old quest is not named.")
  }
  // The guard: a twin is held back once. Then improve, or its word counts.
  for (const then of ["improve", "different", "silent"] as const) {
    const p = project(), q = quest(p, ...INBOX, { state: then === "improve" ? "judging" : "planning" })
    const twin = (a: string) => ({ title: "Answer all questions in an inbox", goal: 'The owner\'s words: "one inbox for all questions".', notes: [a] })
    const r = await talk(p, [{ text: "one inbox for all questions" }],
      (_, [a]) => ({ reply: "New quest.", notes: [{ id: a, became: "quest" }], quests: [twin(a!)] }),
      (m, [a]) => {
        need(m.includes(`looks the same as quest ${q.n}`) && all("quest").filter(x => x.project === p.id).length === 1, "The twin was not held back.")
        if (then === "improve") need(m.includes(`"steer" quest ${q.n}`), "The God could not reconsider a review duplicate.")
        return then === "improve" ? { reply: "Improved.", notes: [{ id: a, became: "steer", quest: q.n }], steer: [{ quest: q.n, do: "add", text: "One inbox." }] }
          : then === "different" ? { reply: "Two.", notes: [{ id: a, became: "quest", why: "This one is for customers" }], quests: [twin(a!)] }
          : { reply: "Hm.", notes: [{ id: a, became: "answer" }] }
      })
    need(r.of().length === (then === "different" ? 2 : 1) && r.notes[0]!.note === "done", `The guard after "${then}": ${r.of().length} quests.`)
    if (then === "different") need(r.of()[1]!.goal.includes(`Near to quest ${q.n}`) && r.of()[1]!.goal.includes("for customers"), "What is different is not in the quest.")
    if (then === "silent") need(r.notes[0]!.became?.kind === "answer", "An answer must not post the held quest.")
  }
  // Something else stays a quest without a question. Two quests cut from one message do not hold each other back.
  {
    const p = project()
    quest(p, ...INBOX)
    const r = await talk(p, [{ text: "A bigger logo, and a bigger logo on the phone too" }], (_, [a]) => ({ reply: "Two.", notes: [{ id: a, became: "quest" }], quests: [{ title: "A bigger logo", goal: "The logo is bigger.", notes: [a] }, { title: "A bigger logo on the phone", goal: "The logo is bigger on the phone.", notes: [a] }] }))
    need(r.of().length === 3, "Something else was held back.")
  }
  // It goes live while the God decides.
  {
    const p = project(), q = quest(p, ...INBOX, { state: "going" })
    const r = await talk(p, [{ text: "an inbox for all questions" }],
      (_, [a]) => { save("quest", { ...get("quest", q.id)!, state: "delivered", ended: Date.now() + 200 }); return { reply: "It is being done.", notes: [{ id: a, became: "same", quest: q.n }] } },
      (m, [a]) => { need(m.includes("went live while you were deciding"), "Nobody told the God."); return { reply: "It is live.", notes: [{ id: a, became: "same", quest: q.n }] } })
    need(r.replies().length === 1 && r.replies()[0]!.text === "It is live.", "The person was told something untrue.")
  }
  // Never "is being done" for what nobody does.
  {
    const p = project(), q = quest(p, ...INBOX, { state: "stopped", ended: Date.now() - 1_000_000 })
    const says: Say = (_, [a]) => ({ reply: "It is being done.", notes: [{ id: a, became: "same", quest: q.n }] })
    const r = await talk(p, [{ text: "an inbox for all questions" }], says, says)
    need(r.of().length === 2 && r.notes[0]!.became?.kind === "quest" && !r.replies().some(m => /being done/.test(m.text)), "It says that a stopped quest is being done.")
  }
  // Two people at the same moment: one quest, and both messages show it.
  {
    const p = project()
    // The scripted model expects the owner first. Equal timestamps are ordered by message ID.
    const at = Date.now()
    const a = god.wish(p, { at, id: "same-100001", text: "an inbox for all questions", by: "owner" })
    const b = god.wish(p, { at, id: "same-100002", text: "please one inbox for the questions", by: "sam" })
    let turns = 0
    ;(globalThis as { agent?: unknown }).agent = async (x: { message: string }) => {
      const first = x.message.includes(`[${a.id.slice(-6)}]`), made = all("quest").find(q => q.project === p.id)
      need(++turns < 4, "Too many turns.")
      return `\`\`\`json\n${JSON.stringify(first && !made ? { reply: "On it.", notes: [{ id: a.id.slice(-6), became: "quest" }], quests: [{ title: INBOX[0], goal: INBOX[1], notes: [a.id.slice(-6)] }] }
        : x.message.includes("Not done yet") ? { reply: "It is there.", notes: [{ id: b.id.slice(-6), became: "same", quest: made!.n }] }
        : { reply: "New.", notes: [{ id: b.id.slice(-6), became: "quest" }], quests: [{ title: "One inbox for the questions", goal: 'Sam\'s words: "please one inbox for the questions".', notes: [b.id.slice(-6)] }] })}\n\`\`\``
    }
    readyHomes.set(`beta-gods ${p.id}`, { at: Date.now() })
    beat()
    for (let i = 0; i < 400 && [a, b].some(m => get("message", m.id)!.note !== "done"); i++) { await god.godStep(get("project", p.id)!); await Bun.sleep(15) }
    const list = all("quest").filter(q => q.project === p.id)
    need(list.length === 1 && get("message", b.id)!.became?.kind === "same" && list[0]!.also?.includes("sam"), `Two people made ${list.length} quests.`)
  }
  // Three wishes in one message: each goes its own way, only its own part goes into the old quest, and the message shows all three.
  {
    const p = project(), q = quest(p, ...INBOX), t = quest(p, "A list of tasks for the God", "The God keeps its own tasks.")
    const r = await talk(p, [{ text: "swipe in the inbox, a task list for the god, and a drum when it fails" }], (_, [a]) => ({ reply: "Three.", notes: [{ id: a, became: "steer", quest: q.n }, { id: a, became: "same", quest: t.n }, { id: a, became: "quest" }], steer: [{ quest: q.n, do: "add", text: "Swipe to answer." }], quests: [{ title: "A drum when a quest fails", goal: "A deep drum.", notes: [a] }] }))
    const b = r.notes[0]!.became!
    need(r.of().length === 3 && 1 + (b.also?.length ?? 0) === 3, `The message shows ${1 + (b.also?.length ?? 0)} of 3 wishes.`)
    need(get("quest", q.id)!.words!.at(-1) === "Swipe to answer." && !get("quest", t.id)!.better, "The whole message went into a quest that is about one part of it.")
  }
  // Only the part that is touched hears of it.
  {
    const near = await import("../../src/near.ts")
    const parts = [{ title: "The inbox page", brief: "Show every question in the inbox." }, { title: "Notifications", brief: "Send a push." }]
    need(near.touched(parts, "swipe in the inbox to answer a question").length === 1 && near.touched(parts, "blue").length === 2, "The wrong parts are told.")
  }
  // Joined, and taken apart again. Dark: nothing is lost.
  {
    const p = project(), a = quest(p, ...INBOX, { words: ["words of a"], media: ["pic"] }), b = quest(p, "Questions in one place", "All questions in one place.")
    quests.act(a, "join", String(b.n))
    const ended = get("quest", a.id)!, into = get("quest", b.id)!
    need(ended.state === "stopped" && ended.joined === b.n && into.goal.includes(a.goal) && into.goal.includes(b.goal) && into.words!.includes("words of a") && into.media!.includes("pic"), "Joining lost something.")
    quests.act(ended, "again")
    const back = get("quest", a.id)!, alone = get("quest", b.id)!
    need(back.state !== "stopped" && back.joined === undefined && alone.goal === b.goal && !alone.words!.includes("words of a"), "It cannot be taken apart.")
  }
  // A God that runs already gets changed rules once with its next message, in the same thread. No God sees quests of another.
  {
    const p = project(), other = project()
    quest(other, "An inbox of the other God", "SECRET-OF-OTHER inbox for questions")
    const hi: Say = (_, [a]) => ({ reply: "Hi.", notes: [{ id: a, became: "answer" }] })
    await talk(p, [{ text: "hello" }], hi)
    const thread = get("project", p.id)!.god!.thread, told = { ...get("project", p.id)!.god!.told! }
    delete told.rules
    delete told.lines
    save("project", { ...get("project", p.id)!, god: { ...get("project", p.id)!.god!, told } })
    const second = await talk(p, [{ text: "an inbox for questions" }], hi), third = await talk(p, [{ text: "and hello" }], hi)
    need(second.sent[0]!.includes(prompts.GOD) && second.sent[0]!.includes("in place of the first ones") && second.sent[0]!.includes("- remember:"), `The running God did not get the new rules:\n${second.sent[0]}`)
    need(!third.sent[0]!.includes(prompts.GOD) && third.sent[0]!.includes("Same rules"), "The rules come more than once.")
    need(get("project", p.id)!.god!.thread === thread && ![...second.sent, ...third.sent].some(m => m.includes("SECRET-OF-OTHER")), "It lost its thread, or saw another God's quest.")
  }
  // Failed clarification keeps the note open and failed (no silent duplicate), and Try again recovers it.
  {
    const p = project(), q = quest(p, ...INBOX)
    readyHomes.set(`beta-gods ${p.id}`, { at: Date.now() })
    beat()
    const m = god.wish(p, { text: "one inbox for all questions", by: "owner" })
    const twin = (a: string) => ({ title: "Answer all questions in an inbox", goal: 'The owner\'s words: "one inbox for all questions".', notes: [a] })
    const tag = m.id.slice(-6)
    let calls = 0
    const callCount = () => calls
    ;(globalThis as { agent?: unknown }).agent = async () => {
      calls++
      if (calls === 1) return `\`\`\`json\n${JSON.stringify({ reply: "New quest.", notes: [{ id: tag, became: "quest" }], quests: [twin(tag)] })}\n\`\`\``
      if (calls <= 4) return "not valid json"
      return `\`\`\`json\n${JSON.stringify({ reply: `Quest ${q.n} already covers this.`, notes: [{ id: tag, became: "same", quest: q.n }] })}\n\`\`\``
    }
    for (let i = 0; i < 400 && (callCount() < 4 || get("project", p.id)!.reading?.length || get("project", p.id)!.turns); i++) {
      await god.godStep(get("project", p.id)!)
      await Bun.sleep(15)
    }
    need(callCount() === 4, `Expected 1 hold + 3 failed clarification tries, got ${callCount()}`)
    need(all("quest").filter(x => x.project === p.id).length === 1, `Failed clarification silently posted a duplicate quest: ${all("quest").filter(x => x.project === p.id).map(x => x.title).join(" | ")}`)
    const failed = get("message", m.id)!
    need(failed.note === "open" && failed.state === "failed" && failed.missed === 3, `Expected open failed note after failed clarification, got ${JSON.stringify(failed)}`)
    const missedMsg = get("message", `missed-${m.id}`)
    need(missedMsg && missedMsg.text.includes("stays open"), `Missing missed chat notice: ${JSON.stringify(missedMsg)}`)
    // Running godStep again (settleNotes) must keep the failed note open and must not turn it into a quest.
    await god.godStep(get("project", p.id)!)
    need(get("message", m.id)!.note === "open" && all("quest").filter(x => x.project === p.id).length === 1, "settleNotes closed the note or posted a duplicate after failed clarification.")
    // Owner recovers with Try again, and the God handles it cleanly.
    const retried = retryOrders["note.retry"]({ project: p.id, id: m.id, retrySeq: 0 }, { id: "owner", owner: true, session: "test" })
    need(retried && "ok" in retried && retried.ok === true, `note.retry failed: ${JSON.stringify(retried)}`)
    for (let i = 0; i < 400 && get("message", m.id)!.note !== "done"; i++) {
      await god.godStep(get("project", p.id)!)
      await Bun.sleep(15)
    }
    need(callCount() === 5, `Expected retry turn after note.retry, got ${callCount()}`)
    need(all("quest").filter(x => x.project === p.id).length === 1 && get("message", m.id)!.became?.kind === "same", `Retry did not recover cleanly: ${JSON.stringify(get("message", m.id))}`)
  }
  // startFresh while a twin is held: keeping keeps it open with no duplicate; dropping drops it with no duplicate.
  for (const mode of ["keep", "drop"] as const) {
    const p = project(), q = quest(p, ...INBOX)
    readyHomes.set(`beta-gods ${p.id}`, { at: Date.now() })
    beat()
    const m = god.wish(p, { text: "one inbox for all questions", by: "owner" })
    const twin = (a: string) => ({ title: "Answer all questions in an inbox", goal: 'The owner\'s words: "one inbox for all questions".', notes: [a] })
    const tag = m.id.slice(-6)
    let calls = 0
    let release!: () => void
    const blocked = new Promise<void>(r => { release = r })
    ;(globalThis as { agent?: unknown }).agent = async () => {
      calls++
      if (calls === 1) return `\`\`\`json\n${JSON.stringify({ reply: "New quest.", notes: [{ id: tag, became: "quest" }], quests: [twin(tag)] })}\n\`\`\``
      if (calls === 2) { await blocked; return "not valid json" }
      return `\`\`\`json\n${JSON.stringify({ reply: `Quest ${q.n} already covers this.`, notes: [{ id: tag, became: "same", quest: q.n }] })}\n\`\`\``
    }
    try {
      for (let i = 0; i < 400 && !get("project", p.id)!.god?.turn?.held?.length; i++) {
        await god.godStep(get("project", p.id)!)
        await Bun.sleep(15)
      }
      need(get("project", p.id)!.god?.turn?.held?.length === 1, `Expected held twin before startFresh (${mode}).`)
      const line = god.startFresh({ project: p.id, after: "", ...(mode === "drop" && { drop: [m.id] }) })
      need(!!line, `startFresh returned undefined (${mode}).`)
      need(all("quest").filter(x => x.project === p.id).length === 1, `startFresh (${mode}) silently posted a duplicate quest.`)
      const after = get("message", m.id)!
      if (mode === "keep") {
        need(line.kept === 1 && after.note === "open" && after.missed === 0 && after.state === undefined, `startFresh (keep) did not preserve open note: ${JSON.stringify({ line, after })}`)
        for (let i = 0; i < 400 && get("message", m.id)!.note !== "done"; i++) {
          await god.godStep(get("project", p.id)!)
          await Bun.sleep(15)
        }
        need(calls === 3 && all("quest").filter(x => x.project === p.id).length === 1 && get("message", m.id)!.became?.kind === "same", `Kept note after startFresh did not recover cleanly: ${JSON.stringify(get("message", m.id))}`)
      } else {
        need((line.kept ?? 0) === 0 && after.note === "done" && after.became?.kind === "dropped", `startFresh (drop) did not drop note: ${JSON.stringify({ line, after })}`)
        await god.godStep(get("project", p.id)!)
        need(all("quest").filter(x => x.project === p.id).length === 1 && get("message", m.id)!.became?.kind === "dropped", "startFresh (drop) created a duplicate or changed dropped state.")
      }
    } finally {
      release()
    }
  }
  console.log("One wish, one quest: same, better, next, live, stopped, twins, two people, three wishes, joined and apart, and new rules for running Gods.")
} catch (e) { code = 1; console.error("FAIL", e instanceof Error ? (e.stack || e.message) : e) } finally { rmSync(root, { recursive: true, force: true }) }
process.exit(code)
