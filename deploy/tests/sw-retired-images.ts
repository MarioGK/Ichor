// Immutable HTTP cache entries can outlive both a deployment and Cache Storage cleanup.
import assert from "node:assert/strict"
import { serviceWorkerSource } from "../../src/recovery-style.ts"

const origin = "https://ichor.example"
const listeners = new Map<string, (event: unknown) => void>()
const run = new Function("addEventListener", "location", "fetch", serviceWorkerSource())
run((type: string, fn: (event: unknown) => void) => listeners.set(type, fn), { origin }, () => Promise.resolve(new Response("cached")))

async function request(path: string, method = "GET", mode = "cors") {
  let result: Response | Promise<Response> | undefined
  listeners.get("fetch")!({
    request: { url: new URL(path, origin).href, method, mode },
    respondWith(value: Response | Promise<Response>) { result = value },
  })
  return result
}

for (const [ext, names] of [["webp", ["realm", "weather"]], ["png", ["party", "companions"]]] as const) {
  for (const name of names) {
    const path = `/${name}-v1.${ext}`
    for (const answer of [await request(path), await request(path, "HEAD"), await request(path + "?v=1", "GET", "navigate")]) {
      assert.ok(answer, path)
      assert.equal(answer.status, 404, path)
      assert.equal(answer.headers.get("cache-control"), "no-store")
    }
    assert.equal(await request("/folder" + path), undefined)
    assert.equal(await request("https://other.example" + path), undefined)
    assert.equal(await request(path, "POST"), undefined)
  }
}
for (const path of ["/app-192.png", "/logo/workspace/hash", "/other-v1.png", "/other-v1.webp"]) {
  assert.equal(await request(path), undefined)
}
console.log("Four retired image routes bypass stale HTTP cache. Current images and unrelated requests pass through.")
