/**
 * Gives checks and tests private temporary storage that goes away with them. In the shared /tmp they left thousands of folders,
 * and every start of bun reads the folders above its code: with 58,000 entries there that took up to 50 seconds instead of 0.3
 * (gamma, 25 December 2026). Where private mounts are unavailable or skipped (ICHOR_PROOF, containers, macOS, paths under /tmp),
 * this establishes a writable private directory outside shared /tmp instead, keeping HOME intact and cleaning up on exit.
 * Only Bun and Node built-ins.
 */
import { spawn } from "node:child_process"
import {
  accessSync,
  chmodSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs"
import { constants as osConstants, tmpdir } from "node:os"
import { basename, dirname, isAbsolute, join, resolve } from "node:path"

const UNSHARE_ARGS = ["--user", "--map-current-user", "--keep-caps", "--mount", "bash", "-c"] as const
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const
const SHARED_ROOTS = new Set(["/", "/tmp", "/var", "/var/tmp", "/dev", "/dev/shm", "/home", "/Users", "/root"])
const SKIP_STATES = new Set(["0", "skip", "off"])

export type OwnTmpOptions = {
  /** Override platform for deterministic testing of Linux vs non-Linux paths. */
  platform?: NodeJS.Platform
  /** Override the mount helper executable (defaults to "unshare"). */
  unshareBin?: string
}

const owned = new Set<string>()
let cleanupWired = false

function safeRealpath(p: string): string | undefined {
  try { return realpathSync(p) } catch { return undefined }
}

function nearestRealpath(p: string): string | undefined {
  let cur = resolve(p)
  const tail: string[] = []
  for (;;) {
    const real = safeRealpath(cur)
    if (real) return tail.length ? join(real, ...tail.reverse()) : real
    const parent = dirname(cur)
    if (parent === cur) return undefined
    tail.push(basename(cur))
    cur = parent
  }
}

function isWithin(target: string, base: string): boolean {
  const absTarget = resolve(target)
  const absBase = resolve(base)
  return absTarget === absBase || absTarget.startsWith(`${absBase}/`)
}

const TMP_REAL = safeRealpath("/tmp")

function isUnderTmp(p: string | undefined): boolean {
  if (!p) return false
  if (isWithin(p, "/tmp")) return true
  const real = nearestRealpath(p)
  if (real && isWithin(real, "/tmp")) return true
  if (TMP_REAL && TMP_REAL !== "/tmp") {
    if (isWithin(p, TMP_REAL)) return true
    if (real && isWithin(real, TMP_REAL)) return true
  }
  return false
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as { code?: string }).code === "EPERM"
  }
}

function signalExitCode(sig: NodeJS.Signals): number {
  const signals = osConstants.signals as Record<string, number | undefined>
  const num = signals[sig]
  return typeof num === "number" ? 128 + num : 1
}

function removeDir(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 })
  } catch {}
}

function cleanupOwned(): void {
  for (const dir of [...owned].reverse()) {
    owned.delete(dir)
    removeDir(dir)
  }
}

function wireCleanup(): void {
  if (cleanupWired) return
  cleanupWired = true
  process.on("exit", cleanupOwned)
  for (const sig of SIGNALS) {
    process.on(sig, () => {
      // Defer to process.on("exit") when another handler (such as deploy/side.ts tracker) coordinates shutdown.
      if (process.listenerCount(sig) > 1) return
      cleanupOwned()
      process.exit(signalExitCode(sig))
    })
  }
}

function trackOwned(dir: string): string {
  const abs = resolve(dir)
  owned.add(abs)
  wireCleanup()
  return abs
}

function sweepStale(root: string): void {
  let names: string[]
  try { names = readdirSync(root) } catch { return }
  for (const name of names) {
    const match = /^(\d+)-/.exec(name)
    if (!match) continue
    const pid = Number(match[1])
    if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) continue
    if (!alive(pid)) removeDir(join(root, name))
  }
}

function isWritableDir(dir: string): boolean {
  try {
    if (!statSync(dir).isDirectory()) return false
    accessSync(dir, fsConstants.R_OK | fsConstants.W_OK | fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

function isPrivateOwnedDir(dir: string): boolean {
  let st
  try { st = statSync(dir) } catch { return false }
  if (!st.isDirectory()) return false
  if (typeof process.getuid === "function" && st.uid !== process.getuid()) return false
  if ((st.mode & 0o002) !== 0) return false
  try {
    accessSync(dir, fsConstants.R_OK | fsConstants.W_OK | fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

function isSuitablePrivateTmpDir(raw: string | undefined): string | undefined {
  if (!raw || !isAbsolute(raw)) return undefined
  const abs = resolve(raw)
  if (isUnderTmp(abs)) return undefined
  const real = safeRealpath(abs)
  if (!real || isUnderTmp(real)) return undefined
  if (SHARED_ROOTS.has(abs) || SHARED_ROOTS.has(real)) return undefined
  const homeReal = process.env.HOME ? safeRealpath(process.env.HOME) : undefined
  const cwdReal = safeRealpath(process.cwd())
  if (homeReal && real === homeReal) return undefined
  if (cwdReal && real === cwdReal) return undefined
  if (!isPrivateOwnedDir(real)) return undefined
  return abs
}

function ensurePrivateRoot(root: string, requireOutsideTmp: boolean): string | undefined {
  const abs = resolve(root)
  if (requireOutsideTmp && isUnderTmp(abs)) return undefined
  try {
    mkdirSync(abs, { recursive: true, mode: 0o700 })
  } catch {
    return undefined
  }
  let lst
  try { lst = lstatSync(abs) } catch { return undefined }
  if (lst.isSymbolicLink() || !lst.isDirectory()) return undefined
  if (typeof process.getuid === "function" && lst.uid !== process.getuid()) return undefined
  if ((lst.mode & 0o002) !== 0) {
    try { chmodSync(abs, 0o700) } catch { return undefined }
  }
  const real = safeRealpath(abs)
  if (!real || (requireOutsideTmp && isUnderTmp(real))) return undefined
  if (!isPrivateOwnedDir(real)) return undefined
  return abs
}

type ParentCandidate = { dir: string; sweepStale: boolean }

function fallbackCandidates(): ParentCandidate[] {
  const out: ParentCandidate[] = []
  const seen = new Set<string>()
  const add = (dir: string | undefined, shouldSweep: boolean) => {
    if (!dir) return
    const key = safeRealpath(dir) ?? resolve(dir)
    if (seen.has(key)) return
    seen.add(key)
    out.push({ dir, sweepStale: shouldSweep })
  }

  // Prefer a suitable inherited private TMPDIR (e.g. forwarded from ownTmp()/check.ts or per-user OS temp),
  // otherwise the existing cache location under HOME, then other private locations outside shared /tmp.
  add(isSuitablePrivateTmpDir(process.env.TMPDIR), false)

  const home = process.env.HOME
  if (home && isAbsolute(home) && !isUnderTmp(home)) {
    add(ensurePrivateRoot(join(home, ".cache", "ichor-tmp"), true), true)
  }

  const xdgCache = process.env.XDG_CACHE_HOME
  if (xdgCache && isAbsolute(xdgCache) && !isUnderTmp(xdgCache)) {
    add(ensurePrivateRoot(join(xdgCache, "ichor-tmp"), true), true)
  }

  const xdgRuntime = process.env.XDG_RUNTIME_DIR
  if (xdgRuntime && isAbsolute(xdgRuntime) && !isUnderTmp(xdgRuntime)) {
    add(ensurePrivateRoot(join(xdgRuntime, "ichor-tmp"), true), true)
  }

  if (existsSync("/var/tmp") && !isUnderTmp("/var/tmp")) {
    const uid = typeof process.getuid === "function" ? String(process.getuid()) : "user"
    add(ensurePrivateRoot(join("/var/tmp", `ichor-tmp-${uid}`), true), true)
  }

  if (home && isAbsolute(home)) {
    add(ensurePrivateRoot(join(home, ".cache", "ichor-tmp"), false), true)
  }
  const sysTmp = tmpdir()
  if (sysTmp) add(resolve(sysTmp), false)

  return out
}

function safePrefix(prefix: string): string {
  const cleaned = prefix
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/\.{2,}/g, ".")
    .replace(/^-+|-+$/g, "")
  return cleaned || "work"
}

function makeOwnedWorkDir(label: string | undefined, allowMountedTmp: boolean): string {
  const tag = label ? `${process.pid}-${safePrefix(label)}-` : `${process.pid}-`

  if (allowMountedTmp && process.env.ICHOR_OWN_TMP === "1" && isWritableDir("/tmp")) {
    try {
      return trackOwned(mkdtempSync(join("/tmp", tag)))
    } catch {}
  }

  let lastErr: unknown
  for (const candidate of fallbackCandidates()) {
    if (candidate.sweepStale) sweepStale(candidate.dir)
    const entryPrefix = !label && !candidate.sweepStale ? `${process.pid}-ichor-tmp-` : tag
    try {
      return trackOwned(mkdtempSync(join(candidate.dir, entryPrefix)))
    } catch (err) {
      lastErr = err
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error("Could not create a private temporary directory.")
}

function establishFallback(): void {
  const dir = makeOwnedWorkDir(undefined, false)
  process.env.TMPDIR = dir
  process.env.ICHOR_OWN_TMP = "fallback"
}

/** Returns only the selected temporary-directory and mount-state variables for restricted child environments. */
export function tmpEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  return {
    ...(env.TMPDIR ? { TMPDIR: env.TMPDIR } : {}),
    ...(env.ICHOR_OWN_TMP ? { ICHOR_OWN_TMP: env.ICHOR_OWN_TMP } : {}),
  }
}

/**
 * Creates and returns a unique absolute directory owned by this process with idempotent exit cleanup.
 * Uses the private mounted /tmp when available, otherwise a writable private parent outside shared /tmp.
 */
export function privateWork(prefix: string): string {
  return makeOwnedWorkDir(prefix, true)
}

/**
 * Runs this same program again with its own mounted /tmp and exits with its status when mounts are available,
 * or establishes and propagates a private fallback TMPDIR outside shared /tmp without changing HOME.
 */
export async function ownTmp(opts: OwnTmpOptions = {}): Promise<void> {
  const state = process.env.ICHOR_OWN_TMP
  if (state === "1") {
    if (!process.env.TMPDIR && isWritableDir("/tmp")) process.env.TMPDIR = "/tmp"
    return
  }
  if (state === "fallback") {
    if (isSuitablePrivateTmpDir(process.env.TMPDIR)) return
    establishFallback()
    return
  }

  const platform = opts.platform ?? process.platform
  const home = process.env.HOME
  const entry = process.argv[1]
  const entryUnderTmp = !!entry && !entry.startsWith("-") && isAbsolute(entry) && isUnderTmp(entry)
  const skipMount = (state !== undefined && SKIP_STATES.has(state))
    || Boolean(process.env.ICHOR_PROOF)
    || platform !== "linux"
    || !home
    || !isAbsolute(home)
    || isUnderTmp(home)
    || isUnderTmp(process.cwd())
    || isUnderTmp(import.meta.dir)
    || isUnderTmp(process.execPath)
    || entryUnderTmp

  if (skipMount) {
    establishFallback()
    return
  }

  const root = ensurePrivateRoot(join(home, ".cache", "ichor-tmp"), true)
  if (!root) {
    establishFallback()
    return
  }

  let dir: string
  try {
    sweepStale(root)
    dir = mkdtempSync(join(root, `${process.pid}-`))
  } catch {
    establishFallback()
    return
  }

  let cleaned = false
  const clean = () => {
    if (cleaned) return
    cleaned = true
    removeDir(dir)
  }

  const unshareBin = opts.unshareBin ?? "unshare"
  let canMount = false
  try {
    const can = Bun.spawnSync([unshareBin, ...UNSHARE_ARGS, 'mount --bind "$0" /tmp', dir], {
      stdout: "ignore",
      stderr: "ignore",
    })
    canMount = can.exitCode === 0
  } catch {
    canMount = false
  }

  if (!canMount) {
    clean()
    establishFallback()
    return
  }

  const child = spawn(
    unshareBin,
    [...UNSHARE_ARGS, 'mount --bind "$0" /tmp && exec "$@"', dir, process.execPath, ...process.argv.slice(1)],
    { stdio: "inherit", env: { ...process.env, ICHOR_OWN_TMP: "1", TMPDIR: "/tmp" } },
  )

  const forwarders = new Map<NodeJS.Signals, () => void>()
  for (const sig of SIGNALS) {
    const forward = () => {
      try { child.kill(sig) } catch {}
    }
    forwarders.set(sig, forward)
    process.on(sig, forward)
  }
  process.on("exit", clean)

  const outcome = await new Promise<{ code: number | null; signal: NodeJS.Signals | null; err?: Error }>(done => {
    let settled = false
    const finish = (v: { code: number | null; signal: NodeJS.Signals | null; err?: Error }) => {
      if (settled) return
      settled = true
      done(v)
    }
    child.on("error", err => finish({ code: null, signal: null, err }))
    child.on("exit", (code, signal) => finish({ code, signal }))
  })

  for (const [sig, forward] of forwarders) process.off(sig, forward)
  process.off("exit", clean)
  clean()

  if (outcome.err) {
    establishFallback()
    return
  }

  cleanupOwned()
  const code = outcome.code !== null
    ? outcome.code
    : outcome.signal
      ? signalExitCode(outcome.signal)
      : 1
  process.exit(code)
}
