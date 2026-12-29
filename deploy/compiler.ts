import { spawn } from "node:child_process"
import { realpathSync } from "node:fs"
import { join, resolve } from "node:path"
import { Busy, lock } from "./file-lock.ts"

export const BUSY = 75
const PATIENCE = 10 * 60_000
const RUNNING = "ICHOR_COMPILER_RUNNING"
const activeRoots = new Set<string>()

function rootKey(root: string): string {
  try { return realpathSync(root) } catch { return resolve(root) }
}

export async function admitted<T>(root: string, work: (runningLock: string) => Promise<T>, patience = PATIENCE): Promise<T> {
  const key = rootKey(root)
  if (activeRoots.has(key)) throw new Error(`Nested compiler lock in ${key}`)
  const began = Date.now(), running = join(root, ".cache", "compiler.running"), note = `Process ${process.pid} (since ${new Date().toISOString()})`
  let said = false
  const say = () => { if (!said) console.error("Another compile runs in this work tree. Waiting for it, then compiling afresh."); said = true }
  activeRoots.add(key)
  try {
    const turn = await lock(join(root, ".cache", "compiler.lock"), note, patience, say)
    try {
      ;(await lock(running, note, Math.max(0, patience - (Date.now() - began)), say)).free()
      return await work(running)
    } finally { turn.free() }
  } catch (error) {
    if (error instanceof Busy) error.message += " Nothing was compiled. Let that compile end and run this again. If it hangs, look at it with `ps -fp PID`, stop it with `kill PID`, and try again. The lock frees itself: do not delete the file."
    throw error
  } finally {
    activeRoots.delete(key)
  }
}

export type ShipCommandResult = {
  status: number | null
  signal: NodeJS.Signals | null
  error?: Error
  stdout: string
  stderr: string
}

export function runShipCommand(
  root: string,
  args: readonly string[],
  opts: { runningLock: string; timeoutMs?: number; maxBuffer?: number },
): Promise<ShipCommandResult> {
  const timeoutMs = opts.timeoutMs ?? 300_000
  const maxBuffer = opts.maxBuffer ?? (16 << 20)
  return new Promise(done => {
    const child = spawn(process.execPath, ["run", "--bun", "deploy/compiler.ts", "--running", ...args], {
      cwd: root,
      env: { ...process.env, [RUNNING]: opts.runningLock },
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    })
    const pid = child.pid
    const killGroup = (sig: NodeJS.Signals) => {
      if (pid) try { process.kill(-pid, sig) } catch {}
      try { child.kill(sig) } catch {}
    }
    const outChunks: Buffer[] = [], errChunks: Buffer[] = []
    let outBytes = 0, errBytes = 0, overflowError: Error | undefined, timedOut = false, settled = false
    const finish = (res: ShipCommandResult) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      process.off("SIGINT", onSigInt)
      process.off("SIGTERM", onSigTerm)
      done(res)
    }
    const onSigInt = () => killGroup("SIGINT")
    const onSigTerm = () => killGroup("SIGTERM")
    process.on("SIGINT", onSigInt)
    process.on("SIGTERM", onSigTerm)
    const timer = setTimeout(() => {
      timedOut = true
      killGroup("SIGKILL")
    }, timeoutMs)

    child.stdout?.on("data", (chunk: Buffer) => {
      outBytes += chunk.length
      if (outBytes > maxBuffer) {
        overflowError ??= new Error("stdout maxBuffer length exceeded")
        killGroup("SIGKILL")
        return
      }
      outChunks.push(Buffer.from(chunk))
    })
    child.stderr?.on("data", (chunk: Buffer) => {
      errBytes += chunk.length
      if (errBytes > maxBuffer) {
        overflowError ??= new Error("stderr maxBuffer length exceeded")
        killGroup("SIGKILL")
        return
      }
      errChunks.push(Buffer.from(chunk))
    })
    child.on("error", error => {
      finish({
        status: null,
        signal: null,
        error,
        stdout: Buffer.concat(outChunks).toString("utf8"),
        stderr: Buffer.concat(errChunks).toString("utf8"),
      })
    })
    child.on("close", (status, signal) => {
      finish({
        status: timedOut || overflowError ? null : status,
        signal: timedOut ? "SIGKILL" : signal,
        error: timedOut ? new Error(`Compiler timed out after ${timeoutMs} ms`) : overflowError,
        stdout: Buffer.concat(outChunks).toString("utf8"),
        stderr: Buffer.concat(errChunks).toString("utf8"),
      })
    })
  })
}

async function become(tsc: string, args: string[]) {
  process.argv = [process.execPath, tsc, ...args]
  await import(tsc)
}

function execUnderBun(args: string[]): Promise<number> {
  return new Promise((done, fail) => {
    const child = spawn("bun", args, { cwd: process.cwd(), env: process.env, stdio: "inherit" })
    const forward = (sig: NodeJS.Signals) => { try { child.kill(sig) } catch {} }
    process.on("SIGINT", forward)
    process.on("SIGTERM", forward)
    const cleanup = () => {
      process.off("SIGINT", forward)
      process.off("SIGTERM", forward)
    }
    child.on("error", err => { cleanup(); fail(err) })
    child.on("close", (code, sig) => {
      cleanup()
      done(code ?? (sig === "SIGINT" ? 130 : sig === "SIGTERM" ? 143 : 1))
    })
  })
}

export async function compile(root: string, args: string[], patience = PATIENCE): Promise<void> {
  try {
    const tsc = join(root, "node_modules", "typescript", "bin", "tsc")
    await admitted(root, () => become(tsc, args), patience)
  } catch (error) {
    if (!(error instanceof Busy)) throw error
    console.error(error.message)
    process.exit(BUSY)
  }
}

if (import.meta.main) {
  const [first, ...rest] = process.argv.slice(2)
  if (first === "--running") {
    const runningLock = process.env[RUNNING]
    if (!runningLock) {
      console.error("deploy/compiler.ts --running requires ICHOR_COMPILER_RUNNING from admitted().")
      process.exit(2)
    }
    let guard: Awaited<ReturnType<typeof lock>>
    try {
      guard = await lock(runningLock, `Process ${process.pid}, the compiler of a release check`, 120_000)
    } catch (error) {
      if (!(error instanceof Busy)) throw error
      console.error(error.message)
      process.exit(BUSY)
    }
    try {
      const code = await execUnderBun(rest)
      guard.free()
      process.exit(code)
    } catch (error) {
      guard.free()
      throw error
    }
  } else {
    await compile(process.cwd(), process.argv.slice(2), Number(process.env.ICHOR_COMPILER_PATIENCE_MS ?? PATIENCE))
  }
}
