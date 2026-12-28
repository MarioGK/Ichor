/**
 * Discovers and probes a runnable Playwright WebKit `pw_run.sh` wrapper synchronously.
 * Probes each candidate wrapper itself with `--headless` in an isolated process group and a
 * bounded observation window so the real wrapper dependency error is reported and no probe
 * descendants survive on success, failure, timeout, or interruption.
 */
import { spawn, type ChildProcess } from "node:child_process"
import { existsSync, readdirSync } from "node:fs"
import { homedir, userInfo } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const SELF_FILE = fileURLToPath(import.meta.url)
const PROBE_ARGS = ["--headless", "--no-startup-window"] as const
const PROBE_OBSERVE_MS = 700
const PROBE_TERM_GRACE_MS = 250
const PROBE_KILL_WAIT_MS = 1_000
const PROBE_SYNC_TIMEOUT_MS = 6_000
const PROBE_MARKER = "__ICHOR_WEBKIT_PROBE__"
const MAX_CAPTURE_BYTES = 64 * 1024

const LINKER_ERROR_RE =
  /error while loading shared libraries|cannot open shared object file|library not loaded|undefined symbol|version `[^`]+' not found/i
const FATAL_ERROR_RE =
  /no such file or directory|cannot find|permission denied|exec format error|cannot execute|failed to (?:open|load|initialize|start|create)|\bfatal\b|\berror\b|\bmissing\b|\bnot found\b/i
const WARNING_ONLY_RE = /\b(?:warning|deprecated|notice|info)\b/i

type ProbeResult = {
  timedOut: boolean
  exitCode: number | null
  signal: string | null
  spawnError?: string
  stdout: string
  stderr: string
}

type ProbeOutcome =
  | { kind: "ok" }
  | { kind: "fail"; reason: string }
  | { kind: "interrupted"; signal: "SIGINT" | "SIGTERM" }

function discoverCandidates(): string[] {
  const candidates: string[] = []
  const seen = new Set<string>()
  const add = (p: string) => {
    if (!p || seen.has(p) || !existsSync(p)) return
    seen.add(p)
    candidates.push(p)
  }

  const envBin = process.env.ICHOR_WEBKIT?.trim()
  if (envBin) add(envBin)

  const homes = new Set<string>()
  if (process.env.HOME) homes.add(process.env.HOME)
  try { homes.add(userInfo().homedir) } catch {}
  homes.add(homedir())
  // Proofs run with a temporary HOME. The worker image can supply WebKit
  // separately even when the preserved Playwright cache only has Chromium.
  const caches = new Set([
    process.env.PLAYWRIGHT_BROWSERS_PATH?.trim(),
    ...Array.from(homes, h => join(h, ".cache", "ms-playwright")),
    process.env.XDG_CACHE_HOME && join(process.env.XDG_CACHE_HOME, "ms-playwright"),
    "/opt/browsers",
    "/ms-playwright",
  ])
  for (const base of caches) {
    if (!base || !existsSync(base)) continue
    try {
      for (const d of readdirSync(base).filter(x => x.startsWith("webkit-")).sort().reverse()) {
        add(join(base, d, "pw_run.sh"))
      }
    } catch {}
  }

  // NixOS: prefer Nix-patched playwright-webkit whose RPATH includes all shared libraries.
  if (existsSync("/nix/store")) {
    try {
      const entries = readdirSync("/nix/store")
      for (const e of entries) {
        if (/-playwright-webkit(?:-\d[\w.-]*)?$/.test(e)) {
          add(join("/nix/store", e, "pw_run.sh"))
        } else if (/-playwright-browsers(?:-\d[\w.-]*)?$/.test(e)) {
          const bdir = join("/nix/store", e)
          try {
            for (const sub of readdirSync(bdir).filter(x => x.startsWith("webkit-"))) {
              add(join(bdir, sub, "pw_run.sh"))
            }
          } catch {}
        }
      }
    } catch {}
  }

  return candidates
}

function resolveCandidates(explicit?: readonly string[]): string[] {
  if (explicit === undefined) return discoverCandidates()
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of explicit) {
    const p = raw.trim()
    if (!p || seen.has(p)) continue
    seen.add(p)
    out.push(p)
  }
  return out
}

// Proofs can see the Playwright cache without the worker's login environment.
// Use the same loader paths for the wrapper probe and its inspector session.
export function webKitEnv(bin: string, root = "/"): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) env[k] = v
  }
  const lib = join(root, "run/current-system/sw/share/nix-ld/lib")
  const store = join(root, "nix/store")
  if (!bin.startsWith(store + "/") && existsSync(join(lib, "ld.so")) && existsSync(store)) {
    env.NIX_LD ||= join(lib, "ld.so")
    const paths = new Set([...(env.NIX_LD_LIBRARY_PATH ?? "").split(":").filter(Boolean), lib])
    // Keep the configured libraries first. Only add installed WebKit dependencies,
    // including parallel JPEG XL versions with different sonames.
    for (const name of readdirSync(store)) {
      if (!/-(?:libmanette|libsoup|libjxl|libbacktrace)-(?:unstable-)?[0-9]/.test(name)) continue
      const dir = join(store, name, "lib")
      if (existsSync(dir)) paths.add(dir)
    }
    env.NIX_LD_LIBRARY_PATH = [...paths].join(":")
  }
  // Under stripped test environments (e.g. deploy/tests.ts on NixOS), WPE WebKit needs Mesa's EGL vendor JSON.
  if (!env.__EGL_VENDOR_LIBRARY_FILENAMES) {
    const eglCandidates = ["/run/opengl-driver/share/glvnd/egl_vendor.d/50_mesa.json"]
    if (existsSync("/nix/store")) {
      try {
        for (const e of readdirSync("/nix/store")) {
          if (e.includes("-mesa-")) {
            const p = join("/nix/store", e, "share/glvnd/egl_vendor.d/50_mesa.json")
            if (existsSync(p)) { eglCandidates.push(p); break }
          }
        }
      } catch {}
    }
    const found = eglCandidates.find(p => existsSync(p))
    if (found) env.__EGL_VENDOR_LIBRARY_FILENAMES = found
  }
  return env
}

function pickDiagnosticLine(text: string): string | undefined {
  const lines = text
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(Boolean)
  if (!lines.length) return undefined

  const linker = lines.find(l => LINKER_ERROR_RE.test(l))
  if (linker) return linker

  const fatal =
    lines.find(l => FATAL_ERROR_RE.test(l) && !WARNING_ONLY_RE.test(l))
    ?? lines.find(l => FATAL_ERROR_RE.test(l))
  if (fatal) return fatal

  const nonWarning = [...lines].reverse().find(l => !WARNING_ONLY_RE.test(l))
  if (nonWarning) return nonWarning

  return lines[lines.length - 1]
}

function findLinkerLine(text: string): string | undefined {
  return text
    .split(/\r?\n/)
    .map(l => l.trim())
    .find(l => LINKER_ERROR_RE.test(l))
}

function evaluateProbe(res: ProbeResult): { ok: true } | { ok: false; reason: string } {
  if (res.spawnError) {
    return { ok: false, reason: res.spawnError }
  }
  if (res.timedOut) {
    const linkerLine = findLinkerLine(res.stderr) ?? findLinkerLine(res.stdout)
    if (linkerLine) return { ok: false, reason: linkerLine }
    return { ok: true }
  }
  if (res.signal) {
    const detail = pickDiagnosticLine(res.stderr) ?? pickDiagnosticLine(res.stdout) ?? `terminated by ${res.signal}`
    return { ok: false, reason: detail }
  }
  if (res.exitCode !== 0) {
    const fallback = res.exitCode === null ? "failed to launch" : `exited with code ${res.exitCode}`
    const detail = pickDiagnosticLine(res.stderr) ?? pickDiagnosticLine(res.stdout) ?? fallback
    return { ok: false, reason: detail }
  }
  const linkerLine = findLinkerLine(res.stderr) ?? findLinkerLine(res.stdout)
  if (linkerLine) return { ok: false, reason: linkerLine }
  const fatalLine = res.stderr
    .split(/\r?\n/)
    .map(l => l.trim())
    .find(l => FATAL_ERROR_RE.test(l) && !WARNING_ONLY_RE.test(l))
  if (fatalLine) return { ok: false, reason: fatalLine }
  return { ok: true }
}

function probeWrapper(bin: string): ProbeOutcome {
  if (!existsSync(bin)) {
    return { kind: "fail", reason: "No such file or directory" }
  }
  const started = Date.now()
  try {
    const r = Bun.spawnSync(
      [process.execPath, SELF_FILE, "--probe", bin, String(PROBE_OBSERVE_MS)],
      {
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        env: webKitEnv(bin),
        timeout: PROBE_SYNC_TIMEOUT_MS,
      },
    )
    const elapsed = Date.now() - started
    const hitSyncTimeout = elapsed >= PROBE_SYNC_TIMEOUT_MS - 100
    if (!hitSyncTimeout && (r.signalCode === "SIGINT" || r.exitCode === 130)) {
      return { kind: "interrupted", signal: "SIGINT" }
    }
    if (!hitSyncTimeout && (r.signalCode === "SIGTERM" || r.exitCode === 143)) {
      return { kind: "interrupted", signal: "SIGTERM" }
    }

    const out = new TextDecoder().decode(r.stdout)
    const err = new TextDecoder().decode(r.stderr)
    const markerIdx = out.lastIndexOf(PROBE_MARKER)
    if (markerIdx !== -1) {
      const line = out.slice(markerIdx + PROBE_MARKER.length).split(/\r?\n/, 1)[0] ?? ""
      try {
        const parsed = JSON.parse(line) as ProbeResult
        const evaluated = evaluateProbe(parsed)
        return evaluated.ok ? { kind: "ok" } : { kind: "fail", reason: evaluated.reason }
      } catch {}
    }

    if (hitSyncTimeout) {
      return { kind: "fail", reason: "probe timed out" }
    }
    const detail = pickDiagnosticLine(err)
      ?? pickDiagnosticLine(out)
      ?? (r.signalCode ? `probe terminated by ${r.signalCode}` : `probe exited with code ${r.exitCode}`)
    return { kind: "fail", reason: detail }
  } catch (e) {
    return { kind: "fail", reason: e instanceof Error ? e.message : String(e) }
  }
}

/** Finds a runnable Playwright WebKit `pw_run.sh` (env override, ~/.cache/ms-playwright, or Nix store). */
export function findWebKit(candidates?: readonly string[]): { bin?: string; why: string } {
  const list = resolveCandidates(candidates)
  const failures: string[] = []
  for (const bin of list) {
    let res = probeWrapper(bin)
    // A busy worker can lose the short-lived probe before the inspector even
    // starts. Confirm once with a fresh helper, never retry an interrupt.
    if (candidates === undefined && res.kind === "fail" && !LINKER_ERROR_RE.test(res.reason)) {
      console.warn(`WebKit probe failed at ${bin}: ${res.reason}. Retrying once.`)
      res = probeWrapper(bin)
    }
    if (res.kind === "ok") {
      return { bin, why: `WebKit found at ${bin}` }
    }
    if (res.kind === "interrupted") {
      failures.push(`${bin}: interrupted by ${res.signal}`)
      break
    }
    failures.push(`${bin}: ${res.reason}`)
  }

  const hint = existsSync("/etc/nixos")
    ? "On NixOS, realise nixpkgs#playwright-driver.browsers (or add libmanette, libsoup_3, libjxl and libbacktrace to programs.nix-ld.libraries and run `bunx playwright install webkit`)."
    : "Install Playwright WebKit with `bunx playwright install webkit` (and `npx playwright install-deps webkit` on Linux), or set ICHOR_WEBKIT."
  const why = failures.length
    ? `WebKit binary found but could not launch (${failures.join("; ")}). ${hint}`
    : `WebKit is not installed here. ${hint}`
  if (candidates === undefined && process.env.ICHOR_PROOF) console.warn(why)
  return { why }
}

// --- Isolated process-group probe helper (invoked synchronously by findWebKit) ---

function groupAlive(gid: number): boolean {
  try {
    process.kill(-gid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException)?.code === "EPERM"
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException)?.code === "EPERM"
  }
}

function pushLimited(chunks: Buffer[], chunk: Buffer, total: number): number {
  if (total >= MAX_CAPTURE_BYTES) return total
  const slice = total + chunk.length > MAX_CAPTURE_BYTES
    ? chunk.subarray(0, MAX_CAPTURE_BYTES - total)
    : chunk
  chunks.push(slice)
  return total + slice.length
}

async function stopProbeTree(
  child: ChildProcess,
  pgid: number | undefined,
  isExited: () => boolean,
  initialSig: NodeJS.Signals,
): Promise<void> {
  if (!pgid) return
  const signalTree = (sig: NodeJS.Signals) => {
    try { process.kill(-pgid, sig) } catch {}
    try { child.kill(sig) } catch {}
  }
  if (initialSig !== "SIGKILL" && (!isExited() || groupAlive(pgid))) {
    signalTree(initialSig)
    const termDeadline = Date.now() + PROBE_TERM_GRACE_MS
    while ((!isExited() || groupAlive(pgid)) && Date.now() < termDeadline) {
      await Bun.sleep(10)
    }
  }
  if (!isExited() || groupAlive(pgid)) {
    signalTree("SIGKILL")
    const killDeadline = Date.now() + PROBE_KILL_WAIT_MS
    while ((!isExited() || groupAlive(pgid)) && Date.now() < killDeadline) {
      await Bun.sleep(10)
    }
  }
}

async function writeProbeResult(result: ProbeResult): Promise<void> {
  const payload = `${PROBE_MARKER}${JSON.stringify(result)}\n`
  await new Promise<void>(resolve => {
    process.stdout.write(payload, () => resolve())
  })
}

async function runProbeHelper(bin: string, observeMs: number): Promise<void> {
  const parentPid = process.ppid
  // The detached wrapper can publish its PID before spawn returns. Catch group
  // interrupts first so the helper stays alive to stop and reap the wrapper.
  let interruptedSig: "SIGINT" | "SIGTERM" | null = null
  let resolveDone!: () => void
  const done = new Promise<void>(resolve => { resolveDone = resolve })
  let finished = false
  const finish = () => {
    if (finished) return
    finished = true
    resolveDone()
  }

  const onSigInt = () => { if (!interruptedSig) interruptedSig = "SIGINT"; finish() }
  const onSigTerm = () => { if (!interruptedSig) interruptedSig = "SIGTERM"; finish() }
  process.on("SIGINT", onSigInt)
  process.on("SIGTERM", onSigTerm)

  let child: ChildProcess
  try {
    child = spawn(bin, [...PROBE_ARGS], {
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: process.env,
    })
  } catch (e) {
    await writeProbeResult({
      timedOut: false,
      exitCode: null,
      signal: null,
      spawnError: e instanceof Error ? e.message : String(e),
      stdout: "",
      stderr: "",
    })
    process.exit(0)
  }

  const pgid = child.pid
  const outChunks: Buffer[] = []
  const errChunks: Buffer[] = []
  let outBytes = 0
  let errBytes = 0
  child.stdout?.on("data", (c: Buffer | Uint8Array) => { outBytes = pushLimited(outChunks, Buffer.from(c), outBytes) })
  child.stderr?.on("data", (c: Buffer | Uint8Array) => { errBytes = pushLimited(errChunks, Buffer.from(c), errBytes) })

  let childExited = false
  let closed = false
  let exitCode: number | null = null
  let exitSignal: string | null = null
  let spawnError: string | undefined
  let timedOut = false
  let parentDied = false

  const onExitFallback = () => {
    if (pgid) {
      try { process.kill(-pgid, "SIGKILL") } catch {}
    }
  }
  process.on("exit", onExitFallback)

  child.once("error", err => {
    spawnError = err.message
    childExited = true
    closed = true
    finish()
  })
  child.once("exit", (code, sig) => {
    childExited = true
    if (!timedOut && !interruptedSig && !parentDied) {
      exitCode = code
      exitSignal = sig
    }
    finish()
  })
  child.once("close", () => { closed = true })

  const observeTimer = setTimeout(() => { timedOut = true; finish() }, observeMs)
  const parentWatch = setInterval(() => {
    if (parentPid > 1 && (process.ppid !== parentPid || !pidAlive(parentPid))) {
      parentDied = true
      finish()
    }
  }, 50)
  parentWatch.unref()

  await done
  clearTimeout(observeTimer)
  clearInterval(parentWatch)

  const stopSig: NodeJS.Signals = parentDied ? "SIGKILL" : (interruptedSig ?? "SIGTERM")
  await stopProbeTree(child, pgid, () => childExited, stopSig)

  if (!interruptedSig && !parentDied) {
    const closeDeadline = Date.now() + 80
    while (!closed && Date.now() < closeDeadline) {
      await Bun.sleep(10)
    }
  }
  child.stdout?.destroy()
  child.stderr?.destroy()

  process.off("SIGINT", onSigInt)
  process.off("SIGTERM", onSigTerm)
  process.off("exit", onExitFallback)

  if (parentDied) process.exit(143)
  if (interruptedSig) process.exit(interruptedSig === "SIGINT" ? 130 : 143)

  await writeProbeResult({
    timedOut,
    exitCode,
    signal: exitSignal,
    ...(spawnError ? { spawnError } : {}),
    stdout: Buffer.concat(outChunks).toString("utf8"),
    stderr: Buffer.concat(errChunks).toString("utf8"),
  })
  process.exit(0)
}

if (import.meta.main && process.argv[2] === "--probe") {
  const bin = process.argv[3]
  const rawMs = Number(process.argv[4] ?? PROBE_OBSERVE_MS)
  if (!bin) process.exit(2)
  await runProbeHelper(bin, Number.isFinite(rawMs) && rawMs > 0 ? rawMs : PROBE_OBSERVE_MS)
}
