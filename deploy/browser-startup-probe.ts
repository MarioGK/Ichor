/** Test-only observer for the local stdin program in src/tryout.ts. No application imports. */
import { accessSync, appendFileSync, constants, readFileSync, readdirSync, statfsSync, statSync, writeFileSync } from "node:fs"
import { freemem, tmpdir } from "node:os"
import { basename, isAbsolute, join } from "node:path"

// Proofs can retain a Playwright cache outside the isolated HOME. The rental
// image also has a fixed cache. Only the launcher probes the chosen binary.
export function imageChromium(allowShell = false) {
  const override = process.env.ICHOR_CHROME?.trim()
  if (override) return override
  const roots = new Set([process.env.PLAYWRIGHT_BROWSERS_PATH?.trim(), "/opt/browsers", "/ms-playwright",
    process.env.HOME && join(process.env.HOME, ".cache/ms-playwright")])
  let shell: string | undefined
  for (const root of roots) {
    if (!root || !isAbsolute(root)) continue
    const dirs = sample(() => readdirSync(root)) ?? []
    for (const dir of dirs.sort((a, b) => b.localeCompare(a, "en", { numeric: true }))) {
      const full = /^chromium-\d+$/.test(dir)
      if (!full && !(allowShell && /^chromium_headless_shell-\d+$/.test(dir))) continue
      const paths = full ? ["chrome-linux64/chrome", "chrome-linux/chrome"]
        : ["chrome-headless-shell-linux64/chrome-headless-shell", "chrome-linux/headless_shell"]
      for (const path of paths) {
        const bin = join(root, dir, path)
        if (!sample(() => statSync(bin).isFile())) continue
        if (!full) { shell ??= bin; continue }
        return bin
      }
    }
  }
  // Older rental images can have only Playwright's shell. The singleton
  // regression never opts in, since that binary cannot prove socket behavior.
  return shell
}

export function useImageChromium(allowShell = false) {
  const bin = imageChromium(allowShell)
  if (bin) process.env.ICHOR_CHROME = bin
}

const categories = {
  source: ["override", "path", "playwright"],
  family: ["shell", "full"],
  version: ["passed", "failed", "threw"],
  rejectedVersion: ["library", "failed"],
  libraries: ["missing", "loaded"],
  tmp: ["writable", "blocked"], runtime: ["writable", "blocked"], profile: ["writable", "blocked"],
  socket: ["risk", "within-limit"],
  spawn: ["started", "failed"],
  stage: ["selection", "profile-create", "spawn", "waiting", "early-exit", "stderr-eof", "read-error", "timeout", "endpoint", "connected"],
  hint: ["library", "socket-length", "singleton", "storage", "memory", "file-limit", "resource-limit", "permission", "sandbox"],
  stderr: ["open", "eof", "error"],
  signal: ["SIGTERM", "SIGKILL", "SIGABRT", "SIGSEGV", "SIGBUS", "SIGTRAP", "SIGILL", "other"],
  termination: ["before-cleanup", "during-cleanup"],
}
const numbers = ["versionMs", "rejected", "socketBytes", "profileSocketBytes", "freeMiB", "shmMiB", "processes",
  "pidLimit", "cgroupPids", "cgroupPidLimit", "cgroupMemoryMiB", "cgroupLimitMiB", "files", "fileLimit",
  "exit", "exitMs", "eofMs", "endpointMs", "connectedMs", "timeoutMs", "elapsedMs"]
type Row = Record<string, unknown>

// Rebuild at both ends of the private file. Never spread worker data into a receipt.
export function safeRow(row: Row) {
  const result: Row = {}
  for (const [key, allowed] of Object.entries(categories)) {
    const value = row[key]
    result[key] = typeof value === "string" && allowed.includes(value) ? value : null
  }
  for (const key of numbers) {
    const value = row[key]
    result[key] = typeof value === "number" && Number.isFinite(value) && value >= 0
      ? Math.min(1_000_000_000, Math.floor(value)) : null
  }
  return result
}

function sample<T>(read: () => T) {
  try { return read() } catch { return undefined }
}

function writable(dir?: string) {
  if (!dir) return
  try {
    accessSync(dir, constants.W_OK | constants.X_OK)
    return statSync(dir).isDirectory() ? "writable" : "blocked"
  } catch { return "blocked" }
}

function resources() {
  const mib = 1024 ** 2
  const limits = sample(() => readFileSync("/proc/self/limits", "utf8"))
  // A host process can be in a systemd scope. The cgroup root then has no
  // memory.current or pids.current even when this worker has limits.
  const scope = sample(() => readFileSync("/proc/self/cgroup", "utf8").match(/^0::(\/.*)$/m)?.[1])
  const groupRoot = join("/sys/fs/cgroup", scope && !scope.split("/").includes("..") ? scope : "")
  const group = (name: string, unit = 1) => sample(() => Number(readFileSync(join(groupRoot, name), "utf8")) / unit)
  return {
    tmp: writable(tmpdir()), runtime: writable(process.env.XDG_RUNTIME_DIR),
    freeMiB: sample(() => freemem() / mib),
    shmMiB: sample(() => { const s = statfsSync("/dev/shm"); return s.bavail * s.bsize / mib }),
    processes: sample(() => readdirSync("/proc").filter(n => /^\d+$/.test(n)).length),
    files: sample(() => readdirSync("/proc/self/fd").length),
    pidLimit: Number(limits?.match(/^Max processes\s+(\d+)/m)?.[1]),
    fileLimit: Number(limits?.match(/^Max open files\s+(\d+)/m)?.[1]),
    cgroupPids: group("pids.current"), cgroupPidLimit: group("pids.max"),
    cgroupMemoryMiB: group("memory.current", mib), cgroupLimitMiB: group("memory.max", mib),
  }
}

function hint(text: string) {
  if (/error while loading shared libraries|library not loaded|cannot open shared object file|\.so\S* => not found/i.test(text)) return "library"
  if (/path too long|too long for.*socket|socket.*(?:name )?too long/i.test(text)) return "socket-length"
  if (/ProcessSingleton|SingletonSocket/i.test(text)) return "singleton"
  if (/no space left on device/i.test(text)) return "storage"
  if (/cannot allocate memory|out of memory/i.test(text)) return "memory"
  if (/too many open files/i.test(text)) return "file-limit"
  if (/resource temporarily unavailable/i.test(text)) return "resource-limit"
  if (/no usable sandbox/i.test(text)) return "sandbox"
  if (/permission denied/i.test(text)) return "permission"
}

export function worker(file: string) {
  const row: Row = { stage: "selection", rejected: 0, ...resources() }
  let start = performance.now(), versionStart = start, cleaning = false
  let child: Pick<Bun.Subprocess, "exitCode" | "signalCode" | "exited"> | undefined
  const elapsed = () => performance.now() - start
  function status() {
    if (!child || row.termination || (child.exitCode == null && !child.signalCode)) return
    row.termination = cleaning ? "during-cleanup" : "before-cleanup"
    row.exitMs = elapsed()
    if (child.signalCode) row.signal = categories.signal.includes(String(child.signalCode)) ? child.signalCode : "other"
    else row.exit = child.exitCode
    // EOF can precede Bun's exit notification. Never treat a cleanup signal as an early exit.
    if ((row.stage === "waiting" || row.stage === "stderr-eof") && (!cleaning || !child.signalCode)) row.stage = "early-exit"
  }
  function diagnostic(text: string) {
    const kind = hint(text)
    if (kind === "library") row.libraries = "missing"
    if (kind && (!row.hint || kind === "library" || kind === "socket-length")) row.hint = kind
  }
  process.once("exit", () => sample(() => {
    status()
    row.elapsedMs = elapsed()
    appendFileSync(file, JSON.stringify(safeRow(row)) + "\n", { mode: 0o600 })
  }))
  return {
    version(bin: string, source: string) {
      versionStart = performance.now()
      row.source = source
      row.family = basename(bin).includes("headless") ? "shell" : "full"
      row.version = row.versionMs = undefined
      row.hint = row.libraries = undefined
    },
    probing() { row.version = "threw" },
    result(result: Bun.SyncSubprocess) {
      row.versionMs = performance.now() - versionStart
      row.version = result.exitCode === 0 ? "passed" : "failed"
      if (result.exitCode !== 0) {
        row.rejected = Number(row.rejected) + 1
        diagnostic(result.stderr?.subarray(0, 8192).toString() ?? "")
        row.rejectedVersion = row.hint === "library" ? "library" : "failed"
      }
    },
    selected() {
      row.stage = "profile-create"
    },
    launch(profile: string) {
      row.profile = writable(profile)
      row.profileSocketBytes = Buffer.byteLength(join(profile, "SingletonSocket"))
      // Chromium may bind in a scoped temp directory and symlink from the profile.
      const bytes = Buffer.byteLength(join(tmpdir(), ".org.chromium.Chromium.scoped_dir.XXXXXX", "SingletonSocket"))
      row.socketBytes = bytes
      const limit = process.platform === "darwin" ? 104 : 108
      // Only full Chromium binds this socket. The profile path is a symlink.
      if (row.family === "full") row.socket = bytes >= limit ? "risk" : "within-limit"
      row.stage = "spawn"
      row.spawn = "failed"
      start = performance.now()
    },
    spawned(proc: typeof child) {
      child = proc
      row.spawn = "started"
      row.stage = "waiting"
      row.stderr = "open"
      void proc?.exited.then(() => sample(status), () => {})
    },
    diagnostic,
    eof() {
      row.stderr = "eof"
      row.eofMs = elapsed()
      if (row.stage === "waiting") row.stage = "stderr-eof"
    },
    readError() {
      row.stderr = "error"
      if (row.stage === "waiting") row.stage = "read-error"
    },
    timeout() { row.timeoutMs = elapsed(); if (row.stage === "waiting") row.stage = "timeout" },
    endpoint() { row.endpointMs = elapsed(); row.stage = "endpoint"; row.libraries = "loaded" },
    connected() { row.connectedMs = elapsed(); row.stage = "connected" },
    cleanup() { status(); cleaning = true },
  }
}

// Insert taps beside existing observations only. No second reader, timer, version check or launch.
// If a landmark changes, run the untouched program and report missing evidence.
function instrument(script: string, file: string) {
  const boundary = "exec 3<&0\nexec \"$BUN\" run - <<'__ICHOR_TRYOUT_PROGRAM__'\n"
  const offset = script.indexOf(boundary)
  if (offset < 0) return
  const header = script.slice(0, offset + boundary.length)
  script = script.slice(header.length)
  const taps = [
    ["const chromeBin = findChrome()", `
let observer
try { observer = (await import(${JSON.stringify(import.meta.path)})).worker(${JSON.stringify(file)}) } catch {}
function tap(method, ...args) { try { observer?.[method](...args) } catch {} }
const chromeBin = findChrome()`],
    ["const candidates = []", "const candidates = []; const sources = new Map()"],
    ["for (const name of [\"chromium\"", 'for (const bin of candidates) sources.set(bin, "override"); for (const name of ["chromium"'],
    ["const homes = new Set()", 'for (const bin of candidates) if (!sources.has(bin)) sources.set(bin, "path"); const homes = new Set()'],
    ["if (worksAsChrome(c))", 'tap("version", c, sources.get(c) ?? "playwright"); if (worksAsChrome(c))'],
    ['return Bun.spawnSync([bin, "--version"], { stdout: "pipe", stderr: "pipe" }).exitCode === 0',
      'tap("probing"); const result = Bun.spawnSync([bin, "--version"], { stdout: "pipe", stderr: "pipe" }); tap("result", result); return result.exitCode === 0'],
    ["const profileDir = mkdtempSync", 'tap("selected"); const profileDir = mkdtempSync'],
    ["chromeProc = Bun.spawn(args,", 'tap("launch", profileDir); chromeProc = Bun.spawn(args,'],
    ["// Drain stdout", 'tap("spawned", chromeProc); // Drain stdout'],
    ['() => reject(new Error("The browser did not start in time."))', '() => { tap("timeout"); reject(new Error("The browser did not start in time.")) }'],
    ["if (done) break\n          buf += dec.decode(value)", 'if (done) { tap("eof"); break }\n          buf += dec.decode(value); tap("diagnostic", buf.slice(-8192))'],
    ["resolve(m[1])", 'tap("endpoint"); resolve(m[1])'],
    ["while (!(await reader.read()).done) {}", 'while (!(await reader.read()).done) {} tap("eof")'],
    ["clearTimeout(timer)\n        reject(e)", 'tap("readError"); clearTimeout(timer)\n        reject(e)'],
    ["ws.onopen = () => {", 'ws.onopen = () => { tap("connected");'],
    ["cleaned = true", 'cleaned = true; tap("cleanup")'],
  ] as const
  for (const [anchor, replacement] of taps) {
    if (!script.includes(anchor)) return
    script = script.replace(anchor, () => replacement)
  }
  return header + script
}

// servers.ts sends a length-delimited base64 shell program followed by private fd 3 input.
// Only rewrite that local program frame. The input tail stays byte-for-byte opaque.
function frame(args: unknown[], file: string) {
  const [cmd, options] = args
  if (!Array.isArray(cmd) || cmd.at(-3) !== "bash" || cmd.at(-2) !== "-lc" || cmd.includes("ssh")) return
  const line = cmd.at(-1)
  const size = typeof line === "string" && /^eval "\$\(head -c (\d+) \| base64 -d\)"$/.exec(line)?.[1]
  if (!size || !options || typeof options !== "object" || !("stdin" in options) || !(options.stdin instanceof Uint8Array)) return
  const input = options.stdin
  const encoded = Buffer.from(input.subarray(0, Number(size))).toString()
  const script = instrument(Buffer.from(encoded, "base64").toString(), file)
  if (!script) return
  const payload = Buffer.from(script).toString("base64")
  const next = [...cmd.slice(0, -1), line.replace(size, String(payload.length))]
  return [next, { ...options, stdin: Buffer.concat([Buffer.from(payload), input.subarray(Number(size))]) }]
}

export function install(file: string) {
  Reflect.set(Bun, "spawn", new Proxy(Bun.spawn, {
    apply(target, self, args) {
      const observed = sample(() => frame(args, file))
      return Reflect.apply(target, self, observed ?? args)
    },
  }))
}

function preload(dir: string, file: string) {
  const path = join(dir, "observe.ts")
  writeFileSync(path, `import { install } from ${JSON.stringify(import.meta.path)}; try { install(${JSON.stringify(file)}) } catch {}\n`, { mode: 0o600, flag: "wx" })
  return path
}

function observations(file: string) {
  const lines = sample(() => readFileSync(file, "utf8").trim().split("\n")) ?? []
  return lines.slice(0, 32).map(line => sample(() => safeRow(JSON.parse(line))) ?? safeRow({}))
}

export function prepare(mode: string, name: string, cmd: string[]) {
  const test = name === "deploy/tests/try-own.ts" ? "try-own" : name === "deploy/tests/tryout.ts" ? "tryout" : "peer"
  const load = mode === "diagnostic-loaded" ? "loaded" : "isolated"
  const file = join(tmpdir(), "startup.jsonl")
  const hook = test === "peer" ? undefined : sample(() => preload(tmpdir(), file))
  return {
    command: hook ? [cmd[0]!, "--preload", hook, ...cmd.slice(1)] : cmd,
    report(code: number, evidence: string) {
      const rows = hook ? observations(file) : []
      // A success marker cannot replace missing startup observations. Preserve
      // the test's own exit separately from the diagnostic command's verdict.
      if (test !== "peer" && evidence.startsWith("browser-")) {
        const expected = test === "try-own" ? 2 : 9
        if (rows.length !== expected || rows.some(row => row.version !== "passed" || row.spawn !== "started" ||
          row.stage !== "connected" || row.endpointMs == null || row.connectedMs == null)) evidence = "incomplete"
      }
      const label = ["browser-read-only-and-revocation", "browser-faults-recovery-and-cleanup", "unavailable",
        "skipped", "incomplete", "peer", "startup-timeout", "startup-early-exit", "cdp-timeout", "cdp-closed",
        "worker-no-answer", "cleanup-failed", "signed-in-failed", "revocation-failed", "recovery-failed",
        "peer-socket-length", "peer-launch-failed", "peer-layout-failed", "app-startup-failed", "cdp-connect-failed",
        "session-setup-failed", "http-permission-failed", "snapshot-failed", "ws-permission-failed", "revocation-http-failed"].includes(evidence) ? evidence : "failed"
      const key = { test, mode: load, attempt: 1, exit: code, evidence: label }
      if (!rows.length) console.log(JSON.stringify({ ...key, observation: null }))
      rows.forEach((observation, i) => console.log(JSON.stringify({ ...key, launch: i + 1, observation })))
      return label
    },
  }
}
