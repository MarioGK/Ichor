/** Only an exhausted public lookup may use local Firecrawl. Its links must earn citations. */
import assert from "node:assert/strict"
import { firecrawlSearch } from "../../src/god/firecrawl.ts"
import { searchPublic } from "../../src/god/plan-search.ts"
import type { Guarded } from "../../src/going.ts"

const primary = "https://www.bing.com/"
const doc = "https://developer.mozilla.org/en-US/docs/Web/API/AbortSignal/timeout_static"
const other = "https://standards.example.org/timeout"
const query = "AbortSignal timeout active time"
const request = { search: query, pages: [doc] }
const projects = [{ name: "Harbor", id: "harbor" }]
const blocked = new Set(["violet"])
const fetched: string[] = []
const requests: unknown[] = []
let behavior = "ok"
const api = Bun.serve({
  hostname: "127.0.0.1", port: 0, async fetch(req) {
    if (new URL(req.url).pathname !== "/v2/search" || req.method !== "POST") {
      requests.push("unexpected request")
      return new Response(null, { status: 405 })
    }
    requests.push(await req.json())
    if (behavior === "redirect") return Response.redirect(new URL("/other", req.url))
    if (behavior === "bad") return new Response("not JSON")
    if (behavior === "error") return Response.json({ success: false, data: { web: [{ url: other }] } })
    const web = [doc, "https://127.0.0.1/", "https://bad.internal/", "https://example.org/harbor", "https://example.org/violet",
      "http://example.org/", "https://example.org/?s=1", other, other].map(url => ({ url, description: "Made up index snippet" }))
    return Response.json({ success: true, data: { web: [null, ...web] }, padding: behavior === "big" ? "a".repeat(64000) : "" })
  },
})
const original = process.env.ICHOR_FIRECRAWL_PORT
process.env.ICHOR_FIRECRAWL_PORT = String(api.port)
try {
  let mode = "available"
  const get = async (url: string): Promise<Guarded> => {
    fetched.push(url)
    if (url.startsWith(primary)) throw new Error("Bing offline")
    if (url === doc && mode === "offline") return { why: "offline" }
    const body = url === doc && mode === "irrelevant" ? "site navigation" : "AbortSignal timeout uses active time."
    return { url, type: "text/plain", status: 200, body }
  }
  for (const search of ["violet canoe", "harbor docs", "secret phrase", "private_note", "token_data", "api_key_value", "ghp_abcdefghijklmnopq"]) {
    assert.deepEqual(await searchPublic({ ...request, search }, projects, { get, blocked }), [])
  }
  assert.deepEqual(fetched, [])
  assert.equal((await searchPublic(request, projects, { get, blocked }))[0]?.url, doc)
  assert.deepEqual(requests, [])
  console.log("Private terms reached neither provider. A useful primary page skipped Firecrawl even with Bing offline.")
  for (mode of ["offline", "irrelevant"]) {
    fetched.length = 0
    const results = await searchPublic(request, projects, { get, blocked })
    assert.deepEqual(results, [{ url: other, excerpt: "AbortSignal timeout uses active time." }])
    assert.deepEqual(fetched.slice(1), [doc, other])
    assert.deepEqual(requests.at(-1), { query, limit: 10, sources: ["web"] })
  }
  assert.equal(requests.length, 2)
  console.log("Failed and irrelevant pages triggered one keyword-only search each. Only a newly fetched public page was cited.")
  await searchPublic({ search: "Python asyncio wait_for cancellation", pages: [] }, projects, { get, blocked })
  assert.equal(requests.length, 3)
  assert.deepEqual(requests.at(-1), { query: "Python asyncio wait for cancellation", limit: 10, sources: ["web"] })
  for (behavior of ["redirect", "bad", "error", "big"]) {
    assert.deepEqual(await firecrawlSearch(query), [])
  }
  assert.equal(requests.length, 7)
  api.stop(true)
  assert.deepEqual(await searchPublic(request, projects, { get, blocked }), [])
  console.log("Redirects, invalid JSON, errors, oversized results and offline Firecrawl returned no unverified evidence.")
} finally {
  api.stop(true)
  if (original === undefined) delete process.env.ICHOR_FIRECRAWL_PORT
  else process.env.ICHOR_FIRECRAWL_PORT = original
}
