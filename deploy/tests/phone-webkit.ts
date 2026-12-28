/**
 * Regression checks for WebKit discovery via the public `findWebKit` export from `deploy/phone.ts`.
 * Proves that `findWebKit` probes the actual `pw_run.sh` wrapper with `--headless` (never the
 * adjacent `minibrowser-wpe/bin/MiniBrowser` or `--help`), reports `libmanette-0.2.so.0` from the
 * wrapper failure before the installation hint without `libWPEWebKit-2.0.so.1`, discovers a
 * working wrapper directly and after a failed candidate, preserves synchronous 0-arg discovery,
 * and stops and reaps all probe descendants within a bounded lifetime (including on SIGTERM).
 */
import { spawn } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { findWebKit } from "../phone.ts"
import { webKitEnv } from "../phone-webkit.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

const shQuote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`

function writeExecutable(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true })
  writeFileSync(filePath, content, "utf8")
  chmodSync(filePath, 0o755)
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException)?.code === "EPERM"
  }
}

function readPid(pidFile: string): number {
  if (!existsSync(pidFile)) return 0
  const n = Number(readFileSync(pidFile, "utf8").trim())
  return Number.isInteger(n) && n > 0 ? n : 0
}

function failureBeforeHint(why: string): string {
  const hintStarts = ["On NixOS,", "Install Playwright WebKit"]
    .map(marker => why.indexOf(marker))
    .filter(i => i >= 0)
  const cut = hintStarts.length ? Math.min(...hintStarts) : why.length
  return why.slice(0, cut).trim()
}

type Fixture = {
  root: string
  wrapper: string
  wrapperLog: string
  miniLog: string
  wrapperPidFile: string
  descendantPidFile: string
}

function createFixture(
  root: string,
  opts: { mode: "broken-libmanette" | "working" | "working-stubborn" | "transient" },
): Fixture {
  const wrapper = join(root, "pw_run.sh")
  const miniBin = join(root, "minibrowser-wpe", "bin", "MiniBrowser")
  const miniFlat = join(root, "minibrowser-wpe", "MiniBrowser")
  const wrapperLog = join(root, "wrapper.log")
  const miniLog = join(root, "minibrowser.log")
  const wrapperPidFile = join(root, "wrapper.pid")
  const descendantPidFile = join(root, "descendant.pid")

  const miniScript = [
    "#!/bin/sh",
    `printf '%s\\n' "$*" >> ${shQuote(miniLog)}`,
    `echo ${shQuote(`${miniBin}: error while loading shared libraries: libWPEWebKit-2.0.so.1: cannot open shared object file: No such file or directory`)} >&2`,
    "exit 127",
    "",
  ].join("\n")
  writeExecutable(miniBin, miniScript)
  writeExecutable(miniFlat, miniScript)

  const commonHead = [
    "#!/bin/sh",
    `printf '%s\\n' "$*" >> ${shQuote(wrapperLog)}`,
    'case " $* " in',
    '  *" --headless "*) ;;',
    '  *) echo "pw_run.sh: missing --headless argument" >&2; exit 2 ;;',
    "esac",
    'case " $* " in',
    '  *" --help "*) echo "pw_run.sh: unexpected --help argument" >&2; exit 3 ;;',
    "esac",
    ...(opts.mode === "transient" ? [`[ -e ${shQuote(wrapperPidFile)} ] || { touch ${shQuote(wrapperPidFile)}; exit 75; }`] : []),
    `printf '%s\\n' "$$" > ${shQuote(wrapperPidFile)}`,
  ]

  let body: string[]
  if (opts.mode === "broken-libmanette") {
    body = [
      "sleep 30 &",
      "CHILD_PID=$!",
      `printf '%s\\n' "$CHILD_PID" > ${shQuote(descendantPidFile)}`,
      'echo "Fontconfig warning: ignoring C.UTF-8: not a valid language tag" >&2',
      'echo "(MiniBrowser:99): GLib-WARNING **: decorative warning before real dependency failure" >&2',
      `echo ${shQuote(`${miniBin}: error while loading shared libraries: libmanette-0.2.so.0: cannot open shared object file: No such file or directory`)} >&2`,
      "exit 127",
    ]
  } else if (opts.mode === "working-stubborn") {
    body = [
      "trap '' TERM",
      "(trap '' TERM; exec sleep 30) &",
      "CHILD_PID=$!",
      `printf '%s\\n' "$CHILD_PID" > ${shQuote(descendantPidFile)}`,
      'echo "MESA-LOADER: warning: software rasterizer fallback" >&2',
      'wait "$CHILD_PID"',
    ]
  } else {
    body = [
      "sleep 30 &",
      "CHILD_PID=$!",
      `printf '%s\\n' "$CHILD_PID" > ${shQuote(descendantPidFile)}`,
      'echo "MESA-LOADER: warning: software rasterizer" >&2',
      'wait "$CHILD_PID"',
    ]
  }

  writeExecutable(wrapper, [...commonHead, ...body, ""].join("\n"))
  return { root, wrapper, wrapperLog, miniLog, wrapperPidFile, descendantPidFile }
}

const tmp = mkdtempSync(join(tmpdir(), "ichor-phone-webkit-test-"))
const savedWebKitEnv = process.env.ICHOR_WEBKIT
const savedBrowsersPath = process.env.PLAYWRIGHT_BROWSERS_PATH
const savedHomeEnv = process.env.HOME
const trackedPidFiles: string[] = []

function registerFixturePids(fx: Fixture): void {
  trackedPidFiles.push(fx.wrapperPidFile, fx.descendantPidFile)
}

function assertHeadlessWrapperInvoked(fx: Fixture, label: string): void {
  need(existsSync(fx.wrapperLog), `${label}: expected pw_run.sh to be invoked (${fx.wrapper})`)
  const args = readFileSync(fx.wrapperLog, "utf8").trim()
  need(args.includes("--headless"), `${label}: expected pw_run.sh to be invoked with --headless, got ${JSON.stringify(args)}`)
  need(!args.includes("--help"), `${label}: pw_run.sh must not be invoked with --help, got ${JSON.stringify(args)}`)
  need(!existsSync(fx.miniLog), `${label}: adjacent MiniBrowser must never be invoked directly`)
}

function assertFixtureTreeDead(fx: Fixture, label: string): { wrapperPid: number; descendantPid: number } {
  const wrapperPid = readPid(fx.wrapperPidFile)
  const descendantPid = readPid(fx.descendantPidFile)
  need(wrapperPid > 0, `${label}: wrapper PID was not recorded`)
  need(descendantPid > 0, `${label}: descendant PID was not recorded`)
  need(!isPidAlive(wrapperPid), `${label}: wrapper PID ${wrapperPid} is still alive after findWebKit returned`)
  need(!isPidAlive(descendantPid), `${label}: descendant PID ${descendantPid} is still alive after findWebKit returned`)
  return { wrapperPid, descendantPid }
}

async function testInterruptCleanup(root: string): Promise<void> {
  const fx = createFixture(join(root, "interrupt-probe"), { mode: "working" })
  registerFixturePids(fx)
  const phonePath = join(import.meta.dir, "..", "phone.ts")
  const runnerPath = join(root, "interrupt-runner.ts")
  writeFileSync(
    runnerPath,
    `import { findWebKit } from ${JSON.stringify(phonePath)}\nfindWebKit([${JSON.stringify(fx.wrapper)}])\n`,
    "utf8",
  )

  const proc = spawn(process.execPath, [runnerPath], {
    detached: true,
    stdio: "ignore",
    env: process.env,
  })
  const exited = new Promise<{ code: number | null; signal: string | null }>(resolve => {
    proc.once("exit", (code, signal) => resolve({ code, signal }))
  })

  try {
    const readyDeadline = Date.now() + 5_000
    while ((readPid(fx.wrapperPidFile) === 0 || readPid(fx.descendantPidFile) === 0) && Date.now() < readyDeadline) {
      await Bun.sleep(15)
    }
    const wrapperPid = readPid(fx.wrapperPidFile)
    const descendantPid = readPid(fx.descendantPidFile)
    need(
      wrapperPid > 0 && descendantPid > 0,
      `interrupt-cleanup: fixture did not start and record descendant PID before timeout (wrapper=${wrapperPid} descendant=${descendantPid})`,
    )

    need(proc.pid, "interrupt-cleanup: missing runner PID")
    process.kill(-proc.pid, "SIGTERM")
    const status = await exited
    const reapDeadline = Date.now() + 2_000
    while ((isPidAlive(wrapperPid) || isPidAlive(descendantPid)) && Date.now() < reapDeadline) {
      await Bun.sleep(20)
    }
    need(!isPidAlive(wrapperPid), `interrupt-cleanup: wrapper PID ${wrapperPid} survived SIGTERM`)
    need(!isPidAlive(descendantPid), `interrupt-cleanup: descendant PID ${descendantPid} survived SIGTERM`)
    console.log("[interrupt-cleanup]", JSON.stringify({
      fixture: fx.wrapper,
      wrapperPid,
      descendantPid,
      runnerExit: status,
    }))
  } finally {
    if (proc.pid) {
      try { process.kill(-proc.pid, "SIGKILL") } catch {}
    }
  }
}

try {
  const lib = join(tmp, "run/current-system/sw/share/nix-ld/lib")
  const manette = join(tmp, "nix/store/hash-libmanette-0.2.9/lib")
  const unrelated = join(tmp, "nix/store/hash-unrelated-1/lib")
  for (const dir of [lib, manette, unrelated]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(lib, "ld.so"), "")
  const paths = webKitEnv(join(tmp, "cache/pw_run.sh"), tmp).NIX_LD_LIBRARY_PATH!.split(":")
  need(paths.includes(lib) && paths.includes(manette) && !paths.includes(unrelated), "isolated WebKit loader paths")
  need(paths.indexOf(lib) < paths.indexOf(manette), "system libraries must take precedence")
  need(webKitEnv(join(tmp, "nix/store/patched/pw_run.sh"), tmp).NIX_LD_LIBRARY_PATH === process.env.NIX_LD_LIBRARY_PATH,
    "do not change the loader for patched browsers")

  // 1. Failing wrapper: set ICHOR_WEBKIT for old-code comparison and pass explicit candidates to exclude host fallbacks.
  const broken = createFixture(join(tmp, "broken-libmanette"), { mode: "broken-libmanette" })
  registerFixturePids(broken)
  process.env.ICHOR_WEBKIT = broken.wrapper
  const brokenRes = findWebKit([broken.wrapper])
  const brokenDetail = failureBeforeHint(brokenRes.why)
  console.log("[broken-libmanette]", JSON.stringify({
    fixture: broken.wrapper,
    bin: brokenRes.bin ?? null,
    detailBeforeHint: brokenDetail,
    why: brokenRes.why,
  }))
  need(
    brokenRes.bin === undefined,
    `broken-libmanette: expected no runnable binary, got ${brokenRes.bin} (${brokenRes.why})`,
  )
  assertHeadlessWrapperInvoked(broken, "broken-libmanette")
  need(
    brokenDetail.includes("libmanette-0.2.so.0"),
    `broken-libmanette: expected libmanette-0.2.so.0 before installation hint, got: ${brokenDetail}`,
  )
  need(
    !brokenRes.why.includes("libWPEWebKit-2.0.so.1"),
    `broken-libmanette: must not report adjacent MiniBrowser's libWPEWebKit-2.0.so.1, got: ${brokenRes.why}`,
  )
  const brokenPids = assertFixtureTreeDead(broken, "broken-libmanette")
  console.log("[broken-libmanette-reaped]", JSON.stringify(brokenPids))

  // 2. Working long-lived wrapper directly: bounded observation + cleanup of wrapper and descendant.
  const working = createFixture(join(tmp, "working-direct"), { mode: "working" })
  registerFixturePids(working)
  process.env.ICHOR_WEBKIT = working.wrapper
  const t0 = Date.now()
  const workingRes = findWebKit([working.wrapper])
  const workingElapsedMs = Date.now() - t0
  console.log("[working-direct]", JSON.stringify({
    fixture: working.wrapper,
    selected: workingRes.bin ?? null,
    elapsedMs: workingElapsedMs,
    why: workingRes.why,
  }))
  need(workingRes.bin === working.wrapper, `working-direct: expected ${working.wrapper}, got ${workingRes.bin} (${workingRes.why})`)
  need(workingElapsedMs < 5_000, `working-direct: probe took ${workingElapsedMs}ms (expected bounded < 5000ms)`)
  assertHeadlessWrapperInvoked(working, "working-direct")
  const workingPids = assertFixtureTreeDead(working, "working-direct")
  console.log("[working-direct-reaped]", JSON.stringify(workingPids))

  // 3. Fallback after a failed candidate, with a stubborn SIGTERM-ignoring working wrapper + descendant.
  const failedFirst = createFixture(join(tmp, "fallback-first-broken"), { mode: "broken-libmanette" })
  const stubbornSecond = createFixture(join(tmp, "fallback-second-working"), { mode: "working-stubborn" })
  registerFixturePids(failedFirst)
  registerFixturePids(stubbornSecond)
  const t1 = Date.now()
  const fallbackRes = findWebKit([failedFirst.wrapper, stubbornSecond.wrapper])
  const fallbackElapsedMs = Date.now() - t1
  console.log("[fallback]", JSON.stringify({
    candidates: [failedFirst.wrapper, stubbornSecond.wrapper],
    selected: fallbackRes.bin ?? null,
    elapsedMs: fallbackElapsedMs,
    why: fallbackRes.why,
  }))
  need(
    fallbackRes.bin === stubbornSecond.wrapper,
    `fallback: expected ${stubbornSecond.wrapper}, got ${fallbackRes.bin} (${fallbackRes.why})`,
  )
  need(fallbackElapsedMs < 5_000, `fallback: probe took ${fallbackElapsedMs}ms (expected bounded < 5000ms)`)
  assertHeadlessWrapperInvoked(failedFirst, "fallback-first")
  assertHeadlessWrapperInvoked(stubbornSecond, "fallback-second")
  assertFixtureTreeDead(failedFirst, "fallback-first")
  const stubbornPids = assertFixtureTreeDead(stubbornSecond, "fallback-second")
  console.log("[fallback-reaped]", JSON.stringify(stubbornPids))

  // 4. Explicit wrapper, configured Playwright cache, then HOME cache.
  const browsers = join(tmp, "shared-browsers")
  const shared = createFixture(join(browsers, "webkit-1234"), { mode: "working" })
  registerFixturePids(shared)
  process.env.PLAYWRIGHT_BROWSERS_PATH = browsers
  const envWorking = createFixture(join(tmp, "env-working"), { mode: "transient" })
  registerFixturePids(envWorking)
  process.env.ICHOR_WEBKIT = envWorking.wrapper
  const envRes = findWebKit()
  console.log("[env-discovery]", JSON.stringify({
    fixture: envWorking.wrapper,
    selected: envRes.bin ?? null,
    why: envRes.why,
  }))
  need(envRes.bin === envWorking.wrapper, `env-discovery: expected ${envWorking.wrapper}, got ${envRes.bin} (${envRes.why})`)
  assertHeadlessWrapperInvoked(envWorking, "env-discovery")
  need(readFileSync(envWorking.wrapperLog, "utf8").trim().split("\n").length === 2, "expected one retry after transient failure")
  assertFixtureTreeDead(envWorking, "env-discovery")

  const fakeHome = join(tmp, "fake-home")
  const cacheWorking = createFixture(join(fakeHome, ".cache", "ms-playwright", "webkit-9999"), { mode: "working" })
  registerFixturePids(cacheWorking)
  delete process.env.ICHOR_WEBKIT
  process.env.HOME = fakeHome
  const sharedRes = findWebKit()
  need(sharedRes.bin === shared.wrapper, `configured cache: expected ${shared.wrapper}, got ${sharedRes.bin} (${sharedRes.why})`)
  assertHeadlessWrapperInvoked(shared, "configured-cache")
  assertFixtureTreeDead(shared, "configured-cache")

  delete process.env.PLAYWRIGHT_BROWSERS_PATH
  const homeRes = findWebKit()
  console.log("[home-cache-discovery]", JSON.stringify({
    fixture: cacheWorking.wrapper,
    selected: homeRes.bin ?? null,
    why: homeRes.why,
  }))
  need(
    homeRes.bin === cacheWorking.wrapper,
    `home-cache-discovery: expected ${cacheWorking.wrapper}, got ${homeRes.bin} (${homeRes.why})`,
  )
  assertHeadlessWrapperInvoked(cacheWorking, "home-cache-discovery")
  assertFixtureTreeDead(cacheWorking, "home-cache-discovery")

  // 5. Empty explicit candidate list excludes host fallbacks.
  const emptyRes = findWebKit([])
  console.log("[empty-candidates]", JSON.stringify({ bin: emptyRes.bin ?? null, why: emptyRes.why }))
  need(emptyRes.bin === undefined, `empty-candidates: expected undefined bin, got ${emptyRes.bin}`)
  need(
    emptyRes.why.includes("WebKit is not installed here."),
    `empty-candidates: expected not-installed diagnostic, got ${emptyRes.why}`,
  )

  // 6. Interruption cleanup: SIGTERM during active probe leaves no live wrapper or descendant.
  await testInterruptCleanup(tmp)

  console.log("phone-webkit: all WebKit wrapper probe and cleanup checks passed.")
} finally {
  if (savedWebKitEnv === undefined) delete process.env.ICHOR_WEBKIT
  else process.env.ICHOR_WEBKIT = savedWebKitEnv
  if (savedBrowsersPath === undefined) delete process.env.PLAYWRIGHT_BROWSERS_PATH
  else process.env.PLAYWRIGHT_BROWSERS_PATH = savedBrowsersPath
  if (savedHomeEnv === undefined) delete process.env.HOME
  else process.env.HOME = savedHomeEnv

  for (const pidFile of trackedPidFiles) {
    const pid = readPid(pidFile)
    if (pid > 0 && isPidAlive(pid)) {
      try { process.kill(pid, "SIGKILL") } catch {}
    }
  }
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
}
