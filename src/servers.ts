/** The pool: runs commands on a server, measures its load, and chooses where the next work goes. */
import { AsyncLocalStorage } from "node:async_hooks"
import { seraphRuns } from "./seraphim.ts"
import { noteRepairRead } from "./repair-evidence.ts"
import { allowed, disconnectedOnlyAgent, forGods, LEAST_DISK_GB, worker } from "./server-role.ts"
import { answers, readModelSupport, rentedCan, wished } from "./rent-models.ts"
import { exec, wanted } from "./agent37.ts"
import { firstGroup } from "./first.ts"
import { keyNow } from "./rent-keys.ts"
import { rentOf, rentWait, settings } from "./rent-money.ts"
import { COMING } from "./rent-words.ts"
import { best as bestOf, paidFits } from "./spread.ts"
import { unmatchedRequests } from "./worker-demand.ts"
import { privateTable } from "./private-store.ts"
import { all, get, home, show } from "./store.ts"
import type { Load, Project, Run, Server, WaitCause } from "./types.ts"
import { holdBuilds, pressured, type Stalls } from "./proof-pressure.ts"
import { measured, observe, usable } from "./startup-memory.ts"
import { AGENT_GB, memoryHeadroom } from "./agent-memory.ts"
import { illWait, isIll, shuns } from "./ill.ts"
import { waitUpTo } from "./wait-up-to.ts"

const MEASURE_MS = 5_000
export { LEAST_DISK_GB }
/** Work that has just begun is not in the numbers yet. */
const WARMING_MS = 60_000
/** So many threads are being started at the same moment on one server, so that git, ssh and T3 Code keep up. The others follow in seconds. */
const WAVE = 6
/** What the page says when memory holds new agents back. */
export const SHORT_MEMORY = "The servers are short of memory. It starts as soon as some is free."
/** What the page says when another quest holds a short priority claim on the free servers. */
export const PRIORITY_WAIT = "Waiting for a quest that goes first."
const WANTING_MS = 15_000

export type Ran = { ok: boolean; out: string; err: string; lost?: boolean; notStarted?: true }
export type AgentRunner = (server: Server, script: string, env: Record<string, string>, input: string, ms: number, recheck?: () => void) => Promise<Ran | undefined>
/** Runs a command through a connected machine agent. Set by `agents.ts`, which needs `t3.ts` -> `servers.ts`. */
export const byAgent: { run?: AgentRunner } = {}

// Nested thread and checkout reads must use the original connection. Never
// request a wake or fall back to rental exec during a capture.
export const captureWindow = new AsyncLocalStorage<{ server: string; guard: () => void; until: number }>()

/** The command line that runs a script on an own server, and what has to come first on its stdin. */
function command(server: Server, script: string, env: Record<string, string>, ms?: number, dedicated = false) {
  const quote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`
  const exports = Object.entries(env).map(([k, v]) => {
    if (!/^[A-Za-z_]\w*$/.test(k)) throw new Error(`"${k}" is no name for a variable.`)
    return `export ${k}=${quote(v)}\n`
  }).join("")
  // The script and its env come first on stdin, the input after them. So the command line is short and the same
  // for every login shell (gamma and delta have fish), and no text in it can be read by the outer shell.
  const payload = Buffer.from(exports + script).toString("base64")
  const limit = ms === undefined ? [] : ["timeout", "-k", "5", `${Math.ceil(ms / 1000)}`]
  const line = `eval "$(head -c ${payload.length} | base64 -d)"`
  const sshOpts = dedicated
    ? ["-o", "BatchMode=yes", "-o", "ConnectTimeout=6", "-o", "ServerAliveInterval=10", "-o", "ServerAliveCountMax=3", "-o", "ControlMaster=no", "--"]
    : ["-o", "BatchMode=yes", "-o", "ConnectTimeout=6", "-o", "ServerAliveInterval=10", "-o", "ServerAliveCountMax=3", "-o", "ControlMaster=auto", "-o", `ControlPath=${home}/ssh-%C`, "-o", "ControlPersist=600", "--"]
  const cmd = server.ssh
    ? ["ssh", ...sshOpts, server.ssh, `${limit.map(x => `${x} `).join("")}bash -lc '${line}'`]
    : [...limit, "bash", "-lc", line]
  return { cmd, payload }
}

/** A script that stays: what it prints comes as it is printed, and lines can be given to it until it ends. */
export function link(server: Server, script: string, env: Record<string, string> = {}) {
  const { cmd, payload } = command(server, script, env, undefined, true)
  const p = Bun.spawn(cmd, { stdin: "pipe", stdout: "pipe", stderr: "pipe", detached: true })
  let over = false
  let stderrTail = ""
  const errDone = (async () => {
    const reader = p.stderr.getReader(), decoder = new TextDecoder()
    for (let x = await reader.read(); !x.done; x = await reader.read()) {
      stderrTail = (stderrTail + decoder.decode(x.value, { stream: true })).slice(-2048)
    }
  })().catch(() => {})
  void p.exited.then(async code => {
    await waitUpTo(errDone, 500)
    const tail = stderrTail.trim()
    if (!over && (code !== 0 || tail)) {
      console.warn(`link(${server.id}) exited ${code}${tail ? `: ${tail.split("\n").slice(-4).join(" | ")}` : ""}`)
    }
  })
  const write = (text: string) => { p.stdin.write(text); void Promise.resolve(p.stdin.flush()).catch(() => {}) }
  write(payload)
  return {
    write,
    async *lines() {
      const decoder = new TextDecoder()
      const reader = p.stdout.getReader()
      for (let x = await reader.read(); !x.done; x = await reader.read()) yield decoder.decode(x.value, { stream: true })
    },
    end() {
      if (over) return
      over = true
      try { void Promise.resolve(p.stdin.end()).catch(() => {}) } catch {}
      // The helper ends when its stdin does. This is for a connection that hangs.
      setTimeout(() => { if (p.exitCode === null && p.signalCode === null) try { process.kill(-p.pid, "SIGKILL") } catch {} }, 2_000).unref()
    },
  }
}

/**
 * Runs a bash script in a login shell on a server. Everything that varies goes in as `env`, never into the script.
 * A value of `env` must stay under 128 KB, because programs that the script starts inherit it; more goes into `input`.
 */
export async function run(server: Server, script: string, env: Record<string, string> = {}, input = "", ms = 60_000, recheck?: () => void): Promise<Ran> {
  const window = captureWindow.getStore()
  if (window?.server === server.id) {
    const check = () => { window.guard(); recheck?.() }
    check()
    try {
      const result = await byAgent.run?.(server, script, env, input, Math.min(ms, window.until - Date.now()), check)
      return result ?? { ok: false, out: "", err: "Original agent unavailable.", notStarted: true }
    } catch (error) {
      noteRepairRead(error) // cli converts exceptions to plain command failures.
      throw error
    }
  }
  if (server.rented) {
    const at = get("server", server.id)?.rented?.state ?? server.rented.state
    if (at === "asleep" || at === "leaving") {
      if (at === "asleep") wanted.add(server.rented.instance)
      return { ok: false, out: "", err: "This rented machine sleeps.", notStarted: true }
    }
  }
  // An explicit exit in a login shell runs ~/.bash_logout. With set -e, a
  // failing clear_console there turns successful pickups into silent failures.
  // Keep the login environment but let the command own its exit status.
  if (/\bexit\b/.test(script)) script = `(\n:\n${script}\n)`
  const viaAgent = byAgent.run ? await byAgent.run(server, script, env, input, ms, recheck) : undefined
  if (viaAgent !== undefined) return viaAgent
  recheck?.()
  if (server.agent?.only || get("server", server.id)?.agent?.only || server.ssh?.endsWith(".invalid")) {
    return { ok: false, out: "", err: "The Ichor agent there is not connected.", notStarted: true }
  }
  if (server.rented) return exec(server.rented.instance, script, env, input, ms, recheck)
  const { cmd, payload } = command(server, script, env, ms)
  const p = Bun.spawn(cmd, { stdin: new TextEncoder().encode(payload + input), stdout: "pipe", stderr: "pipe", detached: true })
  const out = drain(p.stdout), err = drain(p.stderr)
  // The far side ends itself; this is for a connection that hangs.
  let timedOut = false
  const late = setTimeout(() => {
    timedOut = true
    try {
      if (server.ssh) p.kill("SIGKILL")
      else process.kill(-p.pid, "SIGKILL")
    } catch {}
  }, ms + 10_000)
  const code = await p.exited
  clearTimeout(late)
  const [o, e] = await Promise.all([out(), err()])
  const tail = e.trim().split("\n").slice(-4).join("\n")
  return { ok: code === 0, out: o, err: code === 124 || timedOut ? "It took too long." : tail || (code === 137 ? "The command was killed (exit 137)." : "") }
}

/** Reads a pipe, but does not wait for a program that was left behind and still holds it. */
function drain(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader(), decoder = new TextDecoder()
  let text = ""
  const done = (async () => {
    for (let x = await reader.read(); !x.done; x = await reader.read()) if (text.length < 8_000_000) text += decoder.decode(x.value, { stream: true })
  })().catch(() => {})
  return async () => {
    await waitUpTo(done, 2_000)
    reader.cancel().catch(() => {})
    return text
  }
}

// The load average also counts what only waits: with many short processes it said "full" while two thirds of the cores were idle.
const MEASURE = `cpu() { awk '/^cpu /{t=0; for (i=2;i<=9;i++) t+=$i; print t-$5-$6, t; exit}' /proc/stat; }
a=$(cpu); sleep 1; b=$(cpu)
echo "@load $(cut -d' ' -f1 /proc/loadavg) $(nproc) $a $b"
awk '/^MemTotal/{t=$2} /^MemAvailable/{a=$2} END{print "@mem", a, t}' /proc/meminfo
awk '/^full avg10=/{print "@memoryFull", substr($2,7)}' /proc/pressure/memory 2>/dev/null || true
awk '/^some avg10=/{print "@cpuSome", substr($2,7)}' /proc/pressure/cpu 2>/dev/null || true
echo "@disk $(df -Pk "$HOME" | awk 'NR==2{print $4}')"
echo "@t3 $(curl -s -m 3 -o /dev/null -w '%{http_code}' http://127.0.0.1:3773/)"`

/** How many cores really work, evened out with the measure before. Only a load of several times the cores counts by itself. */
export function busyCores(cores: number, average: number, ticks: number[], before?: number): number {
  const [busy0, all0, busy1, all1] = ticks
  const span = (all1 ?? NaN) - (all0 ?? NaN)
  if (!(span > 0)) return average
  const now = Math.max(0, Math.min(1, ((busy1 ?? 0) - (busy0 ?? 0)) / span)) * cores
  return Math.max(before === undefined ? now : (now + before) / 2, average > cores * 3 ? average / 3 : 0)
}

// Active turns are left out: T3 Code's command line lists threads of one project at a time, over a second for each.
async function measure(s: Server): Promise<Load | undefined> {
  // A draining worker can report over its existing connection only. Falling
  // back to Agent 37 exec could wake a machine which has since gone to sleep.
  const probe = s.on ? run : byAgent.run
  const r = await probe?.(s, MEASURE, {}, "", 12_000).catch(e => ({ ok: false, out: "", err: String(e) }))
  if (!r) return
  const at = Date.now()
  const line = (name: string) => r.out.match(new RegExp(`^@${name} (.*)$`, "m"))?.[1]?.split(" ") ?? []
  const [average, cores, ...ticks] = line("load"), [free, total] = line("mem"), [disk] = line("disk"), [t3] = line("t3")
  if (!r.ok || !Number(cores) || !free || !total || !disk || !average || !(Number(average) >= 0)) return { at, online: false, cores: 0, load1: 0, freeGb: 0, totalGb: 0, error: r.err || "The server does not answer." }
  const load: Load = { at, online: true, cores: Number(cores), load1: busyCores(Number(cores), Number(average), ticks.map(Number), s.load?.online ? s.load.load1 : undefined), freeGb: Number(free) / 1048576, totalGb: Number(total) / 1048576, diskGb: disk ? Number(disk) / 1048576 : undefined }
  holdBuilds(load, { memoryFull: Number(line("memoryFull")[0]), cpuSome: Number(line("cpuSome")[0]) }, s.load)
  return t3 && t3 !== "000" ? load : { ...load, online: false, error: "T3 Code does not run there." }
}

// Cached readings help locate existing work. They cannot account for a
// build still running on the worker after a controller restart.
const restored = new WeakSet<Load>()
const loadCache = privateTable<{ load: Load }>("server_loads")
const loadCachedAt = new Map<string, number>()
let telemetry: AbortSignal | undefined
function keepLoad(id: string, load: Load) {
  if (telemetry?.aborted || !load.online) return
  const before = get("server", id)?.load
  if (pressured(load) !== pressured(before)) {
    console.info("Worker proof pressure", id, pressured(load) ? "waiting" : "clear",
      Math.round(load.load1), "of", load.cores, "cores busy,", load.freeGb.toFixed(1), "GiB available")
  }
  const now = Date.now()
  if (pressured(load) === pressured(before) && now - (loadCachedAt.get(id) ?? 0) < 10_000) return
  loadCachedAt.set(id, now)
  loadCache.set(id, { load })
}

/** Restores fresh (<60s) server loads cached before restart so Gods and quests never stall on "measuring". */
export function restoreLoads(now = Date.now()) {
  for (const s of all("server")) {
    if (!s.on || s.load) continue
    const saved = loadCache.get(s.id)?.load
    if (saved && usable(saved, now)) {
      const load = { ...saved }
      restored.add(load)
      show("server", { ...s, load })
    }
  }
}

/** What a server says of its load by itself, every two seconds. Then nobody has to ask. */
export function heardLoad(id: string, x: Stalls & { sampledAt?: number; average: number; cores: number; ticks: number[]; free: number; total: number; disk: number; t3: boolean }) {
  const now = get("server", id)
  if (!now?.on) return
  const valid = Number.isFinite(x.average) && x.average >= 0 && Array.isArray(x.ticks) &&
    (x.ticks.length === 0 || x.ticks.length === 4) && x.ticks.every(n => Number.isFinite(n) && n >= 0) &&
    [x.free, x.total, x.disk].every(Number.isFinite)
  const load: Load = {
    at: x.sampledAt === undefined ? Date.now() : x.sampledAt,
    online: valid && x.t3,
    cores: x.cores,
    load1: valid ? busyCores(x.cores, x.average, x.ticks, now.load?.online ? now.load.load1 : undefined) : 0,
    freeGb: x.free / 1048576, totalGb: x.total / 1048576, diskGb: x.disk / 1048576,
    ...(!x.t3 && { error: "T3 Code does not run there." }),
  }
  if (!observe(id, now.load, load, x.sampledAt !== undefined)) {
    // Keep the last timestamp as a replay barrier, without advancing it to
    // receipt time on every rejection for a slightly slower remote clock.
    load.at = now.load?.at ?? 0
    load.online = false
    if (now.load?.proofHoldUntil) load.proofHoldUntil = now.load.proofHoldUntil
  } else holdBuilds(load, x, now.load)
  misses.set(id, load.online ? 0 : 1)
  keepLoad(id, load)
  show("server", { ...now, load })
}
// Hoisted binding (no TDZ) so `hear.ts` can register itself even when evaluated before `servers.ts` in an import cycle.
var hearsByItself: ((server: string) => boolean) | undefined
export function setHears(fn: (server: string) => boolean) { hearsByItself = fn }
/** Servers whose load comes by itself. Set by `hear.ts`, which needs this file. */
/** An open line that brings no load is not enough: on 26 December a machine stood awake without work, because nobody knew how full it was. */
const fresh = (s: Server) => !!s.load && usable(s.load, Date.now())
export const byItself = { hears: (server: string) => (hearsByItself ? hearsByItself(server) : false) }

const misses = new Map<string, number>()
const measuring = new Set<string>()
function canMeasure(s: Server) {
  if (s.rented && s.rented.state !== "awake") return false
  if (!s.rented?.drain) return s.on
  return !s.on && worker(s) && !!s.rented.instance && !!s.rented.project &&
    !!s.agent?.connected && !s.agent.revoked && !!s.agent.joined
}

export async function watchServers(signal?: AbortSignal): Promise<void> {
  telemetry = signal
  while (!signal?.aborted) {
    for (const s of all("server")) {
      // A rented machine that sleeps must not be woken by looking at it.
      if (!canMeasure(s) || measuring.has(s.id) || (byItself.hears(s.id) && fresh(s))) continue
      measuring.add(s.id)
      const startedAt = Date.now()
      void measure(s).then(load => {
        if (signal?.aborted) return
        const now = get("server", s.id)
        if (!load || !now || !canMeasure(now) || now.on !== s.on || now.ssh !== s.ssh ||
            now.rented?.instance !== s.rented?.instance) return
        if (!s.on && (now.agent?.joined !== s.agent?.joined || now.proxied !== s.proxied ||
            now.rented?.made !== s.rented?.made || now.rented?.project !== s.rented?.project ||
            now.rented?.key !== s.rented?.key)) return
        // A live reading may have arrived while this fallback probe was in flight.
        if (now.load && now.load !== s.load && (now.load.at >= load.at || (now.load.online && now.load.at >= startedAt))) return
        // measure() stamps completion of the probe so slow valid replies stay online.
        if (!observe(s.id, now.load, load, true)) load.online = false
        const missed = load.online ? 0 : (misses.get(s.id) ?? 0) + 1
        misses.set(s.id, missed)
        // One miss is not yet a server that is away.
        if (missed === 1 && now.load?.online) return
        if (s.on) keepLoad(s.id, load)
        show("server", { ...now, load })
      }).catch(e => console.error("Measuring", s.id, e)).finally(() => measuring.delete(s.id))
    }
    await Bun.sleep(MEASURE_MS)
  }
}

export { rentedCan }

/** The dedicated T3 server for Gods and Angels. */
export { forGods } from "./server-role.ts"

/** Whether work of this workspace may be there, but for its God. A rented machine works only for the workspace it was made for, whose code and work lie on it. */
export { allowed }

/** Whether new work of this workspace may go there. A machine with a key that the workspace no longer uses only finishes what it has. */
export const takes = (p: Project, s: Server) => allowed(p, s) && (!s.rented || s.rented.key === keyNow(p.id).id)

type Work = { quest?: string; run: Run }
/** Everything that works now, with the quest it belongs to. Runs waiting on an open question take no room. */
function work(): Work[] {
  const over = (id: string) => ["delivered", "stopped", "stuck", "paused", "going"].includes(get("quest", id)?.state ?? "")
  const quests = all("quest")
  const openQuestions = new Set<string>()
  const list: Work[] = []
  const add = (run: Run | undefined, quest?: string) => {
    if (run && !run.ended) list.push({ run, quest })
  }
  for (const p of all("project")) {
    add(p.god)
    add(p.memberGod)
  }
  for (const q of quests) {
    if (q.state !== "delivered" && q.state !== "stopped") {
      for (const x of q.questions ?? []) if (x.state === "open") openQuestions.add(x.thread)
    }
    if (!over(q.id)) {
      add(q.leader, q.id)
      add(q.judge, q.id)
      for (const r of seraphRuns(q)) add(r, q.id)
    }
  }
  for (const t of all("task")) {
    if (t.state !== "running" || over(t.quest)) continue
    add(t.run, t.quest)
    add(t.check, t.quest)
  }
  for (const r of all("routine")) if (r.state === "running") add(r.run)
  const unique = new Map<string, Work>()
  for (const item of list) {
    const { server, thread, started } = item.run
    if (openQuestions.has(thread)) continue
    const key = server + "\0" + thread
    const old = unique.get(key)
    if (!old || started > old.run.started || (started === old.run.started && !old.quest)) unique.set(key, item)
  }
  return [...unique.values()]
}
export const running = (server?: string): Run[] => work().map(x => x.run).filter(r => !server || r.server === server)

const reserved = new Set<{ server: string; quest?: string }>()
/** Memory or disk are so short that work there is in danger. */
export const tight = ({ load: l }: Server) => !!l?.online && (memoryHeadroom(l) < 0 || (l.diskGb !== undefined && l.diskGb < LEAST_DISK_GB))
/** True when only volatile load metrics (`at`, `load1`, `freeGb`, `diskGb`) changed without any status transition. */
export function isPureServerTelemetry(prev: Server | undefined, next: Server): boolean {
  if (!prev?.load || !next.load) return false
  if (prev.on !== next.on || prev.ssh !== next.ssh || prev.only !== next.only || prev.proxied !== next.proxied || prev.quiet !== next.quiet) return false
  if (prev.ill !== next.ill || prev.rented !== next.rented || prev.quietThreads !== next.quietThreads || prev.agent !== next.agent) return false
  const a = prev.load, b = next.load
  return a.online === b.online && pressured(a) === pressured(b) && a.cores === b.cores && a.totalGb === b.totalGb && a.error === b.error && tight(prev) === tight(next)
}
/** Deadband check so tiny load/memory jitter is not pushed over sockets. */
export function telemetryMoved(prev: Load | undefined, next: Load | undefined): boolean {
  if (!prev || !next) return prev !== next
  if (prev.online !== next.online || pressured(prev) !== pressured(next) || prev.cores !== next.cores || prev.totalGb !== next.totalGb || prev.error !== next.error) return true
  return Math.abs(next.load1 - prev.load1) >= 0.05
    || Math.abs(next.freeGb - prev.freeGb) >= 0.1
    || Math.abs((next.diskGb ?? 0) - (prev.diskGb ?? 0)) >= 0.5
}
/** Who works on a server: all agents, those that have just begun, and those of the same quest. */
export function crowd(server: string, quest?: string, load = get("server", server)?.load) {
  return crowds(quest, server, load).get(server) ?? emptyCrowd
}

type Crowd = { agents: number; fresh: number; memoryPending: number; siblings: number }
const emptyCrowd: Crowd = { agents: 0, fresh: 0, memoryPending: 0, siblings: 0 }

/** One snapshot per placement, shared by the capacity check and the scoring pass. */
function crowds(quest?: string, only?: string, load?: Load, now = Date.now(), resuming?: string) {
  const result = new Map<string, Crowd>()
  const count = (server: string, started: number | undefined, theirQuest?: string) => {
    if (only && server !== only) return
    const c = result.get(server) ?? { ...emptyCrowd }
    c.agents++
    const held = started === undefined || !Number.isFinite(started)
    if (held || now - started < WARMING_MS) {
      c.fresh++
      if (held || !measured(server, only ? load : get("server", server)?.load, started, now)) c.memoryPending++
    }
    if (quest && quest === theirQuest) c.siblings++
    result.set(server, c)
  }
  for (const { run, quest: theirQuest } of work()) {
    if (resuming && run.server === only && run.thread === resuming) continue
    // Once answered, a paused Angel still needs a slot before we send the answer.
    if (theirQuest && run.server === "beta-gods" && get("quest", theirQuest)?.questions?.some(
      q => q.thread === run.thread && q.state === "answered" && !q.sent)) continue
    count(run.server, run.started, theirQuest)
  }
  for (const hold of reserved) count(hold.server, undefined, hold.quest)
  return result
}
/** Holds a place while a thread is being started, so that work that starts side by side spreads out. */
export function reserve(server: string, questId?: string): () => void {
  const r = { server, quest: questId }
  reserved.add(r)
  return () => void reserved.delete(r)
}

/** A slot has an owner from dispatch until the new thread is recorded or the attempt is released. */
export function hasReservation(server: string): boolean {
  for (const hold of reserved) if (hold.server === server) return true
  return false
}

/** Answering an Angel restarts the provider. Count its slot only once. */
export function reserveAnswer(s: Server, thread: string): (() => void) | undefined {
  if (!forGods(s)) return () => {}
  const latest = get("server", s.id)
  if (!latest || !forGods(latest) || latest.ssh !== s.ssh ||
      !room(latest, undefined, crowds(undefined, s.id, latest.load, Date.now(), thread).get(s.id) ?? emptyCrowd)) return
  return reserve(s.id)
}

const starts = new Map<string, { now: number; next: (() => void)[] }>()
/** Lets threads start in quick waves. Gives back what ends the place in the wave. */
export async function wave(server: string): Promise<() => void> {
  const w = starts.get(server) ?? { now: 0, next: [] }
  starts.set(server, w)
  if (w.now >= WAVE) await new Promise<void>(go => w.next.push(go))
  else w.now++
  let over = false
  return () => {
    if (over) return
    over = true
    const next = w.next.shift()
    if (next) next()
    else w.now--
  }
}

/** Memory for new agents. A writing agent waits for its model nearly all the time, so cores and the number of agents hold nobody back. */
function serverHeadroom(s: Server, quest?: string, occupancy?: Crowd, now = Date.now()) {
  const l = s.load
  if (!s.on || disconnectedOnlyAgent(s) || (s.rented && s.rented.state !== "awake") || !l || !usable(l, now)) return undefined
  // Respect an explicit switch immediately, even before the next rental tick marks the worker off.
  // An older awake worker can predate rental settings. Missing settings never authorize a launch.
  const policy = s.rented && get("settings", "main")
  if (policy && (policy.rent_state?.halted || !rentOf(s.rented?.project).on)) return undefined
  const headroom = memoryHeadroom(l)
  if (headroom < 0 || (l.diskGb !== undefined && l.diskGb < LEAST_DISK_GB)) return undefined
  const c = occupancy ?? crowd(s.id, quest, l)
  // Two simultaneous 2.1 GiB compiler processes exhausted the 5 GiB review home.
  // T3 and OpenCode share this small home. Reserve their baseline once and
  // keep room for each turn's peak even after startup readings stabilize.
  if (forGods(s)) {
    const peak = 1.75
    if ((c.agents + 1) * 2.25 + 0.85 > l.totalGb && c.agents > 0) return undefined
    const available = Math.min(headroom - c.memoryPending * peak, l.totalGb - 0.85 - c.agents * peak)
    if (available < peak) return undefined
    return { l, memHead: available, siblings: c.siblings }
  }
  return { l, memHead: headroom - c.memoryPending * AGENT_GB, siblings: c.siblings }
}

/** How well new work fits on a server: 0 when memory or disk is short, else up to 1. A busy server comes later, but it is never full because of its cores. */
export function room(s: Server, quest?: string, occupancy?: Crowd): number {
  const h = serverHeadroom(s, quest, occupancy)
  if (!h) return 0
  if (h.memHead / AGENT_GB + 1e-9 < 1) return 0
  const best = Math.min(1, h.memHead * 2 / h.l.totalGb) - 0.4 * Math.min(1, h.l.load1 / h.l.cores)
  // Tasks of one quest prefer different servers.
  return Math.max(0.01, best - h.siblings * 0.15)
}

/** Fresh worker memory after host reserve and unmeasured agent starts. */
export function compilerHeadroom(s: Server): number | undefined {
  return worker(s) && s.load && !restored.has(s.load) && !pressured(s.load) ? serverHeadroom(s)?.memHead : undefined
}

/** Whether a server has the memory and disk for one job of compiling and testing. */
export function shopFits(s: Server): boolean {
  if (!worker(s) || pressured(s.load)) return false
  const h = serverHeadroom(s)
  return !!h && h.memHead > 0
}

/** Worker slots. Gods and Angels check their dedicated capacity through room(). */
export function agentsFitOn(s: Server): number {
  if (!worker(s)) return 0
  const h = serverHeadroom(s)
  if (!h) return 0
  return Math.max(0, Math.floor(h.memHead / AGENT_GB + 1e-9))
}

/** Which workers currently have room for this workspace, and how many more agents fit. */
export function agentCapacity(p: Project) {
  const workers = new Set<string>()
  let slots = 0
  for (const s of all("server")) if (takes(p, s) && (!s.rented || rentOf(p.id).use !== "tests")) {
    const available = agentsFitOn(s)
    if (available > 0) workers.add(s.id)
    slots += available
  }
  return { slots, workers }
}

export const agentsFit = (p: Project) => agentCapacity(p).slots

type Request = { at: number; quest?: string; model?: string; can?: (s: Server) => boolean }
const waiting = new Map<string, Map<string, Request>>()
/** Work that found no room a moment ago. */
export function wanting(): { at: number; projects: string[] } {
  const now = Date.now()
  let at = 0
  for (const [id, requests] of waiting) {
    if (get("project", id)?.archived) { waiting.delete(id); continue }
    for (const [key, request] of requests) {
      if (now - request.at > WANTING_MS) requests.delete(key)
      else at = Math.max(at, request.at)
    }
    if (!requests.size) waiting.delete(id)
  }
  return { at, projects: [...waiting.keys()] }
}
export function forgetWaiting(project: string) {
  waiting.delete(project)
}

/** Recheck actual demand without taking slots, refreshing waits or changing priority. */
export function outstandingWorkerDemand(project: Project, now = Date.now()): number {
  return waitingModels(project, now).length
}

/** Unknown model checks on a worker with room can defer a purchase. They never grant a placement. */
export function waitingModels(project: Project, now: number, checking?: (s: Server, model: string) => boolean) {
  const pending = waiting.get(project.id)
  if (!pending || project.archived) return []
  const rent = rentOf(project.id)
  if (!rent.on || rent.use === "tests" || settings().rent_state?.halted) return []
  const requests = [...pending.values()].filter(r => {
    if (now - r.at > WANTING_MS || !rentedCan(r.model)) return false
    const q = r.quest ? get("quest", r.quest) : undefined
    return !q || (q.project === project.id && !["delivered", "stopped", "paused", "stuck", "asking", "push?", "going"].includes(q.state))
  })
  if (!requests.length) return []
  const servers = all("server").filter(s => s.on && takes(project, s))
  const snapshot = crowds(undefined, undefined, undefined, now)
  const slots = new Map<string, number>()
  for (const s of servers) {
    const c = snapshot.get(s.id) ?? emptyCrowd
    const h = serverHeadroom(s, undefined, c, now)
    if (!h) continue
    const limit = Math.min(requests.length, Math.floor(h.memHead / AGENT_GB + 1e-9))
    let n = s.rented ? 0 : limit
    while (n < limit && paidFits(s, { ...c, agents: c.agents + n,
      fresh: c.fresh + n, memoryPending: c.memoryPending + n })) n++
    if (n > 0) slots.set(s.id, n)
  }
  const group = firstClaim && activeFirstGroup()
  const priority = firstClaim && group?.marked?.id === firstClaim.markedId && now - firstClaim.at <= claimTiming.ms
    ? get("project", firstClaim.projectId) : undefined
  const options = requests.map(({ can, quest, model }) => {
    const well = servers.filter(s => !isIll(s, project.id) && (!can || readModelSupport(() => can(s)) || (model && checking?.(s, model))))
    const others = well.filter(s => !shuns(s.id, project.id, quest, now))
    return (others.length ? others : well)
      .filter(s => !priority || !quest || group?.groupIds.has(quest) || !takes(priority, s))
      .map(s => s.id)
  })
  return unmatchedRequests(options, slots).map(i => requests[i]!.model)
}

/** How long a priority group's server claim lasts after it last found all servers full; adjustable in tests. */
export const claimTiming = { ms: 10_000 }
type FirstClaim = { markedId: string; projectId: string; at: number }
let firstClaim: FirstClaim | undefined

/** Clears the priority group's server claim (all claims, or only for one marked quest). */
export function clearFirstClaim(markedId?: string) {
  if (!markedId || firstClaim?.markedId === markedId) firstClaim = undefined
}

function activeFirstGroup() {
  const archived = new Set(all("project").filter(x => x.archived).map(x => x.id))
  const group = firstGroup(all("quest"), { archived })
  return group.marked ? group : undefined
}

/** Returns the live server claim of the active priority group, expiring it if stale or ended. */
export function firstClaimActive(now = Date.now()): FirstClaim | undefined {
  if (!firstClaim) return undefined
  const group = activeFirstGroup()
  if (!group?.marked || group.marked.id !== firstClaim.markedId || now - firstClaim.at > claimTiming.ms) {
    firstClaim = undefined
    return undefined
  }
  return firstClaim
}

type PlacementWait = { full: string; cause?: WaitCause; none?: boolean }

/** Select and hold the slot in one turn, before the caller starts any asynchronous work. */
export function claimWorker(p: Project, quest: string | undefined, model: string, can: (s: Server) => boolean,
  title: string, exclude: ReadonlySet<string>): { server: Server; release: () => void } | PlacementWait {
  const server = place(p, quest, model, can, false, exclude, title)
  if ("full" in server) return server
  return { server, release: reserve(server.id, quest) }
}

const STILL_ASKS = { full: "The rented machine still checks whether the model answers there.", cause: "room" as const }
/** `model` keeps work away from rented machines that do not have its agent, `can` from servers that do not have the model. `ask` only looks and is no work that waits. */
export function place(p: Project, quest?: string, model?: string, can?: (s: Server) => boolean, ask = false, exclude?: ReadonlySet<string>, title?: string): Server | PlacementWait {
  const key = JSON.stringify([quest, title, model])
  const remember = () => {
    if (ask || exclude?.size) return
    const requests = waiting.get(p.id) ?? new Map<string, Request>()
    requests.set(key, { at: Date.now(), quest, model, can })
    waiting.set(p.id, requests)
  }
  const placed = (server: Server) => {
    if (!ask) waiting.get(p.id)?.delete(key)
    return server
  }
  const may = all("server").filter(s => s.on && takes(p, s) && (!s.rented || (rentedCan(model) && rentOf(p.id).use !== "tests")))
  const able = can ? may.filter(can) : may
  const well = able.filter(s => !exclude?.has(s.id) && !isIll(s, p.id))
  const unavailableWait = () => {
    // A retry ran out of alternatives. Only a fresh dispatch may request capacity or a model change.
    if (exclude?.size) return { full: "No other worker can start this work right now.", cause: "room" } as const
    if (!can || !may.length || able.length) return
    if (model && may.some(s => s.rented && answers(s, model) === undefined)) return STILL_ASKS
    // An own server without this model used to prevent even a compatible rental from being considered.
    const r = rentOf(p.id)
    if (!ask && quest && model && rentedCan(model) && r.on && r.use !== "tests" && !p.archived &&
        !settings().rent_state?.halted && p.rule !== "only" && !may.some(s => s.rented)) {
      wished.set(p.id, (wished.get(p.id) ?? new Set()).add(model))
      remember()
      return { full: rentWait(p.id) ?? COMING, cause: "room" } as const
    }
    return { full: "No server that this workspace may use has that model. Choose another one in the settings.", cause: "owner", none: true } as const
  }
  if (able.length && !well.length && !exclude?.size) return { full: illWait(p.id) ?? "No server can start work for this workspace right now.", cause: "room" }
  // Where this quest was refused twice it goes last.
  const others = well.filter(s => !shuns(s.id, p.id, quest)), fit = others.length ? others : well
  // A preference probe (e.g. the busiest rented Angel server) can see just one candidate.
  // Let the caller try all compatible servers before retrying one that refused this quest.
  if (ask && quest && can && well.length && !others.length) return { full: "Try another server for this quest.", cause: "room" }
  let snapshot: Map<string, Crowd> | undefined
  const candidate = (s: Server) => {
    const occupancy = (snapshot ??= crowds(quest)).get(s.id) ?? emptyCrowd
    return { s, r: room(s, quest, occupancy), occupancy, waveFull: (starts.get(s.id)?.now ?? 0) >= WAVE }
  }
  // Conversations with a God, routines and calls without a quest never wait for or alter the priority claim.
  const now = Date.now()
  if (!quest) {
    const best = bestOf(fit.map(candidate))
    if (best) return placed(best.s)
    const unavailable = unavailableWait()
    if (unavailable) return unavailable
    if (fit.some(s => !s.load && !s.rented)) return { full: "The servers are being measured." }
    if (!ask && rentedCan(model) && !p.archived && (fit.length || p.rule !== "only")) remember()
    const machine = !ask && p.rule !== "only" && rentedCan(model) && rentOf(p.id).on && rentOf(p.id).use !== "tests" ? rentWait(p.id) ?? COMING : undefined
    if (!may.length) return machine ? { full: machine, cause: "room" } : { full: "This project allows no server that is on.", cause: "owner" }
    if (!fit.some(s => s.load?.online)) return { full: "No server answers.", cause: "room" }
    if (fit.every(s => !s.load?.online || (s.load.diskGb ?? Infinity) < LEAST_DISK_GB)) return { full: "The disk is full on every server. Free some space.", cause: "owner" }
    if (fit.some(s => s.load?.online && !usable(s.load, now))) return { full: "The servers are being measured." }
    return { full: (!ask && rentWait(p.id)) || SHORT_MEMORY, cause: "room" }
  }

  const group = activeFirstGroup()
  if (firstClaim && (!group?.marked || group.marked.id !== firstClaim.markedId || now - firstClaim.at > claimTiming.ms)) {
    firstClaim = undefined
  }
  const inGroup = !!(group?.marked && group.groupIds.has(quest))

  if (!inGroup && firstClaim) {
    const gp = get("project", firstClaim.projectId)
    if (gp && !gp.archived) {
      const unclaimed = fit.filter(s => !takes(gp, s))
      const bestFree = bestOf(unclaimed.map(candidate), quest)
      if (bestFree) return placed(bestFree.s)
      if (bestOf(fit.map(candidate), quest)) {
        return { full: PRIORITY_WAIT, cause: "room" }
      }
    }
  }

  const best = bestOf(fit.map(candidate), quest)
  if (best) {
    if (!ask && inGroup) firstClaim = undefined
    return placed(best.s)
  }
  const unavailable = unavailableWait()
  if (unavailable) return unavailable
  // Right after a start nothing is measured yet, which is no reason to rent a machine.
  if (fit.some(s => !s.load && !s.rented)) return { full: "The servers are being measured." }
  // A rented machine would not be in the list of a project that names its servers.
  const rent = rentOf(p.id)
  const canRent = !ask && !p.archived && rentedCan(model) && rent.on && rent.use !== "tests" && !settings().rent_state?.halted
  if (canRent && (fit.length || p.rule !== "only")) remember()
  if (!may.length) return canRent && p.rule !== "only"
    ? { full: rentWait(p.id) ?? COMING, cause: "room" }
    : { full: "This project allows no server that is on.", cause: "owner" }
  if (!fit.some(s => s.load?.online)) return { full: "No server answers.", cause: "room" }
  if (fit.every(s => !s.load?.online || (s.load.diskGb ?? Infinity) < LEAST_DISK_GB)) return { full: "The disk is full on every server. Free some space.", cause: "owner" }
  if (fit.some(s => s.load?.online && !usable(s.load, now))) return { full: "The servers are being measured." }
  if (!ask && inGroup && group?.marked) {
    firstClaim = { markedId: group.marked.id, projectId: group.marked.project, at: now }
  }
  return { full: (!ask && rentWait(p.id)) || SHORT_MEMORY, cause: "room" }
}
