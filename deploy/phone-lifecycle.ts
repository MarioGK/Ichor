import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

type Stop = () => Promise<void>

function group(pid: number, signal: NodeJS.Signals | 0) {
  try {
    process.kill(-pid, signal)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error
    return false
  }
}

// The wrapper may exit before its children, even before we start cleaning up.
export async function terminate(pid: number, exited: Promise<unknown>) {
  const deadline = Date.now() + 1_500
  if (group(pid, "SIGTERM")) {
    while (group(pid, 0) && Date.now() < deadline) await Bun.sleep(25)
    if (group(pid, "SIGKILL")) {
      // Allow init to reap orphans, but a zombie under a slow init cannot write to the profile.
      const until = Date.now() + 500
      while (group(pid, 0) && Date.now() < until) await Bun.sleep(25)
    }
  }
  await exited
}

/** One owner per invocation. Standalone launches can also use their individual stop handles. */
export class PhoneLifecycle {
  private stops: Stop[] = []
  private roots: string[] = []
  private closing?: Promise<void>

  check() {
    if (this.closing) throw new Error("Phone check is stopping")
  }

  temp(prefix = "ichor-phone-") {
    this.check()
    const root = mkdtempSync(join(tmpdir(), prefix))
    this.roots.push(root)
    return root
  }

  own(release: Stop): Stop {
    let stopped: Promise<void> | undefined
    const stop = () => stopped ??= Promise.resolve().then(release)
    this.stops.push(stop)
    return stop
  }

  child(pid: number, exited: Promise<unknown>) {
    return this.own(() => terminate(pid, exited))
  }

  dispose() {
    return this.closing ??= this.release()
  }

  private async release() {
    const results = await Promise.allSettled(this.stops.map(stop => stop()))
    for (const root of this.roots) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    for (const result of results) if (result.status === "rejected") throw result.reason
  }
}

export async function withPhoneLifecycle<T>(run: (life: PhoneLifecycle) => Promise<T>): Promise<T> {
  const life = new PhoneLifecycle()
  let signalCode: number | undefined
  const interrupt = (code: number) => {
    if (signalCode) return
    signalCode = code
    // A pending inspector call need never resolve. Exit independently of the run promise.
    void life.dispose().finally(() => process.exit(code))
  }
  const term = () => interrupt(143)
  const int = () => interrupt(130)
  process.on("SIGTERM", term)
  process.on("SIGINT", int)
  try {
    return await run(life)
  } finally {
    try {
      await life.dispose()
    } finally {
      process.off("SIGTERM", term)
      process.off("SIGINT", int)
      if (signalCode) process.exit(signalCode)
    }
  }
}
