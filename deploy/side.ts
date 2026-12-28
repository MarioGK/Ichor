/** Small shared helpers for side-by-side checks and trials (only Bun and Node built-ins). */
import { spawn } from "node:child_process"
import { existsSync, rmSync } from "node:fs"
import { availableParallelism } from "node:os"

/**
 * Parallel worker limit: at most a quarter of the cores, at most 8, and at least `min`. In Ichor's own workshop nothing else
 * is compiled or tested beside it, so there it takes a third of the cores, at most 14.
 * A rented machine is paid by the minute, and most checks wait for a browser: there it is more than the cores.
 */
export const limit = (min = 1) => process.env.ICHOR_RENTED ? Math.max(min, Math.ceil(availableParallelism() * 1.5)) : process.env.ICHOR_PROOF
  ? Math.min(14, Math.max(min, Math.floor(availableParallelism() / 3)))
  : Math.min(8, Math.max(min, Math.floor(availableParallelism() / 4)))

/** Runs `fn` over `items` with at most `max` running side by side, keeping input order. */
export async function pool<T, R>(items: readonly T[], max: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length)
  let next = 0
  const worker = async () => {
    for (;;) {
      const i = next++
      if (i >= items.length) return
      out[i] = await fn(items[i]!, i)
    }
  }
  await Promise.all(Array.from({ length: Math.min(Math.max(1, max), items.length) }, worker))
  return out
}

const usedPorts = new Set<number>()
/** Picks a free local port strictly below Linux's ephemeral range (32768-60999). */
export function freePort(): number {
  const buf = new Uint32Array(1)
  for (let i = 0; i < 200; i++) {
    crypto.getRandomValues(buf)
    const port = 10_000 + (buf[0]! % 22_000)
    // Browsers block HTTP on 10080 even when the local bind succeeds.
    if (port === 10_080 || usedPorts.has(port)) continue
    try {
      const s = Bun.serve({ hostname: "127.0.0.1", port, fetch: () => new Response() })
      s.stop(true)
      usedPorts.add(port)
      return port
    } catch {}
  }
  throw new Error("Could not find a free local port below 32768.")
}

export type Spawned = {
  readonly exited: Promise<number>
  readonly stdout: Promise<string>
  readonly stderr: Promise<string>
  kill(sig: NodeJS.Signals): void
}

/** Spawns a command in its own process group so exit or stop kills every descendant before removing temp folders. */
export function spawnGroup(
  cmd: string[],
  opts: { cwd?: string; env: Record<string, string>; inherit?: boolean },
): Spawned {
  const child = spawn(cmd[0]!, cmd.slice(1), {
    cwd: opts.cwd,
    env: opts.env,
    detached: true,
    stdio: opts.inherit ? "inherit" : ["ignore", "pipe", "pipe"],
  })
  const pid = child.pid
  const kill = (sig: NodeJS.Signals) => {
    if (pid) try { process.kill(-pid, sig) } catch {}
    try { child.kill(sig) } catch {}
  }
  const outChunks: Buffer[] = [], errChunks: Buffer[] = []
  child.stdout?.on("data", c => outChunks.push(Buffer.from(c)))
  child.stderr?.on("data", c => errChunks.push(Buffer.from(c)))
  let done = false
  const exited = new Promise<number>(resolve => {
    let code = 1
    child.on("error", () => { done = true; resolve(1) })
    child.on("exit", (c, sig) => {
      code = c ?? (sig === "SIGINT" ? 130 : sig === "SIGTERM" ? 143 : 1)
      if (pid) try { process.kill(-pid, "SIGKILL") } catch {}
    })
    child.on("close", () => {
      done = true
      if (pid) try { process.kill(-pid, "SIGKILL") } catch {}
      resolve(code)
    })
  })
  return {
    exited,
    stdout: exited.then(() => Buffer.concat(outChunks).toString("utf8")),
    stderr: exited.then(() => Buffer.concat(errChunks).toString("utf8")),
    kill: sig => { if (!done) kill(sig) },
  }
}

export type Track = {
  /** Once interrupted, let shutdown own cleanup and the exit code, even for the last worker. */
  readonly stopping: Promise<never> | undefined
  addChild(c: Spawned): void
  dropChild(c: Spawned): void
  addDir(d: string): void
  cleanDir(d: string): boolean
}

/** Tracks running children and temp folders so SIGINT/SIGTERM stops all children and removes all folders. */
export function tracker(): Track {
  const children = new Set<Spawned>()
  const dirs = new Set<string>()
  let stopping: Promise<never> | undefined
  const rm = (d: string) => {
    try { rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) } catch {}
    dirs.delete(d)
    return !existsSync(d)
  }
  const halt = async (sig: "SIGINT" | "SIGTERM"): Promise<never> => {
    console.error(`Interrupted by ${sig}. Stopping running jobs.`)
    const live = [...children]
    for (const c of live) c.kill(sig)
    if (live.length) {
      const done = Promise.allSettled(live.map(c => c.exited))
      await Promise.race([done, Bun.sleep(1_500)])
      for (const c of live) c.kill("SIGKILL")
      await Promise.race([done, Bun.sleep(500)])
    }
    for (const d of [...dirs]) rm(d)
    process.exit(sig === "SIGINT" ? 130 : 143)
  }
  process.on("SIGINT", () => { stopping ??= halt("SIGINT") })
  process.on("SIGTERM", () => { stopping ??= halt("SIGTERM") })
  process.on("exit", () => {
    for (const c of children) c.kill("SIGKILL")
    for (const d of [...dirs]) rm(d)
  })
  return {
    get stopping() { return stopping },
    addChild: c => void children.add(c),
    dropChild: c => void children.delete(c),
    addDir: d => void dirs.add(d),
    cleanDir: rm,
  }
}

export type RunPart = {
  name: string
  cmd: string[]
  cwd: string
  env: Record<string, string>
  mkTmp?: () => string
}

export type PartResult = {
  name: string
  ok: boolean
  code: number
  ms: number
}

/** Runs parts side by side, collecting and printing each part's output whole with its time. */
export async function runParts(parts: readonly RunPart[], max: number, track: Track): Promise<PartResult[]> {
  return pool(parts, max, async (part): Promise<PartResult> => {
    if (track.stopping) return track.stopping
    const tmp = part.mkTmp?.()
    if (tmp) track.addDir(tmp)
    const env = tmp
      ? { ...part.env, TMPDIR: tmp, HOME: tmp, ICHOR_HOME: `${tmp}/ichor`, T3CODE_HOME: `${tmp}/t3` }
      : part.env
    const started = Date.now()
    let stdout = "", stderr = "", code = 1, leftBehind = false
    const child = spawnGroup(part.cmd, { cwd: part.cwd, env })
    track.addChild(child)
    try {
      ;[stdout, stderr, code] = await Promise.all([child.stdout, child.stderr, child.exited])
    } finally {
      track.dropChild(child)
      if (tmp) leftBehind = !track.cleanDir(tmp)
    }
    // These children were stopped together. An independent child exit 143 still fails below.
    if (track.stopping) return track.stopping
    const ms = Date.now() - started
    const ok = code === 0 && !leftBehind
    if (stdout) process.stdout.write(stdout.endsWith("\n") ? stdout : `${stdout}\n`)
    if (stderr) process.stderr.write(stderr.endsWith("\n") ? stderr : `${stderr}\n`)
    if (leftBehind) process.stderr.write(`FAIL ${part.name}: temporary folder left behind: ${tmp}\n`)
    else if (ok) console.log(`PASS ${part.name} (${(ms / 1000).toFixed(1)}s)`)
    else console.error(`FAIL ${part.name} (exit ${code}, ${(ms / 1000).toFixed(1)}s)`)
    return { name: part.name, ok, code, ms }
  })
}
