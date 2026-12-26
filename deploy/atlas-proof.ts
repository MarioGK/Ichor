/**
 * Dedicated mandatory proof entry point for the Blood Atlas world map.
 * Resolves one verified headless Chromium executable via shared discovery in deploy/logo-shots.ts,
 * prints the chosen path and its successful --version output, runs deploy/tests/atlas-perf.ts with
 * ICHOR_CHROME pinned to that executable while preserving all other environment settings, forwards
 * actual output, and rejects nonzero exits, skipped runs (even with exit 0), or incomplete results.
 */
import { join, resolve } from "node:path"
import { findChromium } from "./logo-shots.ts"

const REPO = resolve(import.meta.dir, "..")
const ATLAS_PERF_PATH = join(REPO, "deploy", "tests", "atlas-perf.ts")
const SKIP_PATTERN = /(?:atlas-perf:\s*skipped\b|no headless chromium found)/i

export type AtlasProofRunResult = {
  exitCode: number
  stdout: string
  stderr?: string
}

export type AtlasProofValidation =
  | { ok: true; summaryLine: string }
  | { ok: false; reason: string }

export type AtlasProofOutcome = AtlasProofValidation & {
  chromiumPath: string
  chromiumVersion: string
}

export type VerifiedChromium = {
  path: string
  version: string
}

function parsePositive(match: RegExpExecArray | null): number | undefined {
  const raw = match?.[1]
  if (raw === undefined) return undefined
  const value = Number(raw)
  return Number.isFinite(value) && value > 0 ? value : undefined
}

function parseNonNegative(match: RegExpExecArray | null): number | undefined {
  const raw = match?.[1]
  if (raw === undefined) return undefined
  const value = Number(raw)
  return Number.isFinite(value) && value >= 0 ? value : undefined
}

/** Validates the exit code and output of deploy/tests/atlas-perf.ts for the mandatory proof. */
export function validateAtlasProofResult(res: AtlasProofRunResult): AtlasProofValidation {
  if (res.exitCode !== 0) {
    return { ok: false, reason: `atlas-perf exited with code ${res.exitCode}.` }
  }

  const combined = [res.stdout, res.stderr ?? ""].filter(Boolean).join("\n")
  if (SKIP_PATTERN.test(combined)) {
    return {
      ok: false,
      reason: "atlas-perf reported a no-browser skip; a zero-exit skipped run does not count as proof.",
    }
  }

  const summaryLine = res.stdout
    .split(/\r?\n/)
    .map(line => line.trim())
    .find(line => line.startsWith("All atlas-perf checks passed"))

  if (!summaryLine) {
    return {
      ok: false,
      reason: "atlas-perf output is missing the completed 'All atlas-perf checks passed' summary line.",
    }
  }

  const missing: string[] = []
  if (parsePositive(/\blayouts=(\d+)\b/.exec(summaryLine)) === undefined) missing.push("layout count")

  const citadelMatch = /\bcitadel spill counter-test=PASS\b(?:\s*\((\d+)\))?/.exec(summaryLine)
  if (!citadelMatch || (citadelMatch[1] !== undefined && parsePositive(citadelMatch) === undefined)) {
    missing.push("citadel spill check")
  }

  if (!/\btouch=ok\b/.test(summaryLine)) missing.push("touch interaction")
  if (!/\bmouse=ok\b/.test(summaryLine)) missing.push("mouse interaction")
  if (!/\bwheel=ok\b/.test(summaryLine)) missing.push("wheel interaction")
  if (!/\bbuttons?=ok\b/.test(summaryLine)) missing.push("button interaction")
  if (!/\bkeyboard=ok\b/.test(summaryLine)) missing.push("keyboard interaction")

  if (parsePositive(/\b20c\/150q@4xCPU=(\d+(?:\.\d+)?)fps\b/.exec(summaryLine)) === undefined) missing.push("measured FPS")
  if (parsePositive(/\bavg=(\d+(?:\.\d+)?)ms\b/.exec(summaryLine)) === undefined) missing.push("average frame timing")
  if (parsePositive(/\bmax=(\d+(?:\.\d+)?)ms\b/.exec(summaryLine)) === undefined) missing.push("max frame timing")
  if (!/\breduced-motion=ok\b/.test(summaryLine)) missing.push("reduced-motion check")
  if (parseNonNegative(/\bmaxCityDrift=(\d+(?:\.\d+)?)px\b/.exec(summaryLine)) === undefined) missing.push("city drift measurement")

  if (missing.length) {
    return {
      ok: false,
      reason: `atlas-perf summary line is incomplete (missing ${missing.join(", ")}): ${summaryLine}`,
    }
  }

  return { ok: true, summaryLine }
}

/** Verifies that a discovered Chromium executable path exists and answers --version cleanly. */
export function verifyChromiumExecutable(chromeBin: string | undefined): VerifiedChromium {
  const bin = chromeBin?.trim()
  if (!bin) {
    throw new Error("no verified Chromium executable found (checked ICHOR_CHROME and installed browser locations).")
  }

  const probe = (() => {
    try {
      return Bun.spawnSync([bin, "--version"], { stdout: "pipe", stderr: "pipe" })
    } catch (err) {
      throw new Error(`failed to run ${bin} --version: ${err instanceof Error ? err.message : String(err)}`)
    }
  })()

  const dec = new TextDecoder()
  const stdout = probe.stdout ? dec.decode(probe.stdout).trim() : ""
  const stderr = probe.stderr ? dec.decode(probe.stderr).trim() : ""
  const version = stdout || stderr
  if (probe.exitCode !== 0 || !version) {
    const detail = [stdout, stderr].filter(Boolean).join(" | ") || "no output"
    throw new Error(`Chromium executable failed --version (${bin}, exit ${probe.exitCode}): ${detail}`)
  }

  return { path: bin, version }
}

async function forwardStream(
  stream: ReadableStream<Uint8Array> | number | null | undefined,
  sink: { write(chunk: Uint8Array): unknown },
): Promise<string> {
  if (!stream || typeof stream === "number") return ""
  const dec = new TextDecoder()
  let out = ""
  const reader = stream.getReader()
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      if (value) {
        sink.write(value)
        out += dec.decode(value, { stream: true })
      }
    }
    out += dec.decode()
  } finally {
    reader.releaseLock()
  }
  return out
}

/** Runs deploy/tests/atlas-perf.ts against one verified Chromium executable and validates real results. */
export async function runAtlasProof(): Promise<AtlasProofOutcome> {
  const chrome = verifyChromiumExecutable(findChromium())
  console.log(`atlas-proof: chromium=${chrome.path}`)
  console.log(`atlas-proof: version=${chrome.version}`)

  const proc = Bun.spawn([process.execPath, ATLAS_PERF_PATH], {
    cwd: REPO,
    env: { ...process.env, ICHOR_CHROME: chrome.path },
    stdout: "pipe",
    stderr: "pipe",
  })

  const onSigint = () => { try { proc.kill("SIGINT") } catch {} }
  const onSigterm = () => { try { proc.kill("SIGTERM") } catch {} }
  process.on("SIGINT", onSigint)
  process.on("SIGTERM", onSigterm)

  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      forwardStream(proc.stdout, process.stdout),
      forwardStream(proc.stderr, process.stderr),
      proc.exited,
    ])
    const validation = validateAtlasProofResult({ exitCode, stdout, stderr })
    return validation.ok
      ? { ok: true, summaryLine: validation.summaryLine, chromiumPath: chrome.path, chromiumVersion: chrome.version }
      : { ok: false, reason: validation.reason, chromiumPath: chrome.path, chromiumVersion: chrome.version }
  } finally {
    process.off("SIGINT", onSigint)
    process.off("SIGTERM", onSigterm)
  }
}

if (import.meta.main) {
  try {
    const result = await runAtlasProof()
    if (!result.ok) {
      console.error(`atlas-proof failed: ${result.reason}`)
      process.exit(1)
    }
  } catch (err) {
    console.error(`atlas-proof failed: ${err instanceof Error ? err.message : String(err)}`)
    process.exit(1)
  }
}
