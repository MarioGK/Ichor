/**
 * Plays the real Ichor engine through whole quests on this machine, without any model or real T3 Code.
 * Everything lives inside one temporary folder that is removed at the end, also after an error.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { limit, pool, spawnGroup, tracker } from "./side.ts"
import { ownTmp } from "./own-tmp.ts"
import { refuseInWriter } from "./writer.ts"
import { need, trialsIn, root } from "./trial-root.ts"

export type { Turn, Reply, Agent, json, seq, byRole } from "./trial-t3.ts"
export type { Trial, world, deployDir } from "./trial-kit.ts"

if (!root) {
  // Bun.spawn without `env` inherits the startup OS environ, not later mutations to process.env.
  // Run each scenario in its own clean, isolated environment and remove every temporary folder on exit.
  refuseInWriter(join(import.meta.dir, ".."))
  await ownTmp()
  const trialFiles = trialsIn().map(f => join(import.meta.dir, "trials", f))
  const srcs = [readFileSync(import.meta.path, "utf8"), ...trialFiles.map(f => readFileSync(f, "utf8"))]
  const allNames = srcs.flatMap(s => [...s.matchAll(/^\s*await scenario\("([^"]+)"/gm)].map(m => m[1]!))
  need(allNames.length > 0, "No scenarios found in deploy/trial.ts.")
  need(new Set(allNames).size === allNames.length, "Duplicate scenario name in deploy/trial.ts.")

  const filter = process.argv.slice(2).join(" ")
  const matched = filter ? allNames.filter(n => n.includes(filter)) : allNames
  if (!matched.length) {
    console.error(`No scenario matched "${filter}".`)
    process.exit(1)
  }

  const hostHome = process.env.HOME ?? ""
  const hasMise = !!hostHome && existsSync(`${hostHome}/.local/share/mise`)
  const childEnv = (tmp: string, exact: string) => {
    const binDir = `${tmp}/bin`
    mkdirSync(binDir, { recursive: true })
    writeFileSync(`${binDir}/ssh`, `#!/usr/bin/env bash
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--" ]; then shift; break; fi
  shift
done
host="$1"
shift
cmd="$1"
export ICHOR_TRIAL_SERVER="$host"
exec bash -c "$cmd"
`)
    chmodSync(`${binDir}/ssh`, 0o755)
    return {
      PATH: `${binDir}:${process.env.PATH!}`,
      HOME: tmp,
      // Not `ichor`: that is where a server keeps what Ichor sends to it, and here both have the same home.
      ICHOR_HOME: `${tmp}/ichor-app`,
      T3CODE_HOME: `${tmp}/t3`,
      ICHOR_TEST: "1",
      ICHOR_TRIAL_ROOT: tmp,
      ICHOR_TRIAL_EXACT: exact,
      ICHOR_TRIAL_REAL_HOME: hostHome,
      ICHOR_TRIAL_REAL_T3: process.env.T3CODE_HOME ?? "",
      ...(process.env.ICHOR_TRIAL_TIMES && { ICHOR_TRIAL_TIMES: "1" }),
      // To see quickly where a trial hangs, in milliseconds.
      ...(process.env.ICHOR_TRIAL_PATIENCE && { ICHOR_TRIAL_PATIENCE: process.env.ICHOR_TRIAL_PATIENCE }),
      ...(hasMise ? {
        MISE_DATA_DIR: `${hostHome}/.local/share/mise`,
        MISE_CONFIG_DIR: `${hostHome}/.config/mise`,
        MISE_STATE_DIR: `${hostHome}/.local/state/mise`,
        MISE_CACHE_DIR: `${tmp}/mise-cache`,
        MISE_AUTO_INSTALL: "0",
      } : {}),
    }
  }

  const track = tracker()
  if (matched.length === 1) {
    const tmp = mkdtempSync("/tmp/ichor-trial-")
    track.addDir(tmp)
    const child = spawnGroup([process.execPath, import.meta.path], { inherit: true, env: childEnv(tmp, matched[0]!) })
    track.addChild(child)
    let code = 1
    try { code = await child.exited } finally {
      track.dropChild(child)
      if (!track.cleanDir(tmp)) { console.error("Temporary folder was left behind:", tmp); code = 1 }
    }
    process.exit(code)
  }

  const reqJobs = Number(process.env.ICHOR_TRIAL_JOBS)
  const jobs = Number.isInteger(reqJobs) && reqJobs >= 1 ? reqJobs : limit()
  const startedAll = Date.now()
  type Result = { name: string; ok: boolean; ms: number }
  const results = await pool(matched, jobs, async (name): Promise<Result> => {
    if (track.stopping) return { name, ok: false, ms: 0 }
    const tmp = mkdtempSync("/tmp/ichor-trial-")
    track.addDir(tmp)
    const started = Date.now()
    let stdout = "", stderr = "", code = 1, leftBehind = false
    const child = spawnGroup([process.execPath, import.meta.path], { env: childEnv(tmp, name) })
    track.addChild(child)
    try {
      ;[stdout, stderr, code] = await Promise.all([child.stdout, child.stderr, child.exited])
    } finally {
      track.dropChild(child)
      leftBehind = !track.cleanDir(tmp)
    }
    const ms = Date.now() - started
    const passLines = stdout.split(/\r?\n/).filter(l => l.startsWith("PASS "))
    const failLines = stderr.split(/\r?\n/).filter(l => l.startsWith("FAIL "))
    const ok = !leftBehind && code === 0 && passLines.length === 1 && passLines[0]!.startsWith(`PASS ${name} (`) && failLines.length === 0
    if (stdout) process.stdout.write(stdout.endsWith("\n") ? stdout : `${stdout}\n`)
    if (stderr) process.stderr.write(stderr.endsWith("\n") ? stderr : `${stderr}\n`)
    if (leftBehind) process.stderr.write(`FAIL ${name}: temporary folder left behind: ${tmp}\n`)
    else if (!ok && failLines.length === 0) process.stderr.write(`FAIL ${name}: exited ${code} (pass=${passLines.length}, fail=${failLines.length})\n`)
    return { name, ok, ms }
  })

  const totalMs = Date.now() - startedAll
  const passed = results.filter(r => r.ok).length
  const failedNames = results.filter(r => !r.ok).map(r => r.name)
  console.log(`\n${passed}/${results.length} passed in ${(totalMs / 1000).toFixed(1)}s (${jobs} parallel)`)
  if (failedNames.length) {
    console.error("Failed:")
    for (const n of failedNames) console.error(`  - ${n}`)
  }
  console.log("Slowest:")
  for (const r of [...results].sort((a, b) => b.ms - a.ms).slice(0, 5)) {
    console.log(`  ${(r.ms / 1000).toFixed(1).padStart(5)}s  ${r.name}`)
  }
  process.exit(failedNames.length ? 1 : 0)
}

await import("./trial-run.ts")
