/**
 * Focused subprocess probes for deploy/own-tmp.ts and deploy/check.ts temporary-directory isolation.
 * Runs fallback assertions against ownTmp() first so an old-code proof fails on observed fallback behavior
 * rather than a missing export, then verifies mount selection (deterministic seam + real mount where permitted),
 * privateWork() concurrency and idempotent cleanup, child exit status, signal forwarding and check.ts env forwarding.
 */
import assert from "node:assert/strict"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, isAbsolute, join, resolve } from "node:path"

const repoRoot = join(import.meta.dir, "..", "..")
const ownTmpUrl = new URL("../own-tmp.ts", import.meta.url).href
const checkUrl = new URL("../check.ts", import.meta.url).href

function safeRealpath(p: string): string | undefined {
  try { return realpathSync(p) } catch { return undefined }
}

const TMP_REAL = safeRealpath("/tmp")

function isWithin(target: string, base: string): boolean {
  const absTarget = resolve(target)
  const absBase = resolve(base)
  return absTarget === absBase || absTarget.startsWith(`${absBase}/`)
}

function isUnderTmp(p: string | undefined): boolean {
  if (!p) return false
  if (isWithin(p, "/tmp")) return true
  const real = safeRealpath(p)
  if (real && isWithin(real, "/tmp")) return true
  if (TMP_REAL && TMP_REAL !== "/tmp") {
    if (isWithin(p, TMP_REAL)) return true
    if (real && isWithin(real, TMP_REAL)) return true
  }
  return false
}

function pickSandboxParent(): string {
  const candidates: string[] = []
  const home = process.env.HOME
  if (home && isAbsolute(home) && !isUnderTmp(home)) candidates.push(join(home, ".cache", "ichor-own-tmp-test"))
  const runtime = process.env.XDG_RUNTIME_DIR
  if (runtime && isAbsolute(runtime) && !isUnderTmp(runtime)) candidates.push(join(runtime, "ichor-own-tmp-test"))
  if (existsSync("/var/tmp") && !isUnderTmp("/var/tmp")) {
    const uid = typeof process.getuid === "function" ? String(process.getuid()) : "user"
    candidates.push(join("/var/tmp", `ichor-own-tmp-test-${uid}`))
  }
  candidates.push(join(tmpdir(), "ichor-own-tmp-test"))

  for (const dir of candidates) {
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      return dir
    } catch {}
  }
  throw new Error("Could not create a test sandbox parent directory.")
}

const sandbox = mkdtempSync(join(pickSandboxParent(), `${process.pid}-`))
const extraCleanups: string[] = []

function makeHome(name: string): string {
  const dir = mkdtempSync(join(sandbox, `home-${name}-`))
  return dir
}

function makeExec(dir: string, name: string, body: string): string {
  mkdirSync(dir, { recursive: true })
  const file = join(dir, name)
  writeFileSync(file, body, { mode: 0o755 })
  chmodSync(file, 0o755)
  return file
}

const denyBin = join(sandbox, "bin-deny")
makeExec(denyBin, "unshare", `#!/bin/sh
echo "unshare: mount denied by test" >&2
exit 1
`)

const emptyBin = join(sandbox, "bin-empty")
mkdirSync(emptyBin, { recursive: true })

const seamBin = join(sandbox, "bin-seam")
makeExec(seamBin, "unshare", `#!/bin/sh
saw_mount=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    --mount) saw_mount=1; shift ;;
    --user|--map-current-user|--keep-caps) shift ;;
    bash) shift; break ;;
    *) echo "unexpected unshare arg: $1" >&2; exit 2 ;;
  esac
done
[ "$saw_mount" -eq 1 ] || { echo "missing --mount" >&2; exit 2; }
[ "$1" = "-c" ] || { echo "expected -c" >&2; exit 2; }
shift
shift
dir="$1"
shift
[ -d "$dir" ] || { echo "missing backing dir: $dir" >&2; exit 2; }
if [ "$#" -eq 0 ]; then
  [ -n "\${ICHOR_SEAM_PROBE_LOG:-}" ] && printf '%s\\n' "$dir" >> "$ICHOR_SEAM_PROBE_LOG"
  exit 0
fi
[ -n "\${ICHOR_SEAM_DIR_LOG:-}" ] && printf '%s\\n' "$dir" > "$ICHOR_SEAM_DIR_LOG"
exec "$@"
`)

// Probe 1: imports ONLY ownTmp (compatible with old code so before-proof fails on fallback behavior, not missing export).
const ownTmpOnlyProbe = join(sandbox, "probe-owntmp-only.ts")
writeFileSync(ownTmpOnlyProbe, `
import { writeFileSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { ownTmp } from ${JSON.stringify(ownTmpUrl)}

const opts: Record<string, string> = {}
if (process.env.PROBE_PLATFORM) opts.platform = process.env.PROBE_PLATFORM
await (ownTmp as (o?: Record<string, string>) => Promise<void>)(Object.keys(opts).length ? opts : undefined)

const td = process.env.TMPDIR ?? ""
let writable = false
if (td) {
  try {
    const marker = join(td, "probe-write.txt")
    writeFileSync(marker, "ok")
    writable = readFileSync(marker, "utf8") === "ok"
  } catch {}
}
console.log(JSON.stringify({
  home: process.env.HOME ?? "",
  tmpdir: td,
  ownTmpState: process.env.ICHOR_OWN_TMP ?? "",
  cwd: process.cwd(),
  writable,
}))
`)

// Probe 2: full ownTmp + privateWork + exit/signal + check.ts probe (loaded dynamically after old-code fallback checks).
const fullProbe = join(sandbox, "probe-full.ts")
writeFileSync(fullProbe, `
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

const mode = process.argv[2] ?? ""
const mod = await import(${JSON.stringify(ownTmpUrl)})
const opts: Record<string, string> = {}
if (process.env.PROBE_PLATFORM) opts.platform = process.env.PROBE_PLATFORM

if (mode === "mount-seam" || mode === "real-mount") {
  await mod.ownTmp(Object.keys(opts).length ? opts : undefined)
  const w1 = mod.privateWork("work-a-")
  const w2 = mod.privateWork("work-b-")
  writeFileSync(join(w1, "a.txt"), "a")
  writeFileSync(join(w2, "b.txt"), "b")
  const ok1 = readFileSync(join(w1, "a.txt"), "utf8") === "a"
  const ok2 = readFileSync(join(w2, "b.txt"), "utf8") === "b"
  const tmpEntries = process.env.ICHOR_OWN_TMP === "1" ? readdirSync("/tmp").sort() : []
  console.log(JSON.stringify({
    home: process.env.HOME ?? "",
    tmpdir: process.env.TMPDIR ?? "",
    ownTmpState: process.env.ICHOR_OWN_TMP ?? "",
    w1,
    w2,
    writable: ok1 && ok2,
    tmpEntries,
  }))
} else if (mode === "child-fail") {
  await mod.ownTmp(Object.keys(opts).length ? opts : undefined)
  const w = mod.privateWork("fail-")
  writeFileSync(join(w, "x.txt"), "x")
  console.log(JSON.stringify({ w, home: process.env.HOME ?? "", ownTmpState: process.env.ICHOR_OWN_TMP ?? "" }))
  process.exit(42)
} else if (mode === "interrupt") {
  await mod.ownTmp(Object.keys(opts).length ? opts : undefined)
  const w = mod.privateWork("sig-")
  writeFileSync(join(w, "alive.txt"), "1")
  console.log(JSON.stringify({
    w,
    tmpdir: process.env.TMPDIR ?? "",
    home: process.env.HOME ?? "",
    ownTmpState: process.env.ICHOR_OWN_TMP ?? "",
  }))
  setInterval(() => {}, 1_000)
} else if (mode === "concurrent") {
  await mod.ownTmp(Object.keys(opts).length ? opts : undefined)
  const w1 = mod.privateWork("conc-")
  const w2 = mod.privateWork("conc-")
  writeFileSync(join(w1, "1.txt"), "1")
  writeFileSync(join(w2, "2.txt"), "2")
  const ok = readFileSync(join(w1, "1.txt"), "utf8") === "1" && readFileSync(join(w2, "2.txt"), "utf8") === "2"
  // Pre-delete w1 to verify idempotent exit cleanup does not fail when caller already cleaned up.
  rmSync(w1, { recursive: true, force: true })
  console.log(JSON.stringify({
    home: process.env.HOME ?? "",
    tmpdir: process.env.TMPDIR ?? "",
    w1,
    w2,
    w1PreDeleted: !existsSync(w1),
    writable: ok,
  }))
} else if (mode === "direct-private-work") {
  const w1 = mod.privateWork("direct-")
  const w2 = mod.privateWork("../escape/direct")
  writeFileSync(join(w1, "a.txt"), "a")
  writeFileSync(join(w2, "b.txt"), "b")
  console.log(JSON.stringify({
    home: process.env.HOME ?? "",
    w1,
    w2,
    writable: readFileSync(join(w1, "a.txt"), "utf8") === "a" && readFileSync(join(w2, "b.txt"), "utf8") === "b",
  }))
} else if (mode === "check-env") {
  await mod.ownTmp(Object.keys(opts).length ? opts : undefined)
  const check = await import(${JSON.stringify(checkUrl)})
  const parts = check.checkParts()
  const pick = (name: string) => parts.find((p: { name: string }) => p.name === name)
  const smoke = pick("deploy/smoke.ts")
  const push = pick("deploy/push.ts")
  const tsc = pick("tsc --noEmit")
  const ownTest = pick("deploy/tests/own-tmp.ts")
  console.log(JSON.stringify({
    selectedTmpdir: process.env.TMPDIR ?? "",
    selectedState: process.env.ICHOR_OWN_TMP ?? "",
    smokeEnv: smoke?.env ?? null,
    pushEnv: push?.env ?? null,
    tscEnv: tsc?.env ?? null,
    testEnv: ownTest?.env ?? null,
    testHasMkTmp: typeof ownTest?.mkTmp === "function",
  }))
} else {
  throw new Error("Unknown probe mode: " + mode)
}
`)

function cleanBaseEnv(overrides: Record<string, string | undefined>): Record<string, string> {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
  }
  for (const [k, v] of Object.entries(overrides)) {
    if (v !== undefined) env[k] = v
  }
  return env
}

function runProbeSync(script: string, args: string[], env: Record<string, string>, cwd = repoRoot) {
  const res = Bun.spawnSync([process.execPath, script, ...args], { cwd, env })
  return {
    code: res.exitCode,
    stdout: res.stdout.toString("utf8"),
    stderr: res.stderr.toString("utf8"),
  }
}

function lastJson<T>(stdout: string, label: string): T {
  const lines = stdout.trim().split(/\r?\n/).filter(Boolean)
  const last = lines[lines.length - 1]
  assert(last, `${label}: expected JSON output, got empty stdout`)
  return JSON.parse(last) as T
}

async function readFirstLine(stream: ReadableStream<Uint8Array>, timeoutMs: number): Promise<string> {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let buf = ""
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Timed out waiting for probe output after ${timeoutMs}ms`)), timeoutMs)
    })
    for (;;) {
      const next = await Promise.race([reader.read(), deadline])
      if (next.done) break
      buf += decoder.decode(next.value, { stream: true })
      const nl = buf.indexOf("\n")
      if (nl !== -1) return buf.slice(0, nl)
    }
    return buf
  } finally {
    if (timer) clearTimeout(timer)
    reader.releaseLock()
  }
}

async function waitExited(
  proc: { readonly exited: Promise<number>; kill(sig?: NodeJS.Signals | number): void },
  timeoutMs: number,
): Promise<number> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      proc.exited,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          try { proc.kill("SIGKILL") } catch {}
          reject(new Error(`Timed out waiting for interrupted probe to exit after ${timeoutMs}ms`))
        }, timeoutMs)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

type OwnTmpOnlyOut = { home: string; tmpdir: string; ownTmpState: string; cwd: string; writable: boolean }

try {
  // -----------------------------------------------------------------------------------------------
  // 1. Forced mount denial (RUNS FIRST so old-code proof fails on observed fallback behavior)
  // -----------------------------------------------------------------------------------------------
  {
    const home = makeHome("denied")
    const r = runProbeSync(ownTmpOnlyProbe, [], cleanBaseEnv({
      PATH: `${denyBin}:${process.env.PATH ?? ""}`,
      HOME: home,
      TMPDIR: "/tmp",
      PROBE_PLATFORM: "linux",
    }))
    assert.equal(r.code, 0, `Forced mount denial probe failed (exit ${r.code}): ${r.stderr}`)
    const out = lastJson<OwnTmpOnlyOut>(r.stdout, "forced mount denial")
    assert.equal(out.home, home, "Forced mount denial must keep HOME intact")
    assert(
      out.tmpdir && isAbsolute(out.tmpdir) && !isUnderTmp(out.tmpdir),
      `Forced mount denial: expected ownTmp() fallback to set private TMPDIR outside /tmp, got ${JSON.stringify(out.tmpdir)}`,
    )
    assert(isWithin(out.tmpdir, join(home, ".cache", "ichor-tmp")), `Expected fallback under HOME/.cache/ichor-tmp, got ${out.tmpdir}`)
    assert.equal(out.ownTmpState, "fallback", `Expected ICHOR_OWN_TMP="fallback", got ${JSON.stringify(out.ownTmpState)}`)
    assert.equal(out.writable, true, "Fallback TMPDIR must be writable")
    assert(!existsSync(out.tmpdir), `Fallback TMPDIR was not cleaned up on exit: ${out.tmpdir}`)
  }

  // -----------------------------------------------------------------------------------------------
  // 2. Skipped mount via ICHOR_PROOF
  // -----------------------------------------------------------------------------------------------
  {
    const home = makeHome("proof")
    const probeLog = join(sandbox, "proof-probe.log")
    const r = runProbeSync(ownTmpOnlyProbe, [], cleanBaseEnv({
      PATH: `${seamBin}:${process.env.PATH ?? ""}`,
      HOME: home,
      ICHOR_PROOF: "proof-run-1",
      ICHOR_SEAM_PROBE_LOG: probeLog,
      PROBE_PLATFORM: "linux",
    }))
    assert.equal(r.code, 0, `ICHOR_PROOF probe failed (exit ${r.code}): ${r.stderr}`)
    const out = lastJson<OwnTmpOnlyOut>(r.stdout, "ICHOR_PROOF")
    assert(!existsSync(probeLog), "ICHOR_PROOF must skip unshare mount probe")
    assert.equal(out.home, home, "ICHOR_PROOF fallback must keep HOME intact")
    assert(out.tmpdir && isAbsolute(out.tmpdir) && !isUnderTmp(out.tmpdir), `ICHOR_PROOF must set private TMPDIR outside /tmp, got ${out.tmpdir}`)
    assert.equal(out.ownTmpState, "fallback")
    assert.equal(out.writable, true)
    assert(!existsSync(out.tmpdir), `ICHOR_PROOF fallback TMPDIR was not cleaned up: ${out.tmpdir}`)
  }

  // -----------------------------------------------------------------------------------------------
  // 3. Explicit skip via ICHOR_OWN_TMP="0" and "skip"
  // -----------------------------------------------------------------------------------------------
  for (const skipVal of ["0", "skip"] as const) {
    const home = makeHome(`skip-${skipVal}`)
    const probeLog = join(sandbox, `skip-${skipVal}-probe.log`)
    const r = runProbeSync(ownTmpOnlyProbe, [], cleanBaseEnv({
      PATH: `${seamBin}:${process.env.PATH ?? ""}`,
      HOME: home,
      ICHOR_OWN_TMP: skipVal,
      ICHOR_SEAM_PROBE_LOG: probeLog,
      PROBE_PLATFORM: "linux",
    }))
    assert.equal(r.code, 0, `Skip (${skipVal}) probe failed (exit ${r.code}): ${r.stderr}`)
    const out = lastJson<OwnTmpOnlyOut>(r.stdout, `skip ${skipVal}`)
    assert(!existsSync(probeLog), `ICHOR_OWN_TMP=${skipVal} must skip mount probe`)
    assert.equal(out.home, home)
    assert(out.tmpdir && isAbsolute(out.tmpdir) && !isUnderTmp(out.tmpdir), `Skip (${skipVal}) must set private TMPDIR outside /tmp, got ${out.tmpdir}`)
    assert.equal(out.ownTmpState, "fallback")
    assert.equal(out.writable, true)
    assert(!existsSync(out.tmpdir), `Skip (${skipVal}) fallback dir was not cleaned up: ${out.tmpdir}`)
  }

  // -----------------------------------------------------------------------------------------------
  // 4. Missing unshare binary (empty PATH)
  // -----------------------------------------------------------------------------------------------
  {
    const home = makeHome("missing-unshare")
    const r = runProbeSync(ownTmpOnlyProbe, [], cleanBaseEnv({
      PATH: emptyBin,
      HOME: home,
      PROBE_PLATFORM: "linux",
    }))
    assert.equal(r.code, 0, `Missing unshare probe failed (exit ${r.code}): ${r.stderr}`)
    const out = lastJson<OwnTmpOnlyOut>(r.stdout, "missing unshare")
    assert.equal(out.home, home)
    assert(out.tmpdir && isAbsolute(out.tmpdir) && !isUnderTmp(out.tmpdir), `Missing unshare must set private TMPDIR outside /tmp, got ${out.tmpdir}`)
    assert.equal(out.ownTmpState, "fallback")
    assert.equal(out.writable, true)
    assert(!existsSync(out.tmpdir), `Missing unshare fallback dir was not cleaned up: ${out.tmpdir}`)
  }

  // -----------------------------------------------------------------------------------------------
  // 5. Non-Linux platform
  // -----------------------------------------------------------------------------------------------
  {
    const home = makeHome("darwin")
    const probeLog = join(sandbox, "darwin-probe.log")
    const r = runProbeSync(ownTmpOnlyProbe, [], cleanBaseEnv({
      PATH: `${seamBin}:${process.env.PATH ?? ""}`,
      HOME: home,
      ICHOR_SEAM_PROBE_LOG: probeLog,
      PROBE_PLATFORM: "darwin",
    }))
    assert.equal(r.code, 0, `Non-Linux probe failed (exit ${r.code}): ${r.stderr}`)
    const out = lastJson<OwnTmpOnlyOut>(r.stdout, "non-linux")
    assert(!existsSync(probeLog), "Non-Linux must not invoke unshare")
    assert.equal(out.home, home)
    assert(out.tmpdir && isAbsolute(out.tmpdir) && !isUnderTmp(out.tmpdir), `Non-Linux must set private TMPDIR outside /tmp, got ${out.tmpdir}`)
    assert.equal(out.ownTmpState, "fallback")
    assert.equal(out.writable, true)
    assert(!existsSync(out.tmpdir), `Non-Linux fallback dir was not cleaned up: ${out.tmpdir}`)
  }

  // -----------------------------------------------------------------------------------------------
  // 6. Paths under /tmp (cwd under /tmp, HOME under /tmp, and inherited private TMPDIR)
  // -----------------------------------------------------------------------------------------------
  {
    // 6a: cwd under /tmp must skip mount so checkout is not hidden
    const home = makeHome("cwd-tmp")
    const tmpCwd = mkdtempSync("/tmp/ichor-owntmp-cwd-")
    extraCleanups.push(tmpCwd)
    const probeLog = join(sandbox, "cwd-tmp-probe.log")
    const r = runProbeSync(ownTmpOnlyProbe, [], cleanBaseEnv({
      PATH: `${seamBin}:${process.env.PATH ?? ""}`,
      HOME: home,
      ICHOR_SEAM_PROBE_LOG: probeLog,
      PROBE_PLATFORM: "linux",
    }), tmpCwd)
    assert.equal(r.code, 0, `cwd under /tmp probe failed (exit ${r.code}): ${r.stderr}`)
    const out = lastJson<OwnTmpOnlyOut>(r.stdout, "cwd under /tmp")
    assert(!existsSync(probeLog), "cwd under /tmp must skip mount")
    assert.equal(out.home, home)
    assert.equal(safeRealpath(out.cwd), safeRealpath(tmpCwd), "cwd under /tmp must remain visible")
    assert(out.tmpdir && !isUnderTmp(out.tmpdir), `cwd under /tmp must establish TMPDIR outside /tmp, got ${out.tmpdir}`)
    assert.equal(out.writable, true)
    assert(!existsSync(out.tmpdir), `cwd under /tmp fallback dir was not cleaned up: ${out.tmpdir}`)
  }

  {
    // 6b: HOME under /tmp with no TMPDIR -> keeps HOME intact and picks private parent outside /tmp
    const tmpHome = mkdtempSync("/tmp/ichor-owntmp-home-")
    extraCleanups.push(tmpHome)
    const probeLog = join(sandbox, "home-tmp-probe.log")
    const r = runProbeSync(ownTmpOnlyProbe, [], cleanBaseEnv({
      PATH: `${seamBin}:${process.env.PATH ?? ""}`,
      HOME: tmpHome,
      XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
      ICHOR_SEAM_PROBE_LOG: probeLog,
      PROBE_PLATFORM: "linux",
    }))
    assert.equal(r.code, 0, `HOME under /tmp probe failed (exit ${r.code}): ${r.stderr}`)
    const out = lastJson<OwnTmpOnlyOut>(r.stdout, "HOME under /tmp")
    assert(!existsSync(probeLog), "HOME under /tmp must skip mount")
    assert.equal(out.home, tmpHome, "HOME under /tmp must stay unchanged")
    assert(out.tmpdir && isAbsolute(out.tmpdir) && !isUnderTmp(out.tmpdir), `HOME under /tmp must still choose TMPDIR outside /tmp, got ${out.tmpdir}`)
    assert.equal(out.writable, true)
    assert(!existsSync(out.tmpdir), `HOME under /tmp fallback dir was not cleaned up: ${out.tmpdir}`)
  }

  {
    // 6c: Suitable inherited private TMPDIR is honored and caller's unrelated files are preserved
    const inheritedTmp = mkdtempSync(join(sandbox, "inherited-private-"))
    const keepFile = join(inheritedTmp, "keep.txt")
    writeFileSync(keepFile, "preserve")
    const tmpHome = mkdtempSync("/tmp/ichor-owntmp-home2-")
    extraCleanups.push(tmpHome)
    const r = runProbeSync(ownTmpOnlyProbe, [], cleanBaseEnv({
      PATH: `${denyBin}:${process.env.PATH ?? ""}`,
      HOME: tmpHome,
      TMPDIR: inheritedTmp,
      ICHOR_PROOF: "inherited-check",
    }))
    assert.equal(r.code, 0, `Inherited private TMPDIR probe failed (exit ${r.code}): ${r.stderr}`)
    const out = lastJson<OwnTmpOnlyOut>(r.stdout, "inherited private TMPDIR")
    assert.equal(out.home, tmpHome)
    assert(isWithin(out.tmpdir, inheritedTmp) && out.tmpdir !== inheritedTmp, `Expected unique dir inside inherited TMPDIR, got ${out.tmpdir}`)
    assert.equal(out.writable, true)
    assert(!existsSync(out.tmpdir), `Owned subdir inside inherited TMPDIR was not cleaned up: ${out.tmpdir}`)
    assert.equal(readFileSync(keepFile, "utf8"), "preserve", "Inherited TMPDIR unrelated file must remain untouched")
  }

  // -----------------------------------------------------------------------------------------------
  // 7. Stale-directory safety (dead PID swept, live PID and unrelated dirs kept)
  // -----------------------------------------------------------------------------------------------
  {
    const home = makeHome("stale")
    const cacheRoot = join(home, ".cache", "ichor-tmp")
    mkdirSync(cacheRoot, { recursive: true, mode: 0o700 })
    // Spawn a trivial child and wait for it to exit so we have a real dead PID.
    const deadChild = Bun.spawn([process.execPath, "-e", ""], { stdout: "ignore", stderr: "ignore" })
    const deadPid = deadChild.pid
    await deadChild.exited
    const staleDir = join(cacheRoot, `${deadPid}-stale`)
    const liveDir = join(cacheRoot, `${process.pid}-live`)
    const otherDir = join(cacheRoot, "unrelated-keep")
    mkdirSync(staleDir)
    mkdirSync(liveDir)
    mkdirSync(otherDir)

    const r = runProbeSync(ownTmpOnlyProbe, [], cleanBaseEnv({
      PATH: `${denyBin}:${process.env.PATH ?? ""}`,
      HOME: home,
      ICHOR_PROOF: "stale-check",
    }))
    assert.equal(r.code, 0, `Stale cleanup probe failed (exit ${r.code}): ${r.stderr}`)
    const out = lastJson<OwnTmpOnlyOut>(r.stdout, "stale cleanup")
    assert(!existsSync(staleDir), `Dead-PID stale directory should have been cleaned: ${staleDir}`)
    assert(existsSync(liveDir), `Live-PID directory must not be removed: ${liveDir}`)
    assert(existsSync(otherDir), `Unrelated directory must not be removed: ${otherDir}`)
    assert(!existsSync(out.tmpdir), `Run fallback dir was not cleaned up: ${out.tmpdir}`)
  }

  // -----------------------------------------------------------------------------------------------
  // 8. Deterministic mount seam: mount selection, privateWork on mounted /tmp, unchanged HOME, cleanup
  // -----------------------------------------------------------------------------------------------
  {
    const home = makeHome("seam-ok")
    const dirLog = join(sandbox, "seam-ok-dir.log")
    const r = runProbeSync(fullProbe, ["mount-seam"], cleanBaseEnv({
      PATH: `${seamBin}:${process.env.PATH ?? ""}`,
      HOME: home,
      ICHOR_SEAM_DIR_LOG: dirLog,
      PROBE_PLATFORM: "linux",
    }))
    assert.equal(r.code, 0, `Mount seam probe failed (exit ${r.code}): ${r.stderr}`)
    const out = lastJson<{ home: string; tmpdir: string; ownTmpState: string; w1: string; w2: string; writable: boolean }>(r.stdout, "mount seam")
    assert(existsSync(dirLog), "Mount seam did not execute unshare wrapper")
    const backingDir = readFileSync(dirLog, "utf8").trim()
    assert(isWithin(backingDir, join(home, ".cache", "ichor-tmp")), `Unexpected mount backing dir: ${backingDir}`)
    assert.equal(out.home, home, "Mount path must keep HOME intact")
    assert.equal(out.tmpdir, "/tmp", "Mount path must set TMPDIR=/tmp")
    assert.equal(out.ownTmpState, "1", "Mount path must set ICHOR_OWN_TMP=1")
    assert(isWithin(out.w1, "/tmp") && isWithin(out.w2, "/tmp"), `Expected privateWork under /tmp on mount path, got ${out.w1}, ${out.w2}`)
    assert.notEqual(out.w1, out.w2, "privateWork must return distinct directories")
    assert.equal(out.writable, true)
    assert(!existsSync(backingDir), `Mount backing dir was not cleaned up on exit: ${backingDir}`)
    assert(!existsSync(out.w1) && !existsSync(out.w2), `privateWork dirs were not cleaned up on exit: ${out.w1}, ${out.w2}`)
  }

  // -----------------------------------------------------------------------------------------------
  // 9. Nonzero child exit status preserved on mount seam + cleanup
  // -----------------------------------------------------------------------------------------------
  {
    const home = makeHome("seam-fail")
    const dirLog = join(sandbox, "seam-fail-dir.log")
    const r = runProbeSync(fullProbe, ["child-fail"], cleanBaseEnv({
      PATH: `${seamBin}:${process.env.PATH ?? ""}`,
      HOME: home,
      ICHOR_SEAM_DIR_LOG: dirLog,
      PROBE_PLATFORM: "linux",
    }))
    assert.equal(r.code, 42, `Expected mount wrapper to preserve child exit code 42, got ${r.code} (stderr: ${r.stderr})`)
    const out = lastJson<{ w: string; home: string; ownTmpState: string }>(r.stdout, "child fail")
    const backingDir = readFileSync(dirLog, "utf8").trim()
    assert.equal(out.home, home)
    assert.equal(out.ownTmpState, "1")
    assert(!existsSync(backingDir), `Mount backing dir leaked after child failure: ${backingDir}`)
    assert(!existsSync(out.w), `privateWork dir leaked after child failure: ${out.w}`)
  }

  // -----------------------------------------------------------------------------------------------
  // 10. Interruption (SIGTERM) forwarding and cleanup on BOTH mount seam and fallback path
  // -----------------------------------------------------------------------------------------------
  {
    // 10a: Mount seam interruption
    const home = makeHome("seam-sig")
    const dirLog = join(sandbox, "seam-sig-dir.log")
    const proc = Bun.spawn([process.execPath, fullProbe, "interrupt"], {
      cwd: repoRoot,
      env: cleanBaseEnv({
        PATH: `${seamBin}:${process.env.PATH ?? ""}`,
        HOME: home,
        ICHOR_SEAM_DIR_LOG: dirLog,
        PROBE_PLATFORM: "linux",
      }),
      stdout: "pipe",
      stderr: "pipe",
    })
    try {
      const readyLine = (await readFirstLine(proc.stdout, 15_000)).trim()
      if (!readyLine) {
        const errText = await new Response(proc.stderr).text()
        throw new Error(`Mount seam interrupt probe exited before ready line: ${errText}`)
      }
      const ready = JSON.parse(readyLine) as { w: string; tmpdir: string; home: string; ownTmpState: string }
      const backingDir = readFileSync(dirLog, "utf8").trim()
      assert.equal(ready.ownTmpState, "1")
      assert(existsSync(ready.w), "Expected privateWork dir to exist before SIGTERM")
      assert(existsSync(backingDir), "Expected mount backing dir to exist before SIGTERM")

      proc.kill("SIGTERM")
      const code = await waitExited(proc, 15_000)
      assert(code !== 0, `Expected non-zero exit after SIGTERM on mount seam, got ${code}`)
      assert(code === 143 || proc.signalCode === "SIGTERM", `Expected SIGTERM exit (143), got code=${code} signal=${proc.signalCode}`)
      assert(!existsSync(ready.w), `privateWork dir leaked after mount SIGTERM: ${ready.w}`)
      assert(!existsSync(backingDir), `Mount backing dir leaked after mount SIGTERM: ${backingDir}`)
    } finally {
      try { proc.kill("SIGKILL") } catch {}
    }
  }

  {
    // 10b: Fallback path interruption
    const home = makeHome("fb-sig")
    const proc = Bun.spawn([process.execPath, fullProbe, "interrupt"], {
      cwd: repoRoot,
      env: cleanBaseEnv({
        PATH: `${denyBin}:${process.env.PATH ?? ""}`,
        HOME: home,
        ICHOR_PROOF: "sig-fallback",
      }),
      stdout: "pipe",
      stderr: "pipe",
    })
    try {
      const readyLine = (await readFirstLine(proc.stdout, 15_000)).trim()
      if (!readyLine) {
        const errText = await new Response(proc.stderr).text()
        throw new Error(`Fallback interrupt probe exited before ready line: ${errText}`)
      }
      const ready = JSON.parse(readyLine) as { w: string; tmpdir: string; home: string; ownTmpState: string }
      assert.equal(ready.ownTmpState, "fallback")
      assert(existsSync(ready.tmpdir) && existsSync(ready.w), "Expected fallback dirs to exist before SIGTERM")

      proc.kill("SIGTERM")
      const code = await waitExited(proc, 15_000)
      assert(code === 143 || proc.signalCode === "SIGTERM", `Expected SIGTERM exit (143) on fallback, got code=${code} signal=${proc.signalCode}`)
      assert(!existsSync(ready.w), `privateWork dir leaked after fallback SIGTERM: ${ready.w}`)
      assert(!existsSync(ready.tmpdir), `Fallback TMPDIR leaked after fallback SIGTERM: ${ready.tmpdir}`)
    } finally {
      try { proc.kill("SIGKILL") } catch {}
    }
  }

  // -----------------------------------------------------------------------------------------------
  // 11. Real mount probe (where permitted; otherwise report clearly why unavailable)
  // -----------------------------------------------------------------------------------------------
  let realMountReport: string
  {
    const home = makeHome("real")
    const hostSentinel = join("/tmp", `ichor-owntmp-host-sentinel-${process.pid}-${Date.now()}`)
    let wroteSentinel = false
    try {
      writeFileSync(hostSentinel, "host")
      wroteSentinel = true
      extraCleanups.push(hostSentinel)
    } catch {}
    const r = runProbeSync(fullProbe, ["real-mount"], cleanBaseEnv({
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: home,
    }), sandbox)
    assert.equal(r.code, 0, `Real mount probe failed (exit ${r.code}): ${r.stderr}`)
    const out = lastJson<{ home: string; tmpdir: string; ownTmpState: string; w1: string; w2: string; writable: boolean; tmpEntries: string[] }>(r.stdout, "real mount")
    assert.equal(out.home, home, "Real mount probe must keep HOME intact")
    assert.equal(out.writable, true)
    assert.notEqual(out.w1, out.w2)
    assert(!existsSync(out.w1) && !existsSync(out.w2), "Real mount probe work dirs must be cleaned up")

    if (out.ownTmpState === "1") {
      assert.equal(out.tmpdir, "/tmp")
      assert(out.tmpEntries.includes(basename(out.w1)) && out.tmpEntries.includes(basename(out.w2)),
        `Real private /tmp missing own work dirs: ${JSON.stringify(out.tmpEntries)}`)
      if (wroteSentinel) {
        assert(!out.tmpEntries.includes(basename(hostSentinel)),
          `Real private /tmp exposed host /tmp sentinel ${basename(hostSentinel)}`)
      }
      const cacheRoot = join(home, ".cache", "ichor-tmp")
      const leftover = existsSync(cacheRoot) ? readdirSync(cacheRoot) : []
      assert.deepEqual(leftover, [], `Real mount left backing dir behind: ${JSON.stringify(leftover)}`)
      realMountReport = "real mount available and verified isolated"
    } else {
      assert.equal(out.ownTmpState, "fallback")
      assert(out.tmpdir && !isUnderTmp(out.tmpdir), `Real mount fallback must be outside /tmp, got ${out.tmpdir}`)
      assert(!existsSync(out.tmpdir), `Real mount fallback TMPDIR leaked: ${out.tmpdir}`)
      let reason = `platform=${process.platform}`
      if (process.platform === "linux") {
        const probeDir = mkdtempSync(join(sandbox, "real-check-"))
        try {
          const check = Bun.spawnSync(["unshare", "--user", "--map-current-user", "--keep-caps", "--mount", "bash", "-c", 'mount --bind "$0" /tmp', probeDir])
          reason = `unshare exit=${check.exitCode} (${check.stderr.toString("utf8").trim() || "no stderr"})`
        } catch (err) {
          reason = `unshare unavailable (${err instanceof Error ? err.message : String(err)})`
        } finally {
          rmSync(probeDir, { recursive: true, force: true })
        }
      }
      realMountReport = `real mount unavailable (${reason}); fallback verified`
    }
  }

  // -----------------------------------------------------------------------------------------------
  // 12. Concurrent distinct directories + direct privateWork() without ownTmp() + idempotent cleanup
  // -----------------------------------------------------------------------------------------------
  {
    const home = makeHome("concurrent")
    const runs = await Promise.all(Array.from({ length: 4 }, async () => {
      const proc = Bun.spawn([process.execPath, fullProbe, "concurrent"], {
        cwd: repoRoot,
        env: cleanBaseEnv({
          PATH: `${denyBin}:${process.env.PATH ?? ""}`,
          HOME: home,
          ICHOR_PROOF: "concurrent-check",
        }),
        stdout: "pipe",
        stderr: "pipe",
      })
      const [code, stdout, stderr] = await Promise.all([
        proc.exited,
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ])
      assert.equal(code, 0, `Concurrent probe failed (exit ${code}): ${stderr}`)
      return lastJson<{ home: string; tmpdir: string; w1: string; w2: string; w1PreDeleted: boolean; writable: boolean }>(stdout, "concurrent")
    }))

    const allDirs = runs.flatMap(r => [r.w1, r.w2])
    assert.equal(new Set(allDirs).size, 8, `Expected 8 distinct concurrent directories, got ${JSON.stringify(allDirs)}`)
    for (const r of runs) {
      assert.equal(r.home, home)
      assert.equal(r.writable, true)
      assert.equal(r.w1PreDeleted, true)
      assert(!isUnderTmp(r.tmpdir) && !isUnderTmp(r.w1) && !isUnderTmp(r.w2))
      assert(!existsSync(r.w1) && !existsSync(r.w2) && !existsSync(r.tmpdir), "Concurrent dirs were not cleaned up")
    }
  }

  {
    // Direct privateWork() without ownTmp() when TMPDIR=/tmp
    const home = makeHome("direct")
    const r = runProbeSync(fullProbe, ["direct-private-work"], cleanBaseEnv({
      PATH: `${denyBin}:${process.env.PATH ?? ""}`,
      HOME: home,
      TMPDIR: "/tmp",
    }))
    assert.equal(r.code, 0, `Direct privateWork probe failed (exit ${r.code}): ${r.stderr}`)
    const out = lastJson<{ home: string; w1: string; w2: string; writable: boolean }>(r.stdout, "direct privateWork")
    assert.equal(out.home, home)
    assert.equal(out.writable, true)
    assert.notEqual(out.w1, out.w2)
    assert(isAbsolute(out.w1) && !isUnderTmp(out.w1), `Direct privateWork must avoid shared /tmp, got ${out.w1}`)
    assert(isAbsolute(out.w2) && !isUnderTmp(out.w2), `Direct privateWork must sanitize prefix and avoid shared /tmp, got ${out.w2}`)
    assert(isWithin(out.w1, join(home, ".cache", "ichor-tmp")) && isWithin(out.w2, join(home, ".cache", "ichor-tmp")))
    assert(!existsSync(out.w1) && !existsSync(out.w2), "Direct privateWork dirs were not cleaned up on exit")
  }

  // -----------------------------------------------------------------------------------------------
  // 13. deploy/check.ts forwards selected TMPDIR and mount state without leaking extra env vars
  // -----------------------------------------------------------------------------------------------
  {
    type CheckEnvOut = {
      selectedTmpdir: string
      selectedState: string
      smokeEnv: Record<string, string> | null
      pushEnv: Record<string, string> | null
      tscEnv: Record<string, string> | null
      testEnv: Record<string, string> | null
      testHasMkTmp: boolean
    }

    // 13a: Fallback path forwarding
    const homeFb = makeHome("check-fb")
    const rFb = runProbeSync(fullProbe, ["check-env"], cleanBaseEnv({
      PATH: `${denyBin}:${process.env.PATH ?? ""}`,
      HOME: homeFb,
      ICHOR_PROOF: "check-env-fb",
      TS_KEY: "secret-ts-key",
      ICHOR_KEY: "secret-ichor-key",
      SECRET_LEAK: "must-not-leak",
    }))
    assert.equal(rFb.code, 0, `check.ts fallback env probe failed (exit ${rFb.code}): ${rFb.stderr}`)
    const outFb = lastJson<CheckEnvOut>(rFb.stdout, "check.ts fallback env")
    assert.equal(outFb.selectedState, "fallback")
    assert(outFb.selectedTmpdir && !isUnderTmp(outFb.selectedTmpdir))
    assert(!existsSync(outFb.selectedTmpdir), "check.ts fallback probe TMPDIR was not cleaned up")
    for (const [label, env] of [["smoke", outFb.smokeEnv], ["push", outFb.pushEnv], ["tsc", outFb.tscEnv]] as const) {
      assert(env, `Missing ${label} part in checkParts()`)
      assert.deepEqual(Object.keys(env).sort(), ["HOME", "ICHOR_OWN_TMP", "PATH", "TMPDIR"], `Unexpected env keys for ${label}: ${Object.keys(env).join(", ")}`)
      assert.equal(env.HOME, homeFb)
      assert.equal(env.TMPDIR, outFb.selectedTmpdir)
      assert.equal(env.ICHOR_OWN_TMP, "fallback")
    }
    assert(outFb.testEnv && outFb.testHasMkTmp, "testParts() entry must preserve mkTmp sandbox")
    assert.deepEqual(Object.keys(outFb.testEnv).sort(), ["ICHOR_TEST", "PATH"], `testParts() must keep existing sandbox env keys, got ${Object.keys(outFb.testEnv).join(", ")}`)
    assert.equal(outFb.testEnv.ICHOR_TEST, "1")

    // 13b: Mount seam path forwarding
    const homeMt = makeHome("check-mt")
    const dirLog = join(sandbox, "check-mt-dir.log")
    const rMt = runProbeSync(fullProbe, ["check-env"], cleanBaseEnv({
      PATH: `${seamBin}:${process.env.PATH ?? ""}`,
      HOME: homeMt,
      ICHOR_SEAM_DIR_LOG: dirLog,
      PROBE_PLATFORM: "linux",
      TS_KEY: "secret-ts-key",
      SECRET_LEAK: "must-not-leak",
    }))
    assert.equal(rMt.code, 0, `check.ts mount env probe failed (exit ${rMt.code}): ${rMt.stderr}`)
    const outMt = lastJson<CheckEnvOut>(rMt.stdout, "check.ts mount env")
    const backingDir = readFileSync(dirLog, "utf8").trim()
    assert.equal(outMt.selectedState, "1")
    assert.equal(outMt.selectedTmpdir, "/tmp")
    assert(!existsSync(backingDir), "check.ts mount probe backing dir was not cleaned up")
    for (const [label, env] of [["smoke", outMt.smokeEnv], ["push", outMt.pushEnv]] as const) {
      assert(env, `Missing ${label} part in checkParts()`)
      assert.deepEqual(Object.keys(env).sort(), ["HOME", "ICHOR_OWN_TMP", "PATH", "TMPDIR"], `Unexpected env keys for ${label} on mount path`)
      assert.equal(env.HOME, homeMt)
      assert.equal(env.TMPDIR, "/tmp")
      assert.equal(env.ICHOR_OWN_TMP, "1")
    }
  }

  console.log(`own-tmp works: fallback, mount seam, privateWork concurrency/cleanup, signals, check.ts env (${realMountReport}).`)
} finally {
  for (const d of extraCleanups) {
    try { rmSync(d, { recursive: true, force: true }) } catch {}
  }
  try { rmSync(sandbox, { recursive: true, force: true }) } catch {}
}
