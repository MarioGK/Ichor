/**
 * Shared startup isolation for tests that clone via src/servers.ts.
 * Bun.spawn without `env` (used by src/servers.ts) inherits the startup OS environ,
 * not later mutations to process.env, so re-exec once with PATH, HOME, ICHOR_HOME,
 * ICHOR_TEST and the test's own root variable set, pass the exit code on, and clean up.
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"

export function isolateHome(opts: {
  script: string
  envVar: string
  prefix: string
}): { tmp: string; reposDir: string; unitHome: string } {
  let tmp = process.env[opts.envVar]
  if (!tmp) {
    tmp = mkdtempSync(`/tmp/${opts.prefix}`)
    const unitHome = join(tmp, "unit")
    mkdirSync(unitHome, { recursive: true })
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? "",
      HOME: unitHome,
      ICHOR_HOME: unitHome,
      ICHOR_TEST: "1",
      [opts.envVar]: tmp,
      ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}),
    }
    let exit = 1
    try {
      const child = Bun.spawnSync([process.execPath, opts.script], {
        stdin: "inherit",
        stdout: "inherit",
        stderr: "inherit",
        env,
      })
      exit = child.exitCode ?? 1
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
    process.exit(exit)
  }

  const reposDir = join(tmp, "repos")
  const unitHome = join(tmp, "unit")
  mkdirSync(reposDir, { recursive: true })
  mkdirSync(unitHome, { recursive: true })

  const shellHome = Bun.spawnSync(["bash", "-lc", 'printf "%s" "$HOME"'], {
    stdout: "pipe",
    stderr: "pipe",
  }).stdout.toString()
  if (shellHome !== unitHome) {
    throw new Error(`Isolated HOME did not reach child shell: expected ${unitHome}, got ${shellHome}`)
  }

  return { tmp, reposDir, unitHome }
}
