/**
 * Standalone subprocess runner that isolates each benchmark repetition in a fresh Bun process
 * with its own temporary ICHOR_HOME and T3CODE_HOME, preserved HOME, disabled external database
 * credentials, concurrent stdout/stderr draining, and bounded timeout with kill + reap + cleanup.
 *
 * Intentionally imports only Node/Bun built-ins (no production modules).
 */
import { spawn } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { isAbsolute, join } from "node:path"

export type IsolatedSampleResult = {
  stdout: string
  stderr: string
  exit: number
  timedOut: boolean
}

function signalExitCode(signal: NodeJS.Signals | null): number {
  if (signal === "SIGINT") return 130
  if (signal === "SIGKILL") return 137
  if (signal === "SIGTERM") return 143
  return 1
}

function buildChildEnv(ichorHome: string, t3CodeHome: string): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value
  }
  // Disable external database credentials so isolated children stay strictly local.
  delete env.TS_KEY
  delete env.TS_KEY_FILE
  delete env.TS_URL
  delete env.TS_DATABASE
  env.ICHOR_HOME = ichorHome
  env.T3CODE_HOME = t3CodeHome
  env.ICHOR_TEST = "1"
  return env
}

export async function runIsolatedSample(
  script: string,
  scenario: string,
  rep: number,
  timeoutMs: number,
): Promise<IsolatedSampleResult> {
  if (!script || !isAbsolute(script)) {
    throw new Error(`runIsolatedSample requires an absolute script path, got: ${script}`)
  }
  if (!scenario) {
    throw new Error("runIsolatedSample requires a non-empty scenario name")
  }
  if (!Number.isInteger(rep) || rep < 0) {
    throw new Error(`runIsolatedSample requires a non-negative integer rep, got: ${rep}`)
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error(`runIsolatedSample requires a positive finite timeoutMs, got: ${timeoutMs}`)
  }

  const tmpRoot = mkdtempSync(join(tmpdir(), "ichor-cleanup-sample-"))
  const ichorHome = join(tmpRoot, "ichor")
  const t3CodeHome = join(tmpRoot, "t3")

  let timeoutTimer: ReturnType<typeof setTimeout> | undefined
  let killTimer: ReturnType<typeof setTimeout> | undefined

  const clearTimers = () => {
    if (timeoutTimer !== undefined) {
      clearTimeout(timeoutTimer)
      timeoutTimer = undefined
    }
    if (killTimer !== undefined) {
      clearTimeout(killTimer)
      killTimer = undefined
    }
  }

  try {
    mkdirSync(ichorHome, { recursive: true })
    mkdirSync(t3CodeHome, { recursive: true })

    const env = buildChildEnv(ichorHome, t3CodeHome)
    const child = spawn(process.execPath, [script, `--sample=${scenario}`, `--rep=${rep}`], {
      env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    })

    const pid = child.pid
    const killGroup = (sig: NodeJS.Signals) => {
      if (pid !== undefined) {
        try {
          process.kill(-pid, sig)
        } catch {}
      }
      try {
        child.kill(sig)
      } catch {}
    }

    const outChunks: Buffer[] = []
    const errChunks: Buffer[] = []
    child.stdout?.on("data", (chunk: Buffer | string) => {
      outChunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk)
    })
    child.stderr?.on("data", (chunk: Buffer | string) => {
      errChunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk)
    })

    let timedOut = false
    let settled = false
    let exitCode: number | undefined

    return await new Promise<IsolatedSampleResult>((resolve) => {
      const finish = (code: number) => {
        if (settled) return
        settled = true
        clearTimers()
        resolve({
          stdout: Buffer.concat(outChunks).toString("utf8"),
          stderr: Buffer.concat(errChunks).toString("utf8"),
          exit: timedOut && code === 0 ? 143 : code,
          timedOut,
        })
      }

      const escalationMs = Math.min(250, Math.max(50, Math.floor(timeoutMs / 2)))
      timeoutTimer = setTimeout(() => {
        if (settled) return
        timedOut = true
        killGroup("SIGTERM")
        killTimer = setTimeout(() => {
          if (settled) return
          killGroup("SIGKILL")
        }, escalationMs)
        killTimer.unref?.()
      }, timeoutMs)

      child.on("error", (err) => {
        errChunks.push(Buffer.from(`${err.stack ?? err.message}\n`))
        finish(1)
      })

      child.on("exit", (code, signal) => {
        exitCode = code ?? signalExitCode(signal)
      })

      child.on("close", (code, signal) => {
        const finalCode = exitCode ?? code ?? signalExitCode(signal)
        finish(finalCode)
      })
    })
  } finally {
    clearTimers()
    rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
}
