import { readdirSync } from "node:fs"
import { join } from "node:path"
import type { runBrowserLocally } from "../../src/tryout.ts"
import { useImageChromium } from "../browser-startup-probe.ts"

// The ordinary isolated suite runs these tests without the evidence runner.
if (process.env.ICHOR_TEST) useImageChromium()

export function optionalBrowserMissing(result: Awaited<ReturnType<typeof runBrowserLocally>>, env: Record<string, string | undefined> = process.env) {
  if (result.ok || !result.noChrome) return false
  if (env.ICHOR_TEST || env.ICHOR_PROOF) throw new Error("Required Chromium unavailable.")
  console.log("Chromium unavailable, skipping browser checks.")
  return true
}

export function checkBrowserCleanup(profiles: string) {
  if (readdirSync(profiles).some(n => n.startsWith("ichor-tryout-"))) throw new Error("Browser temp profile left behind.")
  const ps = Bun.spawnSync(["ps", "-eo", "pid,args"], { stdout: "pipe", stderr: "pipe" })
  if (ps.exitCode !== 0) throw new Error("Could not verify browser process cleanup.")
  if (ps.stdout.toString().includes(`--user-data-dir=${join(profiles, "ichor-tryout-")}`)) {
    throw new Error("Browser process left behind.")
  }
}
