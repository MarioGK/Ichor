/**
 * Runs the repository check: installs missing packages from the lock file first, then runs
 * tsc --noEmit, deploy/smoke.ts, deploy/push.ts and every deploy/tests/*.ts side by side.
 * Imports only Bun and Node built-ins so it can start before node_modules exists.
 */
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { limit, runParts, tracker, type RunPart } from "./side.ts"
import { ownTmp, tmpEnv } from "./own-tmp.ts"
import { refuseInWriter } from "./writer.ts"
import { testParts } from "./tests.ts"

const root = join(import.meta.dir, "..")

/** Restricted environment passed to tsc, smoke and push: only PATH, HOME, selected TMPDIR and mount state. */
export function checkEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  return {
    PATH: env.PATH!,
    HOME: env.HOME!,
    ...tmpEnv(env),
  }
}

/** Builds the check parts with the restricted temporary environment for smoke/push and existing test sandboxes. */
export function checkParts(env: NodeJS.ProcessEnv = process.env): RunPart[] {
  const baseEnv = checkEnv(env)
  return [
    { name: "tsc --noEmit", cmd: [process.execPath, join(root, "deploy", "compiler.ts"), "--noEmit"], cwd: root, env: baseEnv },
    { name: "deploy/smoke.ts", cmd: [process.execPath, join(root, "deploy", "smoke.ts")], cwd: root, env: baseEnv },
    { name: "deploy/push.ts", cmd: [process.execPath, join(root, "deploy", "push.ts")], cwd: root, env: baseEnv },
    ...testParts(),
  ]
}

if (import.meta.main) {
  refuseInWriter(root)
  await ownTmp()
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
    dependencies?: Record<string, string>
    devDependencies?: Record<string, string>
  }
  const pkgs = [...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.devDependencies ?? {})]
  const missing = !existsSync(join(root, "node_modules"))
    || !existsSync(join(root, "node_modules", "typescript", "bin", "tsc"))
    || pkgs.some(n => !existsSync(join(root, "node_modules", ...n.split("/"), "package.json")))

  if (missing) {
    const inst = Bun.spawnSync([process.execPath, "install", "--frozen-lockfile"], {
      cwd: root,
      env: { ...process.env },
      stdout: "inherit",
      stderr: "inherit",
    })
    if (inst.exitCode !== 0) process.exit(inst.exitCode || 1)
  }

  const parts = checkParts()
  const jobs = limit(2)
  const started = Date.now()
  const track = tracker()
  // After going live the types come first: a name used before it is made stops quests at once (25 December 2026), and nothing else says it so soon.
  if (process.env.ICHOR_PROOF) {
    const [types] = await runParts(parts.splice(0, 1), 1, track)
    if (!types!.ok) { console.error("Failed: tsc --noEmit"); process.exit(1) }
  }
  // A local full run can teach the edit loop. Proof jobs never consult or populate this cache.
  type Learn = (results: Awaited<ReturnType<typeof runParts>>) => void
  let learning: Promise<Learn | void> | undefined
  const uncached = (error: unknown) => console.warn("Local check results will not be cached.", error)
  if (!process.env.ICHOR_PROOF) {
    // Snapshot before starting. Parse uncached files alongside the checks.
    try { learning = (await import("./affected-ledger.ts")).watchPasses(root, parts).catch(uncached) }
    catch (error) { uncached(error) }
  }
  let results = await runParts(parts, jobs, track)
  try { const learn = await learning; if (learn) learn(results) } catch (error) { uncached(error) }

  // Beside many other agents a test can fail only because the server was full. A few failures get one more try, alone and one after the other.
  // In Ichor's own check after going live nearly all do: only what fails twice counts.
  // A real mistake fails again.
  const again = results.filter(r => !r.ok && !r.name.startsWith("tsc"))
  if (again.length && again.length <= (process.env.ICHOR_PROOF ? 30 : 6) && !track.stopping) {
    console.log(`\nOnce more, alone: ${again.map(r => r.name).join(", ")}`)
    const second = await runParts(parts.filter(p => again.some(r => r.name === p.name)), 1, track)
    for (const r of second) if (r.ok) console.log(`${r.name} passed alone, so it was the load.`)
    results = results.map(r => second.find(s => s.name === r.name) ?? r)
  }
  const failed = results.filter(r => !r.ok)
  const passed = results.length - failed.length
  console.log(`\n${passed}/${results.length} check parts passed in ${((Date.now() - started) / 1000).toFixed(1)}s (${jobs} parallel).`)
  if (failed.length) {
    console.error(`Failed: ${failed.map(r => r.name).join(", ")}`)
    process.exit(1)
  }
}
