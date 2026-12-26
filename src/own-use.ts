/** Reads this container's own cgroup v2 CPU and memory limits and usage. Pure: no Ichor imports. */
import { readFileSync } from "node:fs"
import { join } from "node:path"

export type OwnUse = {
  name: string
  at: number
  cores: number
  /** Missing until two readings can be compared. */
  busy?: number
  usedBytes: number
  maxBytes: number
  fixedBytes: number
  short: boolean
}

export type OwnSample = {
  at: number
  usageUsec: number
}

export function ownName(env: Record<string, string | undefined> = process.env): string {
  return (env.ICHOR_NAME ?? "").trim() || "beta"
}

function readText(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8")
  } catch {
    return undefined
  }
}

function parseKeyValues(text: string): Map<string, number> {
  const out = new Map<string, number>()
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const parts = trimmed.split(/\s+/)
    if (parts.length < 2) continue
    const val = Number(parts[1])
    if (Number.isFinite(val)) out.set(parts[0]!, val)
  }
  return out
}

function parseNonNeg(text: string | undefined): number | undefined {
  if (text === undefined) return undefined
  const trimmed = text.trim()
  if (!trimmed || trimmed === "max") return undefined
  const n = Number(trimmed)
  return Number.isFinite(n) && n >= 0 ? n : undefined
}

function parseCpuCores(text: string | undefined): number | undefined {
  if (text === undefined) return undefined
  const parts = text.trim().split(/\s+/)
  if (parts.length < 2 || parts[0] === "max") return undefined
  const quota = Number(parts[0])
  const period = Number(parts[1])
  if (!Number.isFinite(quota) || !Number.isFinite(period) || quota <= 0 || period <= 0) return undefined
  return quota / period
}

/** Reads cgroup v2 files from `dir` (default `ICHOR_CGROUP` or `/sys/fs/cgroup`). Returns undefined when files are missing or unlimited. */
export function readOwnUse(opts: {
  dir?: string
  name?: string
  now?: number
  prev?: OwnSample
} = {}): { use: OwnUse; sample: OwnSample } | undefined {
  try {
    const dir = opts.dir ?? process.env.ICHOR_CGROUP ?? "/sys/fs/cgroup"
    const maxBytes = parseNonNeg(readText(join(dir, "memory.max")))
    if (maxBytes === undefined || maxBytes <= 0) return undefined

    const usedBytes = parseNonNeg(readText(join(dir, "memory.current")))
    if (usedBytes === undefined) return undefined

    const memStatText = readText(join(dir, "memory.stat"))
    if (memStatText === undefined) return undefined

    const cores = parseCpuCores(readText(join(dir, "cpu.max")))
    if (cores === undefined) return undefined

    const cpuStatText = readText(join(dir, "cpu.stat"))
    if (cpuStatText === undefined) return undefined
    const usageUsec = parseKeyValues(cpuStatText).get("usage_usec")
    if (usageUsec === undefined || usageUsec < 0) return undefined

    const memStat = parseKeyValues(memStatText)
    const activeFile = Math.max(0, memStat.get("active_file") ?? 0)
    const inactiveFile = Math.max(0, memStat.get("inactive_file") ?? 0)
    const slabReclaimable = Math.max(0, memStat.get("slab_reclaimable") ?? 0)
    const fixedBytes = Math.max(0, usedBytes - activeFile - inactiveFile - slabReclaimable)
    const short = fixedBytes * 5 >= maxBytes * 4

    const at = opts.now ?? Date.now()
    const busy = opts.prev && at > opts.prev.at && usageUsec >= opts.prev.usageUsec
      ? Math.max(0, Math.min(cores, (usageUsec - opts.prev.usageUsec) / ((at - opts.prev.at) * 1000)))
      : undefined

    const use: OwnUse = {
      name: opts.name ?? ownName(),
      at,
      cores,
      ...(busy !== undefined ? { busy } : {}),
      usedBytes,
      maxBytes,
      fixedBytes,
      short,
    }

    return {
      use,
      sample: { at, usageUsec },
    }
  } catch {
    return undefined
  }
}
