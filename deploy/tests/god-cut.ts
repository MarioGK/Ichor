/**
 * Checks deploy/god-cut.ts CLI behavior:
 * - A missing --wishes file must fail non-zero and report it could not run, even when ICHOR_PROOF is set.
 * - Explicit --self-test --check-docs runs offline checks cleanly inside an isolated HOME.
 */
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs"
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

  // Exercise the isolated engine, including its import-time recipe lookup, without a model.
  {
    const fixture = join(tmp, "wish.json")
    const result = join(tmp, "result.json")
    writeFileSync(fixture, JSON.stringify({ n: 1, text: "How does the inbox work?" }))
    writeFileSync(join(tmp, "claude"), `#!/bin/sh
cat >/dev/null
printf '%s\\n' '${JSON.stringify({ result: JSON.stringify({ reply: "Offline answer", notes: [{ id: "1", became: "answer" }] }) })}'
`, { mode: 0o700 })
    const r = run(["--worker-wish-file", fixture, "--worker-n", "1", "--worker-run", "1"], {
      PATH: tmp + ":" + process.env.PATH, ICHOR_HOME: join(tmp, "ichor"), T3CODE_HOME: join(tmp, "t3"),
      ICHOR_CUT_ROOT: tmp, ICHOR_CUT_REAL_HOME: tmp, ICHOR_CUT_RESULT: result,
    })
    need(r.exitCode === 0, r.stderr)
    const measured = JSON.parse(readFileSync(result, "utf8"))
    need(measured.calls.length > 0 && measured.calls[0].resultText.includes("Offline answer"), "The isolated engine never reached the test CLI")
  }
  // A monthly spending cap cannot clear on an immediate retry.
  {
    const { callClaude } = await import("../notes.ts")
    const path = process.env.PATH
    writeFileSync(join(tmp, "claude"), `#!/bin/sh
cat >/dev/null
echo called >> "${tmp}/attempts"
echo '{"is_error":true,"result":"HTTP 429: monthly spend limit reached"}'
exit 1
`, { mode: 0o700 })
    process.env.PATH = tmp + ":" + path
    try {
      const failure = await callClaude("fixture", "claudeAgent/fixture", tmp, tmp).then(() => "", e => String(e))
      need(failure.includes("provider spending limit reached"), "Monthly cap must be reported")
      need(readFileSync(join(tmp, "attempts"), "utf8") === "called\n", "A spending cap must not be retried")
    } finally { process.env.PATH = path }
  }
  console.log("deploy/god-cut.ts CLI missing-input and offline-check tests passed.")
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
