/** One failed lazy import must not leave a Leader in a vacant mask for the session. */
import assert from "node:assert/strict"
import { findChromium, withPage } from "../page-kit.ts"

if (!findChromium()) {
  if (process.argv.includes("--require-browser")) throw Error("Portrait recovery needs Chrome")
  console.log("Portrait recovery unproven. Chromium is unavailable.")
  process.exit(0)
}

const bundle = await Bun.build({ entrypoints: ["src/web/game/sigil/being.ts"], target: "browser", minify: true, splitting: true })
assert(bundle.success, bundle.logs.join("\n"))
const files = new Map<string, string>()
for (const output of bundle.outputs) files.set(output.path.replace(/^\.\//, "/"), await output.text())
const entry = bundle.outputs.find(o => o.kind === "entry-point")!.path.replace(/^\.\//, "/")
const chunk = (name: string) => [...files].find(([path, src]) => path !== entry && src.includes(name))?.[0]
const first = chunk("Sable"), second = chunk("Bramble")
assert(first && second && first !== second)
const requests = new Map<string, number>()
const server = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  fetch(req) {
    const path = new URL(req.url).pathname
    if (path === "/") return new Response("<!doctype html><body>", { headers: { "content-type": "text/html" } })
    const file = files.get(path)
    if (!file) return new Response(null, { status: 404 })
    const n = (requests.get(path) ?? 0) + 1
    requests.set(path, n)
    if ((path === first && n === 1) || (path === second && n <= 2)) {
      return new Response("Temporary failure", { status: 503, headers: { "cache-control": "no-store" } })
    }
    return new Response(file, { headers: { "content-type": "text/javascript" } })
  },
})
try {
  await withPage(async page => {
    await page.goto(server.url.href)
    await page.eval(`import(${JSON.stringify(entry)}).then(m => { window.art = m })`)
    assert(!requests.has(first) && !requests.has(second), "First view eagerly loaded portraits")
    // Concurrent readers of the same failed pack share one retry.
    const pair = await page.eval(`Promise.all(["sable", "vesper"].map(async id => {
      await art.loadBeings([id])
      return art.beingSvg(id).includes("data:image/png;base64,")
    }))`)
    assert.deepEqual(pair, [true, true])
    assert.equal(requests.get(first), 2)
    // After a second failure, keep the available faces and allow the next open
    // to recover the missing pack without downloading the others again.
    const partial = await page.eval<string[]>(`art.loadAllBeings(["p1", "p2"]).then(list => list.map(s => s.id))`)
    assert(partial.includes("sable") && !partial.includes("bramble"))
    assert.equal(requests.get(second), 2)
    const recovered = await page.eval<string[]>(`art.loadAllBeings(["p1", "p2"]).then(list => list.map(s => s.id))`)
    assert(recovered.includes("sable") && recovered.includes("bramble"))
    assert.equal(requests.get(first), 2)
    assert.equal(requests.get(second), 3)
    await page.setNetwork("offline")
    await page.eval(`art.loadBeings(["druid"]).then(() => window.ready = true, () => window.ready = false); true`)
    await page.eval("new Promise(resolve => setTimeout(resolve, 600))")
    assert.equal(await page.eval("window.ready"), undefined, "Spent the retry while the device was offline")
    await page.setNetwork("online")
    await page.waitFor("window.ready === true", { label: "Portrait after reconnect" })
    console.log("Portrait recovery", { concurrentReaders: pair.length, sharedRetry: 1, available: partial.length, recovered: recovered.length, reconnected: true })
  })
} finally {
  server.stop(true)
}
