/**
 * Regression check for the module load-order cycle (`servers.ts -> agents.ts -> t3.ts -> hear.ts -> servers.ts`):
 * - Importing `src/servers.ts` first must not crash with a TDZ error on `byItself`, and `byItself.hears` must work.
 * - Importing `src/hear.ts` first must also succeed with `byItself.hears` wired.
 * - Starting `src/main.ts` with an empty ICHOR_HOME must boot cleanly and answer `/health`.
 */
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { started } from "../pace.ts"
import { freePort } from "../side.ts"

const REPO = resolve(import.meta.dir, "../..")

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

const tmp = mkdtempSync(join(tmpdir(), "ichor-load-order-"))

function runEval(label: string, code: string) {
  const dir = mkdtempSync(join(tmp, `${label}-`))
  const r = Bun.spawnSync([process.execPath, "-e", code], {
    cwd: REPO,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      PATH: process.env.PATH!,
      HOME: dir,
      ICHOR_HOME: dir,
      ICHOR_TEST: "1",
    },
  })
  const out = new TextDecoder().decode(r.stdout).trim()
  const err = new TextDecoder().decode(r.stderr).trim()
  need(r.exitCode === 0, `${label} failed (exit ${r.exitCode}): ${err || out}`)
  return out
}

try {
  // 1. Exact startup cycle: servers.ts imported BEFORE hear.ts (the order src/main.ts hits via allow.ts -> member.ts -> servers.ts).
  const outServersFirst = runEval(
    "servers-first",
    `const s = await import("./src/servers.ts")
if (typeof s.byItself.hears !== "function") throw new Error("byItself.hears missing")
if (s.byItself.hears("none") !== false) throw new Error("byItself.hears should be false for unknown server")
s.setHears(id => id === "probe")
if (s.byItself.hears("probe") !== true || s.byItself.hears("other") !== false) throw new Error("setHears did not wire into byItself.hears")
console.log("ok-servers-first")
process.exit(0)`,
  )
  need(outServersFirst.includes("ok-servers-first"), `Unexpected servers-first output: ${outServersFirst}`)

  // 2. Reverse order: hear.ts imported BEFORE servers.ts.
  const outHearFirst = runEval(
    "hear-first",
    `await import("./src/hear.ts")
const s = await import("./src/servers.ts")
if (typeof s.byItself.hears !== "function") throw new Error("byItself.hears missing")
if (s.byItself.hears("none") !== false) throw new Error("byItself.hears should be false for unknown server")
console.log("ok-hear-first")
process.exit(0)`,
  )
  need(outHearFirst.includes("ok-hear-first"), `Unexpected hear-first output: ${outHearFirst}`)

  // 3. Real src/main.ts boot check: must not crash at start and must answer /health.
  const mainHome = mkdtempSync(join(tmp, "main-"))
  const port = freePort()
  const baseUrl = `http://127.0.0.1:${port}`
  const app = Bun.spawn([process.execPath, "src/main.ts"], {
    cwd: REPO,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      PATH: process.env.PATH!,
      HOME: mainHome,
      ICHOR_HOME: mainHome,
      ICHOR_HOST: "127.0.0.1",
      ICHOR_PORT: String(port),
      ICHOR_ORIGIN: baseUrl,
      ICHOR_OWNER: "owner@example.invalid",
      ICHOR_EMPTY: "1",
      ICHOR_DEV: "1",
      TS_URL: "http://127.0.0.1:9",
    },
  })
  try {
    await started(`${baseUrl}/health`, app.exited)
    const health = await fetch(`${baseUrl}/health`)
    need(health.ok, `/health returned ${health.status}`)
  } finally {
    try { app.kill("SIGTERM") } catch {}
    await Promise.race([app.exited, Bun.sleep(2_000)])
    if (app.exitCode === null) {
      try { app.kill("SIGKILL") } catch {}
      await app.exited
    }
  }

  console.log("Load-order checks passed (servers-first, hear-first, and src/main.ts boot).")
} finally {
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
}
