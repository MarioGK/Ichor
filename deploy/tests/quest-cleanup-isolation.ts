/**
 * Self-contained verification for deploy/tests/quest-cleanup-sample.ts.
 *
 * Uses its own --sample=<scenario> --rep=<rep> child mode to prove:
 * - fresh process PIDs and distinct temporary ICHOR_HOME / T3CODE_HOME directories per repetition
 * - preserved parent HOME, ICHOR_TEST=1, and disabled external database credentials
 * - no inherited filesystem or in-memory state across repetitions (including residual timers)
 * - preserved nonzero exit codes, diagnostics, and concurrent stdout/stderr draining
 * - bounded timeout enforcement with SIGKILL escalation, child reaping (ESRCH), and temp cleanup
 */
import assert from "node:assert/strict"
import { existsSync, writeFileSync, writeSync } from "node:fs"
import { dirname, join } from "node:path"
import { runIsolatedSample } from "./quest-cleanup-sample.ts"

type ChildArgs = { scenario: string; rep: number }

type IdentityPayload = {
  scenario: string
  rep: number
  pid: number
  home: string | null
  ichorHome: string
  t3CodeHome: string
  ichorTest: string | null
  tsKey: string | null
  tsKeyFile: string | null
  tsUrl: string | null
  tsDatabase: string | null
  hadPriorIchorState: boolean
  hadPriorT3State: boolean
  globalSeq: number
}

type ResidualPayload = {
  pid: number
  rep: number
  ichorHome: string
  t3CodeHome: string
  hadPriorState: boolean
  globalSeq: number
}

type TimeoutPayload = {
  pid: number
  ichorHome: string
  t3CodeHome: string
}

function parseChildArgs(argv: string[]): ChildArgs | null {
  let scenario: string | undefined
  let repRaw: string | undefined
  for (const arg of argv) {
    if (arg.startsWith("--sample=")) scenario = arg.slice("--sample=".length)
    else if (arg.startsWith("--rep=")) repRaw = arg.slice("--rep=".length)
  }
  if (scenario === undefined) return null
  const rep = Number(repRaw)
  if (!Number.isInteger(rep) || rep < 0) {
    throw new Error(`Invalid --rep value in child mode: ${repRaw ?? "(missing)"}`)
  }
  return { scenario, rep }
}

function runChild(args: ChildArgs): void {
  const ichorHome = process.env.ICHOR_HOME ?? ""
  const t3CodeHome = process.env.T3CODE_HOME ?? ""
  const globalState = globalThis as { __ichorIsolationSeq?: number }
  globalState.__ichorIsolationSeq = (globalState.__ichorIsolationSeq ?? 0) + 1

  if (args.scenario === "identity") {
    const ichorMarker = join(ichorHome, "sample-state.txt")
    const t3Marker = join(t3CodeHome, "t3-state.txt")
    const hadPriorIchorState = existsSync(ichorMarker)
    const hadPriorT3State = existsSync(t3Marker)
    writeFileSync(ichorMarker, `rep=${args.rep}\n`)
    writeFileSync(t3Marker, `rep=${args.rep}\n`)

    const payload: IdentityPayload = {
      scenario: args.scenario,
      rep: args.rep,
      pid: process.pid,
      home: process.env.HOME ?? null,
      ichorHome,
      t3CodeHome,
      ichorTest: process.env.ICHOR_TEST ?? null,
      tsKey: process.env.TS_KEY ?? null,
      tsKeyFile: process.env.TS_KEY_FILE ?? null,
      tsUrl: process.env.TS_URL ?? null,
      tsDatabase: process.env.TS_DATABASE ?? null,
      hadPriorIchorState,
      hadPriorT3State,
      globalSeq: globalState.__ichorIsolationSeq,
    }
    process.stdout.write(`${JSON.stringify(payload)}\n`)
    return
  }

  if (args.scenario === "residual-timer") {
    const marker = join(ichorHome, "residual-timer.txt")
    const hadPriorState = existsSync(marker)
    writeFileSync(marker, `rep=${args.rep}\n`)

    // Leave active timers running when the sample finishes and exits.
    setInterval(() => {
      globalState.__ichorIsolationSeq = (globalState.__ichorIsolationSeq ?? 0) + 1
    }, 20)
    setTimeout(() => {}, 30_000)

    const payload: ResidualPayload = {
      pid: process.pid,
      rep: args.rep,
      ichorHome,
      t3CodeHome,
      hadPriorState,
      globalSeq: globalState.__ichorIsolationSeq,
    }
    writeSync(1, `${JSON.stringify(payload)}\n`)
    process.exit(0)
  }

  if (args.scenario === "fail-diagnostics") {
    // Write > 64 KiB to both stdout and stderr to verify concurrent stream draining without deadlock.
    const bulk = "d".repeat(140_000)
    process.stdout.write(`FAIL_STDOUT_BEGIN:${ichorHome}\n${bulk}\nFAIL_STDOUT_END\n`)
    process.stderr.write(`FAIL_STDERR_BEGIN:rep=${args.rep}\n${bulk}\nFAIL_STDERR_END\n`)
    process.exitCode = 7
    return
  }

  if (args.scenario === "timeout-cleanup") {
    writeFileSync(join(ichorHome, "hung.txt"), "hung\n")
    writeFileSync(join(t3CodeHome, "hung.txt"), "hung\n")
    // Ignore SIGTERM so the runner must escalate to SIGKILL and reap the child.
    process.on("SIGTERM", () => {})

    const payload: TimeoutPayload = { pid: process.pid, ichorHome, t3CodeHome }
    writeSync(1, `${JSON.stringify(payload)}\n`)
    writeSync(2, "TIMEOUT_CHILD_STARTED\n")
    setInterval(() => {}, 1_000)
    return
  }

  process.stderr.write(`Unknown child scenario: ${args.scenario}\n`)
  process.exitCode = 2
}

async function runParent(): Promise<void> {
  const selfScript = import.meta.path
  const parentHome = process.env.HOME ?? null
  const savedEnv = {
    TS_KEY: process.env.TS_KEY,
    TS_KEY_FILE: process.env.TS_KEY_FILE,
    TS_URL: process.env.TS_URL,
    TS_DATABASE: process.env.TS_DATABASE,
  }

  // Inject dummy external database credentials to prove children strip them.
  process.env.TS_KEY = "dummy-terrascale-key"
  process.env.TS_KEY_FILE = "/nonexistent/ts-key-file"
  process.env.TS_URL = "https://dummy.terrascale.invalid"
  process.env.TS_DATABASE = "dummy-db"

  try {
    // 1. Fresh processes, distinct homes, unchanged HOME, stripped DB credentials, cleaned temp dirs.
    const id1 = await runIsolatedSample(selfScript, "identity", 1, 10_000)
    const id2 = await runIsolatedSample(selfScript, "identity", 2, 10_000)
    assert.equal(id1.timedOut, false)
    assert.equal(id2.timedOut, false)
    assert.equal(id1.exit, 0, `identity rep 1 failed: ${id1.stderr}`)
    assert.equal(id2.exit, 0, `identity rep 2 failed: ${id2.stderr}`)
    assert.equal(id1.stderr, "")
    assert.equal(id2.stderr, "")

    const r1 = JSON.parse(id1.stdout.trim()) as IdentityPayload
    const r2 = JSON.parse(id2.stdout.trim()) as IdentityPayload
    assert.equal(r1.scenario, "identity")
    assert.equal(r2.scenario, "identity")
    assert.equal(r1.rep, 1)
    assert.equal(r2.rep, 2)
    assert.notEqual(r1.pid, process.pid)
    assert.notEqual(r2.pid, process.pid)
    assert.notEqual(r1.pid, r2.pid)
    assert.equal(r1.home, parentHome)
    assert.equal(r2.home, parentHome)
    assert.ok(r1.ichorHome.length > 0 && r2.ichorHome.length > 0)
    assert.ok(r1.t3CodeHome.length > 0 && r2.t3CodeHome.length > 0)
    assert.notEqual(r1.ichorHome, r2.ichorHome)
    assert.notEqual(r1.t3CodeHome, r2.t3CodeHome)
    assert.notEqual(r1.ichorHome, r1.t3CodeHome)
    assert.notEqual(r1.ichorHome, parentHome)
    assert.notEqual(r1.t3CodeHome, parentHome)
    assert.equal(r1.ichorTest, "1")
    assert.equal(r2.ichorTest, "1")
    assert.equal(r1.tsKey, null)
    assert.equal(r1.tsKeyFile, null)
    assert.equal(r1.tsUrl, null)
    assert.equal(r1.tsDatabase, null)
    assert.equal(r2.tsKey, null)
    assert.equal(r2.tsKeyFile, null)
    assert.equal(r2.tsUrl, null)
    assert.equal(r2.tsDatabase, null)
    assert.equal(r1.hadPriorIchorState, false)
    assert.equal(r1.hadPriorT3State, false)
    assert.equal(r2.hadPriorIchorState, false)
    assert.equal(r2.hadPriorT3State, false)
    assert.equal(r1.globalSeq, 1)
    assert.equal(r2.globalSeq, 1)
    assert.equal(existsSync(dirname(r1.ichorHome)), false, "rep 1 temp dir was not removed")
    assert.equal(existsSync(dirname(r2.ichorHome)), false, "rep 2 temp dir was not removed")

    // 2. Residual timers in one repetition do not leak into the next repetition.
    const t1 = await runIsolatedSample(selfScript, "residual-timer", 1, 10_000)
    const t2 = await runIsolatedSample(selfScript, "residual-timer", 2, 10_000)
    assert.equal(t1.timedOut, false)
    assert.equal(t2.timedOut, false)
    assert.equal(t1.exit, 0, `residual-timer rep 1 failed: ${t1.stderr}`)
    assert.equal(t2.exit, 0, `residual-timer rep 2 failed: ${t2.stderr}`)

    const rt1 = JSON.parse(t1.stdout.trim()) as ResidualPayload
    const rt2 = JSON.parse(t2.stdout.trim()) as ResidualPayload
    assert.notEqual(rt1.pid, rt2.pid)
    assert.notEqual(rt1.ichorHome, rt2.ichorHome)
    assert.equal(rt1.hadPriorState, false)
    assert.equal(rt2.hadPriorState, false)
    assert.equal(rt1.globalSeq, 1)
    assert.equal(rt2.globalSeq, 1)
    assert.equal(existsSync(dirname(rt1.ichorHome)), false, "residual-timer rep 1 temp dir was not removed")
    assert.equal(existsSync(dirname(rt2.ichorHome)), false, "residual-timer rep 2 temp dir was not removed")

    // 3. Preserved nonzero exit code, stdout/stderr diagnostics, concurrent draining, and temp cleanup.
    const fail = await runIsolatedSample(selfScript, "fail-diagnostics", 3, 10_000)
    assert.equal(fail.timedOut, false)
    assert.equal(fail.exit, 7)
    assert.ok(fail.stdout.includes("FAIL_STDOUT_BEGIN:"), "missing stdout diagnostic header")
    assert.ok(fail.stdout.includes("FAIL_STDOUT_END"), "missing stdout diagnostic footer")
    assert.ok(fail.stdout.length > 140_000, "stdout payload was truncated")
    assert.ok(fail.stderr.includes("FAIL_STDERR_BEGIN:rep=3"), "missing stderr diagnostic header")
    assert.ok(fail.stderr.includes("FAIL_STDERR_END"), "missing stderr diagnostic footer")
    assert.ok(fail.stderr.length > 140_000, "stderr payload was truncated")
    const failLine = fail.stdout.split("\n", 1)[0] ?? ""
    const failIchorHome = failLine.slice("FAIL_STDOUT_BEGIN:".length)
    assert.ok(failIchorHome.length > 0)
    assert.equal(existsSync(dirname(failIchorHome)), false, "failed child temp dir was not removed")

    // 4. Bounded deadline timeout kills and reaps hung child (even when ignoring SIGTERM) and removes temp dir.
    const started = performance.now()
    const timed = await runIsolatedSample(selfScript, "timeout-cleanup", 1, 1_500)
    const elapsedMs = performance.now() - started
    assert.equal(timed.timedOut, true)
    assert.notEqual(timed.exit, 0)
    assert.ok(elapsedMs < 10_000, `timeout enforcement took too long: ${elapsedMs.toFixed(1)}ms`)
    assert.ok(timed.stderr.includes("TIMEOUT_CHILD_STARTED"), "missing pre-timeout stderr diagnostic")

    const tp = JSON.parse(timed.stdout.trim()) as TimeoutPayload
    assert.ok(Number.isInteger(tp.pid) && tp.pid > 0)
    let stillPresent = true
    try {
      process.kill(tp.pid, 0)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      assert.equal(code, "ESRCH", `expected timed-out child pid ${tp.pid} to be reaped (ESRCH), got ${String(code)}`)
      stillPresent = false
    }
    assert.equal(stillPresent, false, `timed-out child pid ${tp.pid} is still alive or unreaped`)
    assert.equal(existsSync(tp.ichorHome), false, "timed-out child ICHOR_HOME was not removed")
    assert.equal(existsSync(tp.t3CodeHome), false, "timed-out child T3CODE_HOME was not removed")
    assert.equal(existsSync(dirname(tp.ichorHome)), false, "timed-out child temp dir was not removed")

    console.log("PASS quest-cleanup-isolation (identity, env, residual timers, failure diagnostics, timeout reap & cleanup)")
  } finally {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

const childArgs = parseChildArgs(process.argv.slice(2))
if (childArgs !== null) {
  runChild(childArgs)
} else {
  await runParent()
}
