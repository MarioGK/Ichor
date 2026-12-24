/** The pool: runs commands on a server, measures its load, and chooses where the next work goes. */
import { all, get, home, save } from "./store.ts"
import type { Load, Project, Server } from "./types.ts"

const MEASURE_MS = 5_000
/** A server with less free memory takes nothing new. */
const LEAST_GB = 4
/** Work that has just begun is not in the numbers yet. */
const WARMING_MS = 60_000

export type Ran = { ok: boolean; out: string; err: string }

/** Runs a script in a login shell on a server. Everything that varies goes in as `env`, never into the script. */
export async function run(server: Server, script: string, env: Record<string, string> = {}, input = "", ms = 60_000): Promise<Ran> {
  const quote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`
  const line = `${Object.entries(env).map(([k, v]) => `export ${k}=${quote(v)}`).join("; ") || ":"}; ${script}`
  const cmd = server.ssh
    ? ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=6", "-o", "ServerAliveInterval=10", "-o", "ControlMaster=auto", "-o", `ControlPath=${home}/ssh-%C`, "-o", "ControlPersist=600", server.ssh, `bash -lc ${quote(line)}`]
    : ["bash", "-lc", line]
  const p = Bun.spawn(cmd, { stdin: new TextEncoder().encode(input), stdout: "pipe", stderr: "pipe", timeout: ms })
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
  return { ok: code === 0, out, err: err.trim().split("\n").slice(-4).join("\n") }
}

async function measure(s: Server): Promise<Load> {
  const at = Date.now()
  const none = { at, online: false, cores: 0, load1: 0, freeGb: 0, totalGb: 0 }
  const r = await run(s, `cut -d' ' -f1 /proc/loadavg; nproc; awk '/^MemTotal|^MemAvailable/{print $2}' /proc/meminfo; curl -s -m 3 -o /dev/null -w '%{http_code}' http://127.0.0.1:3773/`, {}, "", 12_000).catch(e => ({ ok: false, out: "", err: String(e) }))
  const [load1, cores, total, free, t3] = r.out.trim().split("\n")
  if (!cores || !free) return { ...none, error: r.err || "The server does not answer." }
  const load = { at, online: true, cores: +cores, load1: +(load1 ?? 0), freeGb: +free / 1048576, totalGb: +(total ?? 0) / 1048576 }
  return t3 && t3 !== "000" ? load : { ...load, online: false, error: "T3 Code does not run there." }
}

export async function watchServers() {
  for (;;) {
    await Promise.all(all("server").filter(s => s.on).map(async s => {
      const load = await measure(s)
      const now = get("server", s.id)
      if (now) save("server", { ...now, load })
    }))
    await Bun.sleep(MEASURE_MS)
  }
}

export const allowed = (p: Project, s: Server) => p.rule === "any" || p.servers.includes(s.id) === (p.rule === "only")

/** Everything that runs now, by server. */
function running() {
  const list = [...all("task").filter(t => t.state === "running").map(t => ({ quest: t.quest, run: t.run })),
    ...all("quest").flatMap(q => (q.state === "planning" ? [{ quest: q.id, run: q.leader }] : q.state === "judging" ? [{ quest: q.id, run: q.judge }] : []))]
  return list.filter(x => x.run && !x.run.ended) as { quest: string; run: { server: string; started: number } }[]
}

/** How much room a server has, from 0 (full) to 1. */
export function room(s: Server, quest?: string): number {
  const l = s.load
  if (!s.on || !l?.online || l.freeGb < LEAST_GB) return 0
  const here = running().filter(x => x.run.server === s.id)
  const warming = here.filter(x => Date.now() - x.run.started < WARMING_MS).length
  const cpu = 1 - (l.load1 + warming * 2) / (l.cores * 1.25)
  const memory = (l.freeGb - LEAST_GB - warming * 1.5) / l.totalGb
  const best = Math.min(cpu, memory * 2)
  if (best <= 0) return 0
  // Tasks of one quest prefer different servers.
  return Math.max(0.01, best - here.filter(x => x.quest === quest).length * 0.15)
}

export function place(p: Project, quest?: string): Server | { full: string } {
  const may = all("server").filter(s => allowed(p, s))
  const best = may.map(s => ({ s, r: room(s, quest) })).sort((a, b) => b.r - a.r)[0]
  if (best && best.r > 0) return best.s
  if (!may.length) return { full: "This project allows no server." }
  return { full: may.some(s => s.load?.online) ? "All servers are full. It starts as soon as one has room." : "No server answers." }
}
