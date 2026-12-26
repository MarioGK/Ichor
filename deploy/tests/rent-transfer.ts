import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const home = mkdtempSync(join(tmpdir(), "ichor-transfer-"))
const data = Buffer.from("€😀".repeat(420_000))
let compress = false
let active = 0, peak = 0, truncated = false, cleaned = 0
const api = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
  const { command } = await req.json() as { command: string }
  const answer = (stdout: string) => Response.json({ stdout, stderr: "", exit_code: 0 })
  const mark = command.match(/@long-[\da-f-]+/)?.[0]
  if (mark && compress && command.includes("gzip -1c")) {
    const zipped = Buffer.from(Bun.gzipSync(data, {level: 1})).toString("base64")
    return answer(`${mark} ${data.length} gzip\n${truncated ? zipped.slice(0, -16) : zipped}`)
  }
  if (mark) return answer(`${mark} ${data.length} /tmp/ichor-1234567890/o\n`)
  const part = command.match(/tail -c \+(\d+).*head -c (\d+)/)
  if (!part) { cleaned++; return answer("") }
  const start = Number(part[1]) - 1
  peak = Math.max(peak, ++active)
  await Bun.sleep(start ? 30 : 60)
  active--
  return answer(truncated && !start ? "" : data.subarray(start, start + Number(part[2])).toString("base64"))
} })
try {
  Object.assign(process.env, { ICHOR_HOME: home, AGENT37_KEY: "test", AGENT37_EXEC_URL: api.url.origin })
  const store = await import("../../src/store.ts")
  await store.openStore()
  store.save("server", { id: "one", ssh: null, on: true, rented: { instance: "one", made: 1, state: "awake" } })
  const { exec } = await import("../../src/agent37.ts")
  const times = []
  for (let i = 0; i < 3; i++) {
    const start = performance.now()
    const r = await exec("one", "test")
    if (!r.ok || r.out !== data.toString()) throw Error("Wrong output")
    times.push(Math.round(performance.now() - start))
  }
  console.log(`${data.length} bytes, simulated latency, ms: ${times.join(", ")}. Peak parallel reads: ${peak}.`)
  truncated = true
  if ((await exec("one", "test")).ok) throw Error("Accepted a truncated download")
  for (let i = 0; cleaned < 4 && i < 100; i++) await Bun.sleep(10)
  if (peak < 2 || peak > 3 || cleaned !== 4 || active) throw Error("Unexpected concurrency or cleanup")
  console.log("Truncated download rejected. All four temporary folders cleaned up.")
  compress = true
  if ((await exec("one", "test")).ok) throw Error("Accepted a truncated gzip response")
  truncated = false
  const compressed = []
  for (let i = 0; i < 3; i++) {
    const start = performance.now()
    const r = await exec("one", "test")
    if (!r.ok || r.out !== data.toString()) throw Error("Compressed text changed")
    compressed.push(Math.round(performance.now() - start))
  }
  if (cleaned !== 4) throw Error("Compressed text needed extra reads")
  console.log("Same simulated transfer with compression, ms:", compressed.join(", "))
} finally {
  api.stop(true)
  rmSync(home, { recursive: true, force: true })
}
