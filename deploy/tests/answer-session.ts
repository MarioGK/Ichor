/** Exercise the page selectors against actual socket frames, including a replay. */
import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { Question } from "../../src/types.ts"

const sockets: Socket[] = []
class Socket {
  readyState = 1
  onclose?: () => void
  onmessage?: (event: { data: string }) => void
  constructor(readonly url: string) { sockets.push(this) }
  send() {}
  close() { this.readyState = 3; this.onclose?.() }
  async receive(frame: object) {
    this.onmessage?.({ data: JSON.stringify(frame) })
    await Bun.sleep(15)
  }
}
const events = new EventTarget()
let status = 502
Object.assign(globalThis, {
  window: globalThis, document: Object.assign(new EventTarget(), { hidden: false, documentElement: { dataset: {} } }),
  WebSocket: Socket, location: { protocol: "https:", host: "ichor.invalid", hash: "" },
  addEventListener: events.addEventListener.bind(events), removeEventListener: events.removeEventListener.bind(events),
  fetch: async () => new Response("", { status }),
})
const live = await import("../../src/web/live.ts")
// The before run has only this test copied over. Observe what the existing page
// renders there, so the failure is a changed question rather than a missing import.
const session = existsSync(new URL("../../src/web/answer-session.ts", import.meta.url))
  ? await import("../../src/web/answer-session.ts") : undefined
const root = {} as HTMLElement
const me = { id: "u", role: "owner", name: "Owner", looked: { p: 1 } }
const project = { id: "p", name: "Workshop" }
const quest = (id: string) => ({
  id: "q", project: "p", state: "asking",
  questions: [{ id, state: "open", parts: [{ text: id, choices: [] }] }],
})
const first = sockets[0]!
await first.receive({ hello: "v", mark: "start", me, docs: { project: [project], quest: [quest("original")] } })
const original = live.liveSnapshot()
const changes: string[] = []
let last: Question | undefined
function Page() {
  // App and the chat stream both subscribe to this object, including on reconnect.
  const person = live.useMe()
  const mark = live.useMark("p")
  if (session?.activeAnswer()?.key === "original") {
    assert.equal(person?.looked?.p, mark, "reconnect moved the read position ahead of the displayed chat")
    assert.equal(person, original.me, "a read receipt invalidated the editor’s parent subscription")
  }
  const questions = live.useLiveStore(s => s.quest)
  const question = questions[0]?.questions?.[0]
  const slice = live.useLiveSlice(s => ({ quest: s.quest, message: s.message }))
  assert.equal(slice.quest, questions)
  assert.equal(live.useQuest("q"), questions.find(q => q.id === "q"))
  assert.equal(live.useLive().task, live.useAllTasks())
  if (last !== question) { last = question; changes.push(question?.id ?? "gone") }
  return createElement("div", null, question?.id, "/", slice.message.length, "/", live.useConnectionState(),
    live.useProjectArchived("p") ? "/archived" : "")
}
const render = () => renderToStaticMarkup(createElement(Page))
assert.equal(render(), "<div>original/0/open</div>")
let transitions = 0
const stop = session?.subscribeAnswer(() => { transitions++ })
session?.beginAnswer("original", root)
session?.beginAnswer("original", root)
session?.endAnswer("another")
let heard = 0
const off = live.onLive(() => { heard++ })
for (let i = 1; i <= 5; i++) {
  await first.receive({ kind: "quest", doc: quest("incoming" + i) })
  assert.equal(live.liveSnapshot().quest[0]?.questions?.[0]?.id, "incoming" + i)
  assert.equal(render(), "<div>original/0/open</div>", "a live update replaced the rendered question")
  assert.equal(last, original.quest[0]?.questions?.[0])
}
assert.equal(heard, 5)
off()
assert.ok(session)
assert.equal(session.activeAnswer()?.root, root)
assert.equal(transitions, 1)
assert.ok([...live.holds].some(f => f()))
await first.receive({ kind: "task", doc: { id: "t", quest: "q", n: 1 } })
assert.equal(live.liveSnapshot().task.length, 1)
first.close()
await Bun.sleep(25)
assert.equal(render(), "<div>original/0/closed</div>")
live.retryConnection()
const second = sockets[1]!
assert.match(second.url, /since=start/)
const reconnected = { ...me, looked: { p: 2 } }
await second.receive({ hello: "v", more: true, me: reconnected, docs: {
  quest: [quest("replayed")], message: [{ id: "m", project: "p", at: 1 }],
} })
assert.equal(live.liveSnapshot().hellos, 2)
assert.equal(live.currentMark("p"), 2)
assert.equal(live.liveSnapshot().me?.looked?.p, 2)
assert.equal(live.liveSnapshot().message.length, 1)
assert.equal(render(), "<div>original/0/open</div>")
await second.receive({ hello: "v", me: reconnected, docs: {
  project: [project], quest: [{ ...quest("new first"), id: "other" }, quest("latest")],
  message: [{ id: "m", project: "p", at: 1 }],
} })
const { BackgroundLive } = await import("../../src/web/answer-view.ts")
function Background() { return live.useQuests().map(q => q.id).join(",") }
assert.equal(renderToStaticMarkup(createElement(BackgroundLive.Provider, { value: true }, createElement(Background))), "other,q")
assert.equal(render(), "<div>original/0/open</div>")
await second.receive({ kind: "quest", gone: "other" })
await second.receive({ kind: "project", doc: { ...project, archived: 1 } })
assert.equal(render(), "<div>original/0/open/archived</div>")
assert.equal(last, original.quest[0]?.questions?.[0])
session.endAnswer("original")
assert.equal(render(), "<div>latest/1/open/archived</div>")
function ReadPosition() { return String(live.useMe()?.looked?.p) }
assert.equal(renderToStaticMarkup(createElement(ReadPosition)), "2")
session.endAnswer("original")
assert.equal(transitions, 2)
assert.deepEqual(changes, ["original", "latest"])
stop?.()
console.log("Five replacements, task update, disconnect and replay kept the original question. One release showed the latest.")

session.beginAnswer("latest", root)
await second.receive({ role: "member" })
assert.equal(session.activeAnswer(), undefined)
session.beginAnswer("reply:p:m", root)
await second.receive({ kind: "project", gone: "p" })
assert.equal(session.activeAnswer(), undefined)
await second.receive({ hello: "v", me, docs: { project: [project], quest: [quest("private")] } })
session.beginAnswer("private", root)
status = 401
second.close()
await Bun.sleep(40)
assert.equal(live.liveSnapshot().state, "locked")
assert.equal(live.liveSnapshot().seen, false)
assert.equal(session.activeAnswer(), undefined)
assert.equal(render(), "<div>/0/locked</div>")
console.log("Archive restrictions, role change, membership loss and sign-out applied immediately.")
