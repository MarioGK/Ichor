import { readdirSync } from "node:fs"
import { join } from "node:path"
import type { runBrowserLocally } from "../../src/tryout.ts"
import { useImageChromium } from "../browser-startup-probe.ts"

// The ordinary isolated suite runs these tests without the evidence runner.
if (process.env.ICHOR_TEST) useImageChromium()

export function optionalBrowserMissing(result: Awaited<ReturnType<typeof runBrowserLocally>>, env: Record<string, string | undefined> = process.env) {
  if (result.ok || !result.noChrome) return false
  if (env.ICHOR_TEST || env.ICHOR_PROOF || env.ICHOR_BROWSER === "1" || env.ICHOR_CHROME?.trim()) {
    throw new Error("Required Chromium unavailable.")
  }
  console.log("Chromium unavailable, skipping browser checks.")
  return true
}

// The writer's queue can be empty while the separate app is still receiving a
// session event or confirming a deletion. Only poll the known previous state.
export async function waitForSession(status: () => Promise<number>, expected: 400 | 401, ms = 2_000) {
  const end = Date.now() + ms
  const previous = expected === 400 ? 401 : 400
  for (;;) {
    const seen = await status()
    if (seen === expected) return true
    if (seen !== previous || Date.now() >= end) return false
    await Bun.sleep(25)
  }
}

export function checkBrowserCleanup(profiles: string) {
  if (readdirSync(profiles).some(n => n.startsWith("ichor-tryout-"))) throw new Error("Browser temp profile left behind.")
  const ps = Bun.spawnSync(["ps", "-ww", "-eo", "pid,args"], { stdout: "pipe", stderr: "pipe" })
  if (ps.exitCode !== 0) throw new Error("Could not verify browser process cleanup.")
  if (ps.stdout.toString().includes(`--user-data-dir=${join(profiles, "ichor-tryout-")}`)) {
    throw new Error("Browser process left behind.")
  }
}
