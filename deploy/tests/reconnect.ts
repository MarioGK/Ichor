/** A page whose connection broke says so and connects again by itself, and a change on its way gets its answer. */
function need(ok: unknown, what: string): asserts ok { if (!ok) throw new Error(what) }
const sockets: Fake[] = []
class Fake {
  readyState = 0
  onopen?: () => void; onclose?: () => void; onmessage?: (e: { data: string }) => void
  constructor() { sockets.push(this) }
  send() {}
  close() { this.readyState = 3; this.onclose?.() }
}
const on = new EventTarget(), page = Object.assign(new EventTarget(), { hidden: false, documentElement: { dataset: {} } })
Object.assign(globalThis, {
  window: globalThis, document: page, WebSocket: Fake, location: { protocol: "https:", host: "ichor.invalid", hash: "" },
  addEventListener: on.addEventListener.bind(on), removeEventListener: on.removeEventListener.bind(on), fetch: async () => new Response("", { status: 400 }),
})
const broke: string[] = []
process.on("uncaughtException", e => { broke.push(String(e)) })

const { change } = await import("../../src/web/live.ts")
const first = sockets[0]
need(first, "The page opens no connection")
first.readyState = 1; first.onopen?.(); first.onmessage?.({ data: JSON.stringify({ hello: "a", mark: "m", me: { id: "o", role: "owner" }, docs: {} }) })
const answer = change("project", { id: "p", name: "x" })
try { first.close() } catch (e) { broke.push(String(e)) }
for (const end = Date.now() + 5_000; Date.now() < end && sockets.length < 2; await Bun.sleep(20));
need(!broke.length, `The page breaks when its connection ends: ${broke[0]}`)
need(sockets.length === 2, "The page does not connect again")
const a = await Promise.race([answer, Bun.sleep(1_000).then(() => undefined)])
need(a && !a.ok && a.offline, `A change on its way hears nothing: ${JSON.stringify(a)}`)
console.log("A broken connection comes back by itself.")
process.exit(0)
<<<<<<< HEAD

=======
>>>>>>> origin/main
export {}
