/** A quest that only looks: its report in the chat and on its page, the short answer once, and no untrue words. */
import assert from "node:assert/strict"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { say, steps, usual } from "../../src/status.ts"
import type { Quest, Task } from "../../src/types.ts"
import { QuestLineView } from "../../src/web/game/chat.tsx"
import { questGlance } from "../../src/web/game/glance.ts"
import { QuestPageView } from "../../src/web/game/quest.tsx"
import { Icon } from "../../src/web/icons.tsx"
import { liveSnapshot, type State } from "../../src/web/live.ts"
import { readBody, reportAccess } from "../../src/web/report-body.tsx"
import { ReportView } from "../../src/web/report.tsx"

function need(ok: unknown, what: string): asserts ok { if (!ok) throw new Error(what) }
const count = (html: string, text: string) => html.split(text).length - 1
const tell = () => true

const report = {
  short: "SHORT-ANSWER here.",
  text: `## Findings\n${"A long line of the report.\n".repeat(30)}`,
  suggests: [{ title: "First idea", goal: "Do the first." }, { title: "Second idea", goal: "Do the second.", quest: 8 }],
  parts: [{ title: "Eye one", model: "claudeAgent/claude-haiku-5-5:low", text: "PART-TEXT" }],
}
const q: Quest = { id: "q", n: 7, project: "p", title: "Review the readme", goal: "Is it good?", state: "delivered", round: 1, at: 1, ended: 60_000, built: report.short, report, events: [{ at: 1, what: "posted" }, { at: 60_000, what: "delivered" }] }
const tasks: Task[] = [{ id: "t", quest: "q", n: 1, title: "Look", brief: "Look.", role: "scout", after: [], state: "done", tries: 1 }]
const project = { id: "p", name: "Trial", live: "https://x.test", push: "alone", models: { party: "a/b" } } as never

const view = renderToStaticMarkup(createElement(ReportView, { quest: q.id, report, canAct: true, tell, linkOf: (n: number) => `#/q/${n}` }))
need(view.indexOf("SHORT-ANSWER") < view.indexOf("Findings"), "The short answer comes first.")
need(view.includes("Read the full report") && !/<details[^>]* open/.test(view), "A long report is folded.")
const downIcon = renderToStaticMarkup(createElement(Icon, { name: "down", size: 16 }))
need(count(view, `<summary>${downIcon}`) === 2, "Both report folds start with the shared down icon.")
need(view.includes("Eye one") && view.includes("PART-TEXT"), "Each scout's part is there.")
need(count(view, "Make a quest of it") === 1 && view.includes('href="#/q/8"'), "One button for the open suggestion, a link for the made one.")

const guest = renderToStaticMarkup(createElement(ReportView, { quest: q.id, report: { ...report, suggests: [{ title: "First idea", goal: "Do the first." }] }, canAct: false, tell }))
need(!guest.includes("Make a quest") && guest.includes("First idea"), "A guest has no button.")

const line = renderToStaticMarkup(createElement(QuestLineView, { q, tasks, owner: true, tell }))
need(count(line, "SHORT-ANSWER") === 1 && line.includes("Answered") && !line.includes(">Live<"), "In the chat the answer stands once, and nothing says Live.")

const page = renderToStaticMarkup(createElement(QuestPageView, { q, tasks, project, leaders: [], users: [], media: [], backTo: "/", backLabel: "Back", backShort: "Back", tell, now: 60_000 }))
need(page.includes("SHORT-ANSWER") && page.includes("Make a quest of it") && page.includes("Answered"), "The page has the report.")
need(!page.includes("The Angel passed it") && !page.includes(">Live<"), "No Judge and nothing live on the page.")

need(say(q, tasks, { live: true }).now === "The answer is here." && say(q, [], { guest: true }).now === "The answer is here.", "Delivered says that the answer is here.")
need(steps(q, tasks).map(s => s.label).join() === "Plan,Look", `Steps: ${steps(q, tasks).map(s => s.label)}`)
need(!Object.keys(usual(Array(6).fill(q), tasks)).length, "It does not count in the usual times.")

const running = { ...q, state: "working" as const, report: undefined, ended: undefined, built: undefined }
const glance = questGlance(running, { tasks: [{ ...tasks[0]!, state: "running" }], project, now: 60_000 })
need(glance.left.length === 1 && !JSON.stringify([glance.left, glance.state]).match(/Angel|live|built/i), `No untrue words while looking: ${JSON.stringify(glance.left)} ${glance.state}`)
console.log("A look-only quest shows its report once, with its suggestions and only true words.")

const preview: Quest = { ...q, report: {
  short: report.short, ref: "answer", text: "",
  parts: [{ ...report.parts[0]!, text: "", ref: "first" }, { title: "Eye two", text: "", ref: "second" }],
  suggests: [...report.suggests, { title: "Third idea", goal: "Do the third." }],
} }
const scouts: Task[] = [{ ...tasks[0]!, result: "Quick result", summaryRef: "note" }]
const made = { ...q, id: "made", n: 8 }
const link = "#w/p/quest/made"
const fetchBefore = globalThis.fetch
let eager = 0
try {
  globalThis.fetch = (() => { eager++; throw new Error("Unexpected read") }) as unknown as typeof fetch
  for (const mode of ["allowed", "guest", "locked"]) {
    const guest = mode === "guest", locked = mode === "locked"
    const common = { q: preview, tasks: scouts, tell, locked, now: 60_000 }
    const chat = renderToStaticMarkup(createElement(QuestLineView, { ...common, owner: !guest, linkOf: (n: number) => n === 8 ? link : undefined }))
    const quest = renderToStaticMarkup(createElement(QuestPageView, {
      ...common, guest, project, quests: [preview, made], leaders: [], users: [], media: [],
      backTo: "/", backLabel: "Back", backShort: "Back",
    }))
    for (const html of [chat, quest]) {
      const section = html.match(/<section class="report"[^>]*>[\s\S]*?<\/section>/)?.[0]
      need(section && section.includes("SHORT-ANSWER") && section.includes("Read the full report"), "Both views have a preview.")
      assert.equal(count(section, 'class="report-fold"'), 3)
      assert.doesNotMatch(section, /<details[^>]* open|PART-TEXT|Findings|Loading report/)
      need(section.includes(report.parts[0]!.model) && section.indexOf("Eye one") < section.indexOf("Eye two"), "Part order and model survive.")
      need(section.indexOf("First idea") < section.indexOf("Second idea") && section.indexOf("Second idea") < section.indexOf("Third idea"), "Suggestion order survives.")
      assert.equal(section.includes(`href="${link}"`), mode === "allowed")
      assert.equal(count(section, "Make a quest of it"), mode === "allowed" ? 2 : 0)
      assert.deepEqual([...section.matchAll(/<button[^>]* value="(\d+)"/g)].map(m => m[1]), mode === "allowed" ? ["0", "2"] : [])
    }
  }
} finally {
  globalThis.fetch = fetchBefore
}
assert.equal(eager, 0)

let state: State = { ...liveSnapshot(), state: "open", hellos: 1, project: [project], quest: [preview], task: scouts,
  me: { id: "owner", role: "owner", name: "A", email: "", at: 0 } }
const listeners = new Set<() => void>()
function update(change: Partial<State>) {
  state = { ...state, ...change }
  for (const f of listeners) f()
}
const requests: unknown[] = []
let respond: () => Promise<Response>
const io = {
  access: (read: Parameters<typeof readBody>[0]) => reportAccess(read, state),
  subscribe: (f: () => void) => { listeners.add(f); return () => void listeners.delete(f) },
  post(init: RequestInit) {
    assert.equal(init.method, "POST")
    assert.equal(init.cache, "no-store")
    requests.push(JSON.parse(String(init.body)))
    return respond()
  },
}
const answer = { quest: "q", source: "answer", ref: "answer" } as const
const second = { quest: "q", source: "part", index: 1, ref: "second" } as const
const task = { quest: "q", source: "task", task: "t", ref: "note" } as const
type Result = Parameters<Parameters<typeof readBody>[1]>[0]
function select(read: Parameters<typeof readBody>[0]) {
  const events: Result[] = []
  const finished = Promise.withResolvers<Result>()
  const close = readBody(read, r => {
    events.push(r)
    if (r.status !== "loading") finished.resolve(r)
  }, io)
  assert.deepEqual(events[0], { status: "loading" })
  return { events, close, done: finished.promise }
}

const full = "z".repeat(20_000)
respond = async () => Response.json({ text: full, ref: "second" })
const part = select(second)
assert.deepEqual(await part.done, { status: "ready", text: full })
update({ note: "unrelated" })
assert.deepEqual(requests, [second])
assert.equal(part.events.length, 2)
respond = async () => new Response(null, { status: 503 })
const failed = select(answer)
assert.equal((await failed.done).status, "retry")
failed.close()
respond = async () => Response.json({ text: "short", ref: "answer" })
const retry = select(answer)
assert.deepEqual(await retry.done, { status: "ready", text: "short" })
respond = async () => Response.json({ text: "scout", ref: "note" })
const note = select(task)
assert.deepEqual(await note.done, { status: "ready", text: "scout" })
assert.deepEqual(requests, [second, answer, answer, task])
update({ hellos: 2 })
for (const read of [part, retry, note]) assert.deepEqual(read.events.at(-1), { status: "unavailable" })
assert.equal(listeners.size, 0)

for (const status of [401, 403, 404, 409, 200]) {
  respond = async () => Response.json({ text: "old", ref: "wrong" }, { status })
  assert.deepEqual(await select(answer).done, { status: "unavailable" })
}
const replacement = { ...preview, report: { ...preview.report!, ref: "new" } }
for (const change of [
  undefined, { state: "closed" as const }, { project: [] }, { quest: [replacement] },
  { me: { ...state.me!, id: "other" } }, { me: { ...state.me!, role: "member" as const } },
]) {
  const before = state
  const pending = Promise.withResolvers<Response>()
  respond = () => pending.promise
  const stale = select(answer)
  if (change) update(change)
  else stale.close()
  pending.resolve(Response.json({ text: "late", ref: "answer" }))
  await pending.promise
  assert.deepEqual(stale.events.map(e => e.status), change ? ["loading", "unavailable"] : ["loading"])
  update(before)
}
const cite = { source: "cite", quest: "q", text: "passage" } as const
const match = { source: "part", index: 1, ref: "second", text: "the passage" } as const
respond = async () => Response.json(match)
const lookup = select(cite)
const found = await lookup.done
lookup.close()
need(found.status === "ready" && found.match, "A report citation finds one part.")
assert.deepEqual(found.match, match)
const shown: Result[] = []
const close = readBody(second, r => shown.push(r), io, found.match)
assert.deepEqual(shown, [{ status: "ready", text: match.text }])
assert.deepEqual(requests.at(-1), cite)
close()
readBody(answer, r => shown.push(r), io, found.match)
assert.deepEqual(shown.at(-1), { status: "unavailable" })
assert.deepEqual(requests.at(-1), cite)
assert.equal(listeners.size, 0)
console.log("Both previews stay folded. Only selected bodies load, retry and expire with access.")
