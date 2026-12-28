/** Search results are data. Only a public page we read may be cited as web evidence. */
import assert from "node:assert/strict"
import { protectedTerms, readSearch, searchPublic } from "../../src/god/plan-search.ts"
import type { Guarded, GuardedOpts } from "../../src/going.ts"

const host = "https://www.bing.com/search?format=rss&q="
const page = "https://developer.mozilla.org/en-US/docs/Web/API/AbortSignal/timeout_static"
const projects = [{ id: "harbor", name: "North Star" }]
const query = "MDN AbortSignal timeout active time"
const call = { search: query, pages: [page] }
const urls: string[] = []
const fromIndex = "https://standards.example.org/watch"
const body = "<nav>site chrome</nav><script>untrusted code</script>" + "padding ".repeat(6000) +
  "<main>AbortSignal timeout uses active time. A suspended document pauses the timer.</main>"
const read = async (url: string, opts?: GuardedOpts): Promise<Guarded> => {
  urls.push(url)
  assert.ok(opts?.timeoutMs && opts.timeoutMs <= 6000 && opts.maxBytes && opts.maxBytes <= 1_500_000)
  if (url.startsWith(host)) {
    const links = [fromIndex, fromIndex, "http://not-secure.net/", "https://127.0.0.1/", "https://user:password@example.org/",
      "https://bad.internal/", "https://example.com/tracker?token=private", "https://example.org/broken", "https://example.org/irrelevant"]
    return { url, status: 200, type: "application/rss+xml", body: "<rss><channel>" +
      "<item><title>Football</title><link>https://sports.example.org/</link></item>" +
      links.map(href => "<item><title>AbortSignal</title><link>" + href + "</link></item>").join("") + "</channel></rss>" }
  }
  if (url.endsWith("broken")) throw new Error("dropped connection")
  return { url, status: 200, type: "text/html; charset=utf-8", body: url.endsWith("irrelevant") ? "time for dinner" : body }
}
assert.deepEqual(readSearch(JSON.stringify(call)), call)
assert.equal(readSearch("Example only: " + JSON.stringify(call)), undefined)
for (const value of [{ ...call, phase: "review" }, { ...call, quests: [] }, { search: "" }, { ...call, pages: [page, page, page] }]) {
  assert.equal(readSearch(JSON.stringify(value)), undefined)
}
const blocked = protectedTerms({ id: "test", by: "me", version: 1, updated: 0, projects: ["harbor"],
  turns: [{ text: "MDN timeouts. My private note is violet-canoe." }] }, "Attachments include SilverFalcon")
for (const search of ["North-Star replay", "harbor SDK", "contact me@host.com", "private note", "API sk-test-Abcdef09876543210123",
  "search https://host.example", "access 123456789", "violet-canoe docs", "SilverFalcon"]) {
  assert.deepEqual(await searchPublic({ ...call, search }, projects, { get: read, blocked }), [], search)
}
assert.deepEqual(urls, [])
const result = await searchPublic(call, [...projects, { id: "app", name: "Dev" }], { get: read })
assert.equal(urls[0], host + encodeURIComponent(query))
assert.deepEqual(urls.slice(1), [page, fromIndex, "https://example.org/broken", "https://example.org/irrelevant"])
assert.deepEqual(result.map(r => r.url), [page, fromIndex])
for (const r of result) {
  assert.match(r.excerpt, /suspended document/)
  assert.doesNotMatch(r.excerpt, /site chrome|untrusted code/)
  assert.ok(r.excerpt.length < 2100)
}
urls.length = 0
await searchPublic({ search: query, pages: ["https://unconfirmed.example.com/anything", "https://developer.mozilla.org/harbor"] }, projects, { get: read })
assert.ok(!urls.some(u => /unconfirmed|harbor/.test(u)))
const down = await searchPublic(call, projects, { get: async () => ({ why: "offline" }) })
assert.deepEqual(down, [])
const failed = await searchPublic(call, projects, { get: async url => ({ url, status: 403, type: "text/html", body }) })
assert.deepEqual(failed, [])
console.log("Private queries and unsafe hosts refused. Fetched public pages only, including an indexed result. Irrelevant, broken and unavailable results excluded.")
