/**
 * Checks deploy/god-cut.ts CLI behavior:
 * - A missing --wishes file must fail non-zero and report it could not run, even when ICHOR_PROOF is set.
 * - Explicit --self-test --check-docs runs offline checks cleanly inside an isolated HOME.
 */
import { mkdtempSync, rmSync } from "node:fs"
import { join, resolve } from "node:path"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

const root = resolve(import.meta.dir, "../..")
const script = join(root, "deploy", "god-cut.ts")
const tmp = mkdtempSync("/tmp/ichor-god-cut-test-")

function run(args: string[], extraEnv: Record<string, string> = {}) {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    HOME: tmp,
    ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}),
    ...extraEnv,
  }
  const r = Bun.spawnSync([process.execPath, script, ...args], {
    cwd: root,
    env,
    stdout: "pipe",
    stderr: "pipe",
  })
  return {
    exitCode: r.exitCode,
    stdout: new TextDecoder().decode(r.stdout),
    stderr: new TextDecoder().decode(r.stderr),
  }
}

try {
  const missing = join(tmp, "nonexistent-wishes-999.json")

  // 1. Missing --wishes with ICHOR_PROOF set must fail (never fall back to exit 0).
  {
    const r = run(["--wishes", missing, "--only", "999"], { ICHOR_PROOF: "test-missing" })
    need(
      r.exitCode !== 0,
      `Missing --wishes with ICHOR_PROOF must fail non-zero, got exit ${r.exitCode}.\nstdout:\n${r.stdout}\nstderr:\n${r.stderr}`,
    )
    need(
      /not found|ENOENT/i.test(r.stderr),
      `Missing --wishes with ICHOR_PROOF must report missing input on stderr, got:\n${r.stderr}`,
    )
  }

  // 2. Missing --wishes without ICHOR_PROOF must also fail non-zero.
  {
    const r = run(["--wishes", missing, "--only", "999"])
    need(
      r.exitCode !== 0,
      `Missing --wishes without ICHOR_PROOF must fail non-zero, got exit ${r.exitCode}.\nstdout:\n${r.stdout}\nstderr:\n${r.stderr}`,
    )
    need(
      /not found|ENOENT/i.test(r.stderr),
      `Missing --wishes without ICHOR_PROOF must report missing input on stderr, got:\n${r.stderr}`,
    )
  }

  // 3. Explicit --self-test --check-docs passes offline inside an isolated HOME.
  {
    const r = run(["--self-test", "--check-docs"], { ICHOR_PROOF: "test-offline" })
    need(
      r.exitCode === 0,
      `Explicit --self-test --check-docs must exit 0, got exit ${r.exitCode}.\nstdout:\n${r.stdout}\nstderr:\n${r.stderr}`,
    )
    need(
      r.stdout.includes("Self-test:") && r.stdout.includes("PASS --check-docs:"),
      `Unexpected --self-test --check-docs output:\n${r.stdout}`,
    )
  }

  console.log("deploy/god-cut.ts CLI missing-input and offline-check tests passed.")
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
