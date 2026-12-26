/** Execute the real remote shell wrapper with a local HTTP round trip and the provider's output limit. */
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
const home = mkdtempSync(join(tmpdir(), "ichor-wire-"))
const token = crypto.randomUUID()
let calls = 0, cleaned = false
const api = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
  if (req.headers.get("x-agent37-key") !== token) return new Response(null, {status:403})
  const { command } = await req.json() as { command: string }
  calls++
  await Bun.sleep(30)
  const p = Bun.spawn(["bash", "-c", command], { cwd: home, stdout: "pipe", stderr: "pipe" })
  const [stdout, stderr, exit_code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
  if (command.startsWith("rm -rf")) cleaned = exit_code === 0
  if (Buffer.byteLength(stdout) > 512_000) throw Error("Provider limit exceeded")
  return Response.json({ stdout, stderr, exit_code })
} })
try {
  Object.assign(process.env, { ICHOR_HOME: home, AGENT37_KEY: token, AGENT37_EXEC_URL: api.url.origin })
  const store = await import("../../src/store.ts")
  await store.openStore()
  store.save("server", { id: "one", ssh: null, on: true, rented: { instance: "one", made: 1, state: "awake" } })
  const { exec } = await import("../../src/agent37.ts")
  const times = []
  for (let n = 0; n < 3; n++) {
    const start = performance.now()
    // The fixture runs a login shell in a fresh home with no configured Python shim.
    const r = await exec("one", `'${process.execPath.replaceAll("'", "'\\''")}' -e 'process.stdout.write("€😀".repeat(420000))'`)
    times.push(Math.round(performance.now() - start))
    if (!r.ok || r.out !== "€😀".repeat(420000)) throw Error("Output changed: " + r.err)
  }
  console.log("2,940,000 bytes, real shell, 30 ms simulated latency:", times.join(", "), "ms. Calls:", calls)
  if (calls !== 3) throw Error("Expected one call per compressible result")
  const source = "abc€".repeat(120_000)
  const echo = await exec("one", "cat", {}, source)
  if (!echo.ok || echo.out !== source || Number(calls) !== 4) throw Error("Compressed stdin changed")
  const r = await exec("one", "head -c 1500000 /dev/urandom | base64")
  if (!r.ok || Buffer.from(r.out, "base64").length !== 1500000) throw Error("Large fallback failed")
  for (let i = 0; i < 100 && !cleaned; i++) await Bun.sleep(20)
  if (!cleaned) throw Error("Did not clean up remote output")
  console.log("Large incompressible fallback passed.")
} finally { api.stop(true); rmSync(home, {recursive:true, force:true}) }
