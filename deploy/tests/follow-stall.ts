/** A live process can keep its port open while it stops answering requests. */
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { freePort } from "../side.ts"

const root = mkdtempSync(join(tmpdir(), "ichor-health-"))
const port = freePort()
const version = "1".repeat(40)
const dir = join(root, version)
mkdirSync(join(dir, "src/web"), { recursive: true })
mkdirSync(join(dir, "deploy"))
for (const file of ["package.json", "src/web/index.html", "deploy/follow.ts"]) writeFileSync(join(dir, file), "{}")
symlinkSync(version, join(root, "current"))
writeFileSync(join(dir, "src/main.ts"), `
let stalled = false
Bun.serve({ hostname: "127.0.0.1", port: Number(process.env.ICHOR_PORT), fetch(r) {
  if (new URL(r.url).pathname === "/stall") { stalled = true; return new Response("OK") }
  if (stalled) return new Promise(() => {})
  return Response.json({ version: process.env.ICHOR_VERSION, pid: process.pid, store: { ok: false } })
} })
`)
const app = Bun.spawn([process.execPath, join(import.meta.dir, "../follow.ts")], {
  env: { PATH: process.env.PATH, HOME: root, ICHOR_REPO: join(root, "missing"), ICHOR_RELEASES: root, ICHOR_PORT: String(port), ICHOR_FOLLOW_HEALTH_MS: "400" },
  stdout: "inherit", stderr: "inherit",
})
const url = "http://127.0.0.1:" + port
async function healthy(except?: number) {
  for (const end = Date.now() + 10_000; Date.now() < end; await Bun.sleep(100)) {
    const result = await fetch(url + "/health", { signal: AbortSignal.timeout(300) }).then(r => r.json(), () => undefined)
    if (result?.version === version && result.pid !== except) return result.pid
  }
  throw Error(except ? "The follower left an unresponsive process running" : "Test app did not start")
}
try {
  const first = await healthy()
  await Bun.sleep(2_000)
  assert.equal(await healthy(), first, "A store warning alone must not restart Ichor")
  await fetch(url + "/stall")
  await healthy(first)
  console.log("The follower replaced a silent Ichor and left a responsive one with a store warning alone.")
} finally {
  app.kill("SIGTERM")
  await app.exited
  rmSync(root, { recursive: true, force: true })
}
