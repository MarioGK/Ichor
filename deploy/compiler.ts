/**
 * One home for how Ichor compiles: always under Bun, and one full compile at a time in each work tree.
 * `bun deploy/compiler.ts --noEmit` runs the locked TypeScript of the current folder.
 * Imports only Bun and Node built-ins so a check can load it before node_modules exists.
 */
import { chmodSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { Busy, lock } from "./file-lock.ts"

/** Exit code when another compile did not end in time: nothing was compiled (EX_TEMPFAIL). */
export const BUSY = 75
const PATIENCE = 10 * 60_000
const RUNNING = "ICHOR_COMPILER_RUNNING"
const quote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`
let stage: string | undefined

/**
 * A PATH on which `bun x tsc` runs under this very Bun. `bun x` follows the `#!/usr/bin/env node` line of tsc, and
 * `[run] bun = true` in bunfig.toml does not change that. Both names are needed: a version manager's `bun` puts its own Node first again.
 * Give it only to a compiler. Other tools need the real Node.
 */
export function bunPath(path = process.env.PATH ?? ""): string {
  if (!stage) {
    const dir = stage = mkdtempSync(join(tmpdir(), "ichor-bun-")), bun = quote(process.execPath)
    symlinkSync(process.execPath, join(dir, "bun"))
    // Within `admitted` the compiler itself also holds a lock, so that one left behind by a killed parent still counts.
    writeFileSync(join(dir, "node"), `#!/bin/sh
case "\${${RUNNING}:+$1}" in */tsc) exec ${bun} ${quote(import.meta.path)} --running "$@" ;; esac
exec ${bun} "$@"
`)
    chmodSync(join(dir, "node"), 0o755)
    process.on("exit", () => rmSync(dir, { recursive: true, force: true }))
  }
  return [stage, path].join(delimiter)
}

async function withEnv<T>(name: string, value: string, work: () => Promise<T>): Promise<T> {
  const before = process.env[name]
  process.env[name] = value
  try { return await work() } finally {
    if (before === undefined) delete process.env[name]
    else process.env[name] = before
  }
}

/** Runs `work` while everything it starts finds Bun under both names, then puts PATH back. */
export const underBun = <T>(work: () => Promise<T>): Promise<T> => withEnv("PATH", bunPath(), work)

/**
 * Lets one compile at a time into a work tree. Others wait and then do their own: a result is never shared, so each proof stays fresh.
 * When `patience` ends it throws Busy and `work` never starts: two large compiles together would only slow both.
 */
export async function admitted<T>(root: string, work: () => Promise<T>, patience = PATIENCE): Promise<T> {
  const began = Date.now(), running = join(root, ".cache", "compiler.running"), note = `Process ${process.pid} (since ${new Date().toISOString()})`
  // On stderr: the output of the compiler itself stays as it is.
  let said = false
  const say = () => { if (!said) console.error("Another compile runs in this work tree. Waiting for it, then compiling afresh."); said = true }
  try {
    const turn = await lock(join(root, ".cache", "compiler.lock"), note, patience, say)
    try {
      // A compiler can outlive its killed parent. Its own lock says so.
      ;(await lock(running, note, Math.max(0, patience - (Date.now() - began)), say)).free()
      return await withEnv(RUNNING, running, work)
    } finally { turn.free() }
  } catch (error) {
    if (error instanceof Busy) error.message += " Nothing was compiled. Let that compile end and run this again. If it hangs, look at it with `ps -fp PID`, stop it with `kill PID`, and try again. The lock frees itself: do not delete the file."
    throw error
  }
}

/** Becomes the compiler: it runs in this process, so that a lock held here lasts exactly as long, and ends the process itself. */
async function become(tsc: string, args: string[]) {
  process.argv = [process.execPath, tsc, ...args]
  await import(tsc)
}

/** Compiles `root` in its turn and ends this process with the exit code of the compiler, or with BUSY. */
export async function compile(root: string, args: string[], patience = PATIENCE): Promise<void> {
  try {
    await admitted(root, () => become(join(root, "node_modules", "typescript", "bin", "tsc"), args), patience)
  } catch (error) {
    if (!(error instanceof Busy)) throw error
    console.error(error.message)
    process.exit(BUSY)
  }
}

if (import.meta.main) {
  const [first, tsc, ...rest] = process.argv.slice(2)
  if (first === "--running") {
    // Shorter than the time that the release check gives one attempt.
    try { await lock(process.env[RUNNING]!, `Process ${process.pid}, the compiler of a release check`, 120_000) } catch (error) {
      if (!(error instanceof Busy)) throw error
      console.error(error.message)
      process.exit(BUSY)
    }
    await become(realpathSync(tsc!), rest)
  } else await compile(process.cwd(), process.argv.slice(2), Number(process.env.ICHOR_COMPILER_PATIENCE_MS ?? PATIENCE))
}
