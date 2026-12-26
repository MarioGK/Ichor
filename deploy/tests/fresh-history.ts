/** Pending messages belong in the snapshot without skipping the pages between them and today. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { Message } from "../../src/types.ts"

const home = mkdtempSync("/tmp/ichor-fresh-history-")
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
Object.assign(process.env, { ICHOR_HOME: home, ICHOR_TEST: "1", ICHOR_DEV: "1" })

const owner = { id: "owner", owner: true, session: "o" }
const guest = { id: "guest", owner: false, session: "g" }
const base = 1_760_000_000_000
const ids = (messages: Message[]) => messages.map(m => m.id).sort()
const inChat = (messages: Message[]) => messages.filter(m => m.project === "shared")

try {
  const { connect, docsFor, older } = await import("../../src/shared.ts")
  const { save, savePeople, remove, all } = await import("../../src/store.ts")
  for (const role of ["owner", "guest"] as const) {
    save("user", { id: role, name: role, role, email: role + "@example.com", at: base })
  }
  const models = { god: "test", leader: "test", party: "test", judge: "test", helper: "test" }
  for (const id of ["shared", "private"]) {
    save("project", { id, name: id, url: "https://example.invalid/" + id, branch: "main", rule: "any", servers: [], push: "ask", models })
  }
  savePeople("shared", [guest.id], [])
  function put(n: number, fields: Partial<Message> = {}) {
    return save("message", { id: "m" + n, project: "shared", from: "god", text: "Message " + n, at: base + n, ...fields })
  }
  for (let n = 1; n <= 670; n++) put(n)
  const note = put(8, { from: "you", note: "open" })
  put(9, { from: "you", note: "done" })
  put(10, { from: "you", note: "open", todo: { id: "todo", why: "time" } })
  put(660, { id: "wake", from: "you", note: "open", wake: { quest: "q", n: 1 } })
  const wish = { key: "wish", kind: "wish", why: "help", text: "try", state: "open" } as const
  put(20, { suggest: wish, text: "Open the thread in T3 Code" })
  put(21, { suggest: { ...wish, state: "no" } })
  put(22, { suggest: { ...wish, state: "done" } })
  put(23, { suggest: { kind: "rule", key: "rule", why: "private", place: "here", old: "old", state: "open" } })
  put(600, { suggest: wish })
  put(610, { from: "you", note: "open" })
  for (let n = 1; n <= 310; n++) put(n, { id: "p" + n, project: "private", at: base + 1000 + n })
  put(1, { id: "p1", project: "private", from: "you", note: "open" })

  const snapshot = docsFor(owner).message
  const chat = inChat(snapshot)
  assert(chat.some(m => m.id === note.id), "docsFor omitted the open note beyond the newest 300")
  assert.deepEqual(ids(chat), ["m8", "m20", "m23", ...Array.from({ length: 300 }, (_, i) => "m" + (371 + i))].sort())
  assert.equal(chat.find(m => m.id === "m20")?.text, "Open the agent")
  assert.equal(snapshot.length, 303 + 301)
  assert(snapshot.some(m => m.id === "p1"))
  const restricted = docsFor(guest).message
  assert.equal(restricted.length, 300)
  assert(restricted.every(m => m.project === "shared" && m.at >= base + 371 && !m.suggest && !m.wake))
  assert.equal(docsFor({ ...guest, id: "outsider" }).message.length, 0)
  assert.throws(() => older(guest, "private", base + 2000, "p1"))
  assert.deepEqual(older(guest, "shared", base + 371, "m23"), [])
  assert(!older(guest, "shared", base + 371, "m8").some(m => m.id === "m10" || m.suggest))
  console.log("Owner snapshot includes 300 recent messages plus 3 pending in shared and 300 plus 1 in private. Guest sees 300.")

  // Only the wire is stubbed. The hello, missed changes, pages and browser merge are real.
  let socket: Socket
  class Socket {
    readyState = 1
    onopen?: () => void
    onmessage?: (event: { data: string }) => void
    constructor() { socket = this }
    send() {}
  }
  const addEventListener = () => {}
  Object.assign(globalThis, {
    WebSocket: Socket, location: { protocol: "http:", host: "example.invalid" },
    window: { addEventListener }, document: { addEventListener }, addEventListener,
  })
  const live = await import("../../src/web/live.ts")
  socket!.onopen?.()
  async function receive(data: unknown) {
    const flushed = new Promise<void>(resolve => {
      const off = live.onLive(() => { off(); resolve() })
    })
    socket.onmessage!({ data: JSON.stringify(data) })
    await flushed
    const state = live.liveSnapshot()
    assert.equal(new Set(ids(state.message)).size, state.message.length)
    return state
  }
  async function hello(since?: string) {
    const peer = connect(owner, () => {}, () => {}, since)
    const mark = peer.mark()
    peer.off()
    assert.equal("more" in peer.start, !!since)
    await receive({ hello: "test", ...peer.start })
    return mark
  }
  async function page(target: { to?: string; since?: number } = {}) {
    const before = live.liveSnapshot().historyStart!.shared!
    assert(live.order("older", { project: "shared", before, ...target }))
    return receive({ older: older(owner, "shared", before, target.to, target.since) })
  }
  await hello()
  assert.deepEqual(live.liveSnapshot().historyStart, { shared: base + 371, private: base + 1011 })
  assert.equal((await page({ to: "m100" })).historyStart?.shared, base + 80)
  assert.equal((await page({ since: base + 40 })).historyStart?.shared, base + 21)
  assert.equal((await page({ to: "missing" })).first.shared, undefined)

  const mark = await hello()
  assert.equal((await page()).historyStart?.shared, base + 71)
  save("message", { ...note, note: "done" })
  put(20, { suggest: { ...wish, state: "done" } })
  remove("message", "m23")
  await hello(mark)
  const back = live.liveSnapshot()
  assert.equal(back.message.find(m => m.id === note.id)?.note, "done")
  assert.equal(back.message.find(m => m.id === "m20")?.suggest?.state, "done")
  assert(!back.message.some(m => m.id === "m23"))
  assert.deepEqual(back.historyStart, { shared: base + 71, private: base + 1011 })
  const full = await page()
  assert.equal(full.historyStart?.shared, base + 1)
  assert.deepEqual(ids(inChat(full.message)), ids(inChat(all("message")).filter(m => !m.wake)))
  assert.equal(full.first.shared, undefined)
  assert.equal((await page()).first.shared, true)
  await hello()
  assert.equal(live.liveSnapshot().first.shared, undefined)
  assert.equal(live.liveSnapshot().historyStart?.shared, base + 371)
  assert.equal(inChat(live.liveSnapshot().message).length, 300)
  console.log("Targeted and ordinary pages, offline resolution, removal and reconnect preserve contiguous history and unique IDs.")
} finally {
  rmSync(home, { recursive: true, force: true })
}
