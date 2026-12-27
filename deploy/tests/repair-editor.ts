/** Capture the real connection's outbound frames with no server or browser. */
import assert from "node:assert/strict"
import { activeAnswer, beginAnswer, endAnswer } from "../../src/web/answer-session.ts"
import { connect } from "../../src/web/connection.ts"
import { getQuestionDraft, questionDraftKey, setQuestionDraft } from "../../src/web/game/question.tsx"

const sockets: Socket[] = []
class Socket {
  readyState = 1
  frames: unknown[] = []
  onmessage?: (e: { data: string }) => void
  onclose?: () => void
  constructor() { sockets.push(this) }
  send(data: string) { this.frames.push(JSON.parse(data)) }
  close() { this.readyState = 3; this.onclose?.() }
  hello() { this.onmessage?.({ data: "hello" }) }
  expect(...keys: (string | null)[]) {
    assert.deepEqual(this.frames.splice(0), keys.map(key => ({ type: "repair-answer", key })))
  }
}

// Drive editor refreshes independently of the connection's 25-second ping.
let clock = 0
const intervals = new Map<number, { every: number; run: () => void }>()
const refresh = () => [...intervals.values()].filter(timer => timer.every === 15_000)
function tick() {
  assert.equal(refresh().length, 1, "One 15-second refresh for the current editor")
  refresh()[0]!.run()
}
const events = new EventTarget()
Object.assign(globalThis, {
  WebSocket: Socket, document: new EventTarget(), location: { protocol: "https:", host: "ichor.invalid" },
  addEventListener: events.addEventListener.bind(events),
  fetch: async () => new Response("", { status: 400 }),
  setInterval(run: () => void, every: number) { intervals.set(++clock, { every, run }); return clock },
  clearInterval(id: number) { intervals.delete(id) },
})
const retry = connect({
  mark: () => "",
  receive(data, ready) { if (data === "hello") ready() },
  ready() {}, lost() {}, report() {},
})

const first = sockets[0]!
const inbox = questionDraftKey("q-q1", "owner")
const map = questionDraftKey("god:fix-q-2", "owner")
const quest = "help:q:2"
const chat = "reply:lantern:ask-q-q1"
const root = Object.assign(new EventTarget(), { value: "Draft text", choices: ["Private choice"] }) as unknown as HTMLElement
setQuestionDraft(inbox, "Draft text")
beginAnswer(inbox, root)
first.expect()
first.hello()
first.expect(inbox)
root.dispatchEvent(new Event("blur"))
beginAnswer(inbox, root)
tick()
first.expect(inbox)
assert.equal(activeAnswer()?.root, root)
beginAnswer(map, root)
endAnswer(inbox)
tick()
first.expect(map, map)
beginAnswer(quest, root)
first.expect(quest)
first.close()
assert.equal(refresh().length, 0)
assert.equal(activeAnswer()?.key, quest)
first.expect() // Connection loss is not an intentional exit.

retry()
const second = sockets[1]!
first.hello()
second.expect()
second.hello()
second.expect(quest)
second.hello() // A replacement snapshot must not accumulate subscriptions.
second.expect(quest)
tick()
second.expect(quest)
beginAnswer(chat, root)
tick()
second.expect(chat, chat)
assert.equal(getQuestionDraft(inbox), "Draft text")
endAnswer(chat)
endAnswer(chat)
second.expect(null)
assert.equal(refresh().length, 0)
assert.equal(activeAnswer(), undefined)
first.expect()
console.log("Inbox, map, quest and targeted chat sent only editor keys. Blur and reconnect preserved the draft. Exit stopped refreshes.")
