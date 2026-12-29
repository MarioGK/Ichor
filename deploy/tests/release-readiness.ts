/** Exercise the public CLI against a service that goes away after its first answer. */
import assert from "node:assert/strict"
import { join } from "node:path"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"

const home = mkdtempSync(join(tmpdir(), "ichor-ready-"))
const want = "c".repeat(64)
const good = { version: want, store: { kind: "terrascale", ok: true } }
const samples = [
  () => Response.json(good),
  () => Response.json(good, { status: 503 }),
  () => Response.json({ ...good, store: { ...good.store, ok: false } }),
  () => Response.json({ version: want }),
  () => Response.json({}),
  () => new Response("starting", { status: 503 }),
  () => Response.json(good),
  () => Response.json(good),
]
let requests = 0, leaked = false
const server = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  fetch(req) {
    if (new URL(req.url).pathname !== "/health") return new Response(null, { status: 404 })
    leaked ||= req.headers.has("authorization")
    return (samples[requests++] ?? samples.at(-1)!)()
  },
})
try {
  const run = Bun.spawn([process.execPath, join(import.meta.dir, "../ichor.ts"), "live", want], {
    cwd: home, env: { PATH: process.env.PATH!, HOME: home, ICHOR_URL: server.url.origin, ICHOR_KEY: "test-value" },
    stdout: "pipe", stderr: "pipe", timeout: 20_000,
  })
  const [exit, out, err] = await Promise.all([run.exited, new Response(run.stdout).text(), new Response(run.stderr).text()])
  console.log(`health requests=${requests}, exit=${exit}, stdout=${out.trim()}`)
  assert.equal(exit, 0, err)
  assert.equal(leaked, false)
  assert.equal(requests, samples.length, "A transient answer, a failed response or an unhealthy store cannot establish a live release")
  assert.match(out, /ccccccccc is live/)
} finally {
  server.stop(true)
  rmSync(home, { recursive: true, force: true })
}
