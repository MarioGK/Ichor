import { providerScript, providerSignal, type ProviderSignal } from "./provider-signal.ts"
import { join } from "node:path"
import type { Stalls } from "./proof-pressure.ts"
import { heardLoad, link, setHears } from "./servers.ts"
import { all, get, show } from "./store.ts"
import type { Run, Server } from "./types.ts"

const SILENT_MS = 8_000
const CHECK_MS = 5 * 60_000
const FORGET_MS = 10 * 60_000
const DISTRUST_MS = 10 * 60_000
const AGAIN_MS = [1_000, 2_000, 5_000, 15_000, 60_000]
const MOST = 16_000_000

export type Word = { provider?: ProviderSignal; state: string; runs: number; role?: string; text?: string; at: number }
export type Saying = { thread: string; item: string; runs: number; text: string }
type Watch = { n: number; say: boolean; wanted: number; checked: number; word?: Word; saying?: Saying }
type Raw = Stalls & { sampledAt?: number; average: number; cores: number; ticks: number[]; free: number; total: number; disk: number; t3: boolean }
type Line = { server: string; send(x: object): void; end(): void; last: number; open: boolean; proven: boolean; wrong: number }

const lines = new Map<string, Line>()
const tries = new Map<string, number>()
const distrusted = new Map<string, number>()
const watches = new Map<string, Map<string, Watch>>()
const watchesOf = (server: string) => { let m = watches.get(server); if (!m) watches.set(server, m = new Map()); return m }

const enders = new Set<(r: { server: string; thread: string }) => void>()
export const onEnd = (f: (r: { server: string; thread: string }) => void) => (enders.add(f), () => void enders.delete(f))
const sayers = new Set<(s: Saying) => void>()
export const onSaying = (f: (s: Saying) => void) => (sayers.add(f), () => void sayers.delete(f))
const loads = new Set<(server: string, raw: Raw) => void>()
export const onLoad = (f: (server: string, raw: Raw) => void) => (loads.add(f), () => void loads.delete(f))
const tell = <A extends unknown[]>(all: Set<(...a: A) => void>, ...a: A) => { for (const f of all) try { f(...a) } catch (e) { console.error("Somebody could not take what was heard", e) } }

const alive = (l: Line | undefined): l is Line => !!l?.open && Date.now() - l.last < SILENT_MS
const trusted = (server: string) => (distrusted.get(server) ?? 0) < Date.now()

export const hears = (server: string) => alive(lines.get(server))

export function heard(r: Pick<Run, "server" | "thread">): Word | undefined {
  const l = lines.get(r.server), all = watchesOf(r.server), now = Date.now()
  let w = all.get(r.thread)
  if (!w) {
    all.set(r.thread, w = { n: 1, say: false, wanted: now, checked: 0 })
    if (alive(l)) l.send({ id: r.thread, n: w.n })
  }
  w.wanted = now
  if (!alive(l) || !l.proven || !trusted(r.server) || !w.word) return
  if (w.word.state === "busy") return now - w.checked < CHECK_MS ? w.word : undefined
  return w.word.state === "done" && w.word.role === "assistant" && w.word.text && now - Math.max(w.checked, w.word.at) < CHECK_MS ? w.word : undefined
}
export const word = (r: Pick<Run, "server" | "thread">) => watches.get(r.server)?.get(r.thread)?.word

export function compare(r: Pick<Run, "server" | "thread">, before: Word | undefined, real: { state: string; text: string; runCount?: number; updatedAt?: string }) {
  const l = lines.get(r.server), w = watches.get(r.server)?.get(r.thread)
  if (!l || !w || !before || w.word !== before || real.state === "unknown") return
  w.checked = Date.now()
  if (before.state !== "busy" && before.state !== "done") return
  if (before.state === "done" && before.role !== "assistant") return
  if (before.state === "done" && real.state === "busy") {
    const updated = real.updatedAt ? Date.parse(real.updatedAt) : NaN
    if (Number.isFinite(updated) && updated >= before.at - 5_000) return
  }
  const same = before.state === real.state && (real.runCount ?? before.runs) === before.runs && (real.state !== "done" || real.text === before.text)
  if (same) { l.wrong = 0; l.proven = true; return }
  if (++l.wrong < 2) return
  distrusted.set(r.server, Date.now() + DISTRUST_MS)
  l.proven = false; l.wrong = 0
  say(r.server, "What was heard from T3 Code was not what it shows.")
}

export function unsure(r: Pick<Run, "server" | "thread">) {
  const w = watches.get(r.server)?.get(r.thread), l = lines.get(r.server)
  if (!w) return
  w.n++; w.word = undefined; w.saying = undefined
  if (alive(l)) l.send({ id: r.thread, n: w.n, say: w.say })
}

export function aloud(r: Pick<Run, "server" | "thread">, on: boolean) {
  const all = watchesOf(r.server), l = lines.get(r.server)
  let w = all.get(r.thread)
  if (!w) { if (!on) return; all.set(r.thread, w = { n: 1, say: false, wanted: Date.now(), checked: 0 }) }
  if (on) w.wanted = Date.now()
  if (w.say === on) return
  w.say = on; w.saying = undefined
  if (alive(l)) l.send({ id: r.thread, n: w.n, say: on })
}

function say(server: string, why?: string) {
  const s = get("server", server)
  if (!s || s.quiet === why) return
  const { quiet: _, ...rest } = s
  show("server", why ? { ...rest, quiet: why } : rest)
}

export function take(server: string, l: Line, text: string) {
  let x: { provider?: unknown; hi?: string; no?: string; load?: Raw; id?: string; n?: number; state?: string; runs?: number; role?: string; text?: string; say?: string; from?: number }
  try { x = JSON.parse(text) } catch { return }
  if (!x || typeof x !== "object") return
  l.last = Date.now()
  if (x.hi !== undefined) {
    l.open = true
    l.send({ clock: Date.now() })
    for (const [id, w] of watchesOf(server)) { w.word = undefined; w.saying = undefined; l.send({ id, n: w.n, say: w.say }) }
    return
  }
  if (x.no !== undefined) { say(server, x.no.slice(0, 300)); return l.end() }
  if (x.load) {
    l.send({ clock: Date.now() })
    tries.delete(server)
    if (trusted(server)) say(server)
    return tell(loads, server, x.load)
  }
  if (!x.id) return
  const w = watches.get(server)?.get(x.id)
  if (!w) return
  if (x.say !== undefined) {
    const old = w.saying?.item === x.say && w.saying.text.length >= (x.from ?? 0) ? w.saying.text.slice(0, x.from) : x.from ? undefined : ""
    if (old === undefined || !w.say) return
    w.saying = { thread: x.id, item: x.say, runs: x.runs ?? 0, text: old + (x.text ?? "") }
    return tell(sayers, w.saying)
  }
  if (x.n !== w.n || !x.state) return
  const provider = x.state === "busy" && providerSignal(x.provider, x.runs)
  w.word = { ...(provider && { provider }), state: x.state, runs: x.runs ?? 0, role: x.role, text: x.text, at: Date.now() }
  if (x.state !== "busy") tell(enders, { server, thread: x.id })
}

async function connect(s: Server) {
  const script = await providerScript() + "\n" + await Bun.file(join(import.meta.dir, "hear.py")).text()
  const p = link(s, `p=\${ICHOR_PYTHON:-python3}; "$p" -c '' 2>/dev/null || { echo '{"no":"There is no Python on this server."}'; exit 3; }\nexec "$p" -I -u -c "$HEAR"`, { HEAR: script })
  const l: Line = {
    server: s.id, last: Date.now(), open: false, proven: false, wrong: 0,
    send: x => { try { p.write(`${JSON.stringify(x)}\n`) } catch { l.end() } },
    end: () => p.end(),
  }
  lines.set(s.id, l)
  let rest = ""
  try {
    for await (const part of p.lines()) {
      if (lines.get(s.id) !== l) break
      rest += part
      if (rest.length > MOST) break
      const all = rest.split("\n")
      rest = all.pop()!
      for (const line of all) if (line.startsWith("{")) take(s.id, l, line)
    }
  } catch (e) { console.error(`Hearing ${s.id}:`, e instanceof Error ? e.message : e) }
  finally {
    p.end()
    if (lines.get(s.id) === l) lines.delete(s.id)
  }
}

const connecting = new Set<string>()
export async function hearing(signal?: AbortSignal): Promise<void> {
  signal?.addEventListener("abort", () => {
    for (const line of lines.values()) line.end()
    lines.clear()
  }, { once: true })
  while (!signal?.aborted) {
    for (const [id, l] of lines) {
      const s = get("server", id)
      if (s?.on && Date.now() - l.last < SILENT_MS * (l.open ? 1 : 2)) continue
      l.end(); lines.delete(id)
    }
    for (const s of servers()) {
      if (connecting.has(s.id)) continue
      connecting.add(s.id)
      const n = tries.get(s.id) ?? 0
      tries.set(s.id, n + 1)
      void connect(s).catch(e => console.error(`Hearing ${s.id}:`, e)).then(async () => {
        const now = get("server", s.id)
        if (!signal?.aborted && now?.on && !now.quiet) say(s.id, "The connection ended. It is made again.")
        await Bun.sleep(AGAIN_MS[Math.min(n, AGAIN_MS.length - 1)]!)
      }).finally(() => connecting.delete(s.id))
    }
    for (const [server, all] of watches) for (const [id, w] of all) if (Date.now() - w.wanted > FORGET_MS) {
      all.delete(id)
      const l = lines.get(server)
      if (alive(l)) l.send({ id, drop: true })
    }
    await Bun.sleep(1_000)
  }
}
const servers = () => all("server").filter(s => s.on && !s.rented && !s.agent?.only)

let wake = () => {}
export const wakeEngine = () => wake()
onEnd(wakeEngine)
export function ended(ms: number, runTick?: () => void) {
  const changed = new Promise<void>(done => { wake = done })
  runTick?.()
  return Promise.race([Bun.sleep(ms), changed]).then(() => Bun.sleep(20))
}

onLoad(heardLoad)
setHears(hears)
