/** A real phone page over a bad line: slow, broken, and asleep. `bun deploy/bad-line.ts` prints how long it takes until everything is right again. */
import { startLive } from "./live-kit.ts"
import { launchPage } from "./page-kit.ts"
const word = () => Math.random().toString(36).slice(2, 9)
const words = (n: number) => Array.from({ length: n }, word).join(" ")
const quest = Array.from({ length: 64 }, (_, n) => ({ id: `q${n}`, n: n + 1, project: "harbor", title: `Quest ${n}`, words: [], state: "delivered", at: n + 1, round: 0, by: "mem", goal: words(700), report: { short: words(20), text: words(1_500), suggests: [], parts: [] } }))
const x = await startLive({ quest }, true)
if (!x) throw new Error("There is no Python here.")

type Side = { write(d: Uint8Array): number; end(): void }
type Line = { rate: number; delay: number; silent: boolean; shut: boolean }
const line: Line = { rate: Infinity, delay: 0, silent: false, shut: false }
let bytes = 0
/** Passes bytes on after a delay, not faster than the line. What comes while it is silent is lost, as with a phone that is away. */
function pass(to: () => Side | undefined, count: boolean) {
  let free = 0, dead = false
  const queue: { at: number; d: Uint8Array }[] = []
  const go = () => { while (queue[0] && queue[0].at <= performance.now()) { let { d } = queue.shift()!; const n = to()?.write(d) ?? d.length; if (n < d.length) { queue.unshift({ at: performance.now() + 5, d: d.slice(Math.max(0, n)) }); break } } if (queue[0]) setTimeout(go, Math.max(1, queue[0].at - performance.now())) }
  return (d: Uint8Array) => {
    if (line.silent) dead = true
    if (dead) return
    if (count) bytes += d.length
    for (let i = 0; i < d.length; i += 4_096) { const part = d.slice(i, i + 4_096), now = performance.now(); free = Math.max(free, now) + part.length / line.rate * 1000; queue.push({ at: free + line.delay, d: part }) }
    if (queue.length) setTimeout(go, 0)
  }
}
const open = new Set<Side>()
const gate = Bun.listen<{ out?: Side; up?: (d: Uint8Array) => void; early: Uint8Array[] }>({
  hostname: "127.0.0.1", port: 0,
  socket: {
    async open(s) {
      if (line.shut) return void s.end()
      s.data = { early: [] }; open.add(s as never)
      const down = pass(() => s as never, true), up = pass(() => s.data.out, false)
      s.data.up = up
      const out = await Bun.connect({ hostname: "127.0.0.1", port: x.port, socket: { data(_, d) { down(new Uint8Array(d)) }, close() { if (!line.silent) setTimeout(() => s.end(), 300 + line.delay) }, error() {} } })
      s.data.out = out as never; open.add(out as never)
      for (const d of s.data.early) up(d)
      s.data.early = []
    },
    data(s, d) { const b = new Uint8Array(d); if (s.data?.out) s.data.up!(b); else s.data?.early.push(b) },
    close(s) { s.data?.out?.end() }, error() {},
  },
})
const p = await launchPage({ viewport: "phone" })
const url = `http://127.0.0.1:${gate.port}`, other = x.socket("owner", "")
let n = 0
const say = () => { const text = `News number ${++n}`; other.send("say", { id: Date.now().toString(16).padStart(12, "0") + String(n).padStart(12, "0"), project: "harbor", text, media: [] }); return text }
const sees = async (text: string, from: number, ms = 40_000) => { await p.waitFor(`document.body?.innerText.includes(${JSON.stringify(text)})`, { timeout: ms, interval: 5 }); return performance.now() - from }
const report = (what: string, ms: number, b?: number) => console.log(`${what}: ${(ms / 1000).toFixed(2)} s${b === undefined ? "" : `, ${(b / 1000).toFixed(0)} kB over the line`}`)
try {
  await other.until("a start", m => m.hello)
  await p.cdp("Network.setCookie", { name: "ichor", value: "mem", url })
  await p.goto(`${url}/#w/harbor/chat`); await sees("How is the pier?", performance.now(), 15_000)
  let t = performance.now(), text = say(); report("a good line, a message of somebody else", await sees(text, t))

  Object.assign(line, { rate: 200_000, delay: 150 })
  t = performance.now(); text = say(); report("a slow line (200 kB/s, 300 ms there and back), a message", await sees(text, t))

  // One's own message, on one's own page. Measured in the page itself, from the tap to the next picture that shows it.
  await p.eval(`(() => { const t = document.querySelector("textarea"); t.focus(); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(t, "My own words"); t.dispatchEvent(new Event("input", { bubbles: true })) })()`)
  await Bun.sleep(200)
  report("one's own message on one's own page, on the slow line", await p.eval<number>(`new Promise(done => { const t = performance.now(); new MutationObserver((ms, o) => { if (ms.some(m => [...m.addedNodes].some(n => n.textContent?.includes("My own words")))) { o.disconnect(); done(performance.now() - t) } }).observe(document.body, { childList: true, subtree: true }); document.querySelector('button[aria-label="Send"]').click() })`))

  const cut = () => { for (const s of open) s.end(); open.clear() }
  bytes = 0; cut(); text = say(); t = performance.now(); report("the slow line breaks, until everything is right again", await sees(text, t), bytes)

  Object.assign(line, { rate: Infinity, delay: 10 })
  line.shut = true; cut(); await Bun.sleep(4_000); text = say(); line.shut = false; bytes = 0; t = performance.now()
  await p.eval(`dispatchEvent(new Event("online"))`); report("no connection for 4 s, from the moment it is back", await sees(text, t), bytes)

  line.silent = true; await Bun.sleep(1_000); text = say(); await Bun.sleep(1_000); line.silent = false; bytes = 0; t = performance.now()
  await p.eval(`document.dispatchEvent(new Event("visibilitychange"))`); report("asleep for a moment, the connection silently dead, from waking up", await sees(text, t), bytes)

  line.silent = true; await Bun.sleep(16_000); text = say(); await Bun.sleep(300); line.silent = false; bytes = 0; t = performance.now()
  await p.eval(`document.dispatchEvent(new Event("visibilitychange"))`); report("asleep for longer, from waking up", await sees(text, t), bytes)
} finally { await p.close(); gate.stop(true); other.close(); await x.close() }
process.exit(0)
