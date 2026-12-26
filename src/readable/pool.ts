/**
 * Parent-side concurrency pool, clean environment, /proc/<pid>/statm RSS watchdog,
 * bounded stdout/stderr readers, and isolated child process launcher.
 */
import { readFileSync } from "node:fs"
import { dirname, join, parse, resolve } from "node:path"
import type { Kind, Readable } from "../kinds.ts"
import {
  DEFAULT_MAX_RSS_BYTES,
  DEFAULT_TIMEOUT_MS,
  fallback,
  finalize,
  MAX_CONCURRENT,
  MAX_STDERR_BYTES,
  MAX_STDOUT_BYTES,
  MEM_POLL_MS,
  type ReadableOptions,
} from "./common.ts"

const workerScript = join(dirname(import.meta.dir), "readable.ts")

let activeWorkers = 0
const waitQueue: (() => void)[] = []

function acquireSlot(): Promise<void> {
  if (activeWorkers < MAX_CONCURRENT) {
    activeWorkers++
    return Promise.resolve()
  }
  return new Promise(resolveSlot => {
    waitQueue.push(() => {
      activeWorkers++
      resolveSlot()
    })
  })
}

function releaseSlot(): void {
  activeWorkers--
  const next = waitQueue.shift()
  if (next) next()
}

function buildChildEnv(): Record<string, string> {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
  }
  for (const key of ["TMPDIR", "LANG", "LC_ALL", "TZ"] as const) {
    const val = process.env[key]
    if (val) env[key] = val
  }
  return env
}

let cachedPageSize: number | undefined

function pageSize(): number {
  if (cachedPageSize !== undefined) return cachedPageSize
  try {
    const statm = readFileSync("/proc/self/statm", "utf8").trim().split(/\s+/)
    const pages = Number(statm[1])
    const status = readFileSync("/proc/self/status", "utf8")
    const m = /^VmRSS:\s+(\d+)\s+kB$/m.exec(status)
    if (pages > 0 && m) {
      const approx = (Number(m[1]) * 1024) / pages
      let best = 4096
      for (const candidate of [4096, 8192, 16384, 32768, 65536]) {
        if (Math.abs(candidate - approx) < Math.abs(best - approx)) best = candidate
      }
      cachedPageSize = best
      return best
    }
  } catch {
    // Non-Linux or unreadable /proc
  }
  cachedPageSize = 4096
  return 4096
}

function readRssBytes(pid: number): number | undefined {
  try {
    const text = readFileSync(`/proc/${pid}/statm`, "utf8").trim()
    const parts = text.split(/\s+/)
    const resident = Number(parts[1])
    if (!Number.isFinite(resident) || resident < 0) return undefined
    return resident * pageSize()
  } catch {
    return undefined
  }
}

async function readStreamBounded(
  stream: ReadableStream<Uint8Array> | null,
  maxBytes: number,
  onOverflow?: () => void,
): Promise<{ data: Uint8Array; overflow: boolean }> {
  if (!stream) return { data: new Uint8Array(0), overflow: false }
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  let overflow = false
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      if (!value || value.length === 0) continue
      if (total + value.length > maxBytes) {
        overflow = true
        onOverflow?.()
        await reader.cancel().catch(() => {})
        break
      }
      chunks.push(value)
      total += value.length
    }
  } catch {
    // Process was likely killed mid-stream
  } finally {
    reader.releaseLock()
  }
  const out = new Uint8Array(total)
  let offset = 0
  for (const c of chunks) {
    out.set(c, offset)
    offset += c.length
  }
  return { data: out, overflow }
}

const transientResults = new WeakSet<Readable>()
let spawnedWorkers = 0

/** True when a Readable failed for a passing process reason (timeout, memory, crash, start failure) and should not be cached. */
export function isTransient(res: Readable): boolean {
  return transientResults.has(res)
}

/** Total number of reader child processes started in this parent process. */
export function workerCount(): number {
  return spawnedWorkers
}

function transientFallback(kind: Kind, reason: string): Readable {
  const res = fallback(kind, reason)
  transientResults.add(res)
  return res
}

/**
 * Safely reads a file on disk inside an isolated child process and returns a Readable.
 * Never throws for a bad, damaged, encrypted, or hostile file.
 */
export async function readable(
  file: string,
  kind: Kind,
  name: string,
  opts?: ReadableOptions,
): Promise<Readable> {
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const maxRssBytes = opts?.maxRssBytes ?? DEFAULT_MAX_RSS_BYTES
  const absFile = resolve(file)
  const workerCwd = parse(workerScript).root || dirname(dirname(import.meta.dir))

  await acquireSlot()
  try {
    let proc: ReturnType<typeof Bun.spawn>
    try {
      proc = Bun.spawn(
        [process.execPath, "--no-install", "--no-env-file", workerScript, "--worker"],
        {
          cwd: workerCwd,
          stdin: new TextEncoder().encode(JSON.stringify({ file: absFile, kind, name })),
          stdout: "pipe",
          stderr: "pipe",
          env: buildChildEnv(),
        },
      )
      spawnedWorkers++
    } catch {
      return transientFallback(kind, "Could not start the file reader process.")
    }

    let killReason: "timeout" | "memory" | "output" | undefined
    const killHard = (reason: "timeout" | "memory" | "output") => {
      if (!killReason) killReason = reason
      try {
        proc.kill(9)
      } catch {
        // already exited
      }
    }

    const timer = setTimeout(() => killHard("timeout"), timeoutMs)
    const memTimer = setInterval(() => {
      const rss = readRssBytes(proc.pid)
      if (rss !== undefined && rss > maxRssBytes) {
        killHard("memory")
      }
    }, MEM_POLL_MS)

    try {
      const stdoutStream = proc.stdout && typeof proc.stdout !== "number" ? proc.stdout : null
      const stderrStream = proc.stderr && typeof proc.stderr !== "number" ? proc.stderr : null

      const [outRes, , exitCode] = await Promise.all([
        readStreamBounded(stdoutStream, MAX_STDOUT_BYTES, () => killHard("output")),
        readStreamBounded(stderrStream, MAX_STDERR_BYTES),
        proc.exited,
      ])

      if (killReason === "timeout") {
        return transientFallback(kind, "Reading this file took too long and was stopped.")
      }
      if (killReason === "memory") {
        return transientFallback(kind, "Reading this file used too much memory and was stopped.")
      }
      if (killReason === "output" || outRes.overflow) {
        return transientFallback(kind, "This file produced too much output and was stopped.")
      }
      if (exitCode !== 0 || outRes.data.length === 0) {
        return transientFallback(kind, "This file could not be read because the reader stopped unexpectedly.")
      }

      try {
        const parsed = JSON.parse(new TextDecoder("utf-8").decode(outRes.data)) as Readable
        if (!parsed || typeof parsed !== "object" || typeof parsed.text !== "string" || !Array.isArray(parsed.missing)) {
          return transientFallback(kind, "This file produced an unreadable result.")
        }
        return finalize(parsed)
      } catch {
        return transientFallback(kind, "This file produced an unreadable result.")
      }
    } finally {
      clearTimeout(timer)
      clearInterval(memTimer)
      try {
        proc.kill(9)
      } catch {
        // already exited
      }
      await proc.exited.catch(() => {})
    }
  } finally {
    releaseSlot()
  }
}
