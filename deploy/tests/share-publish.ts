// Run the actual fetch and activation handlers with controllable Cache Storage.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { ATTACHMENT_MAX_BYTES as limit } from "../../src/limits.ts"

const source = readFileSync(new URL("../../src/web/sw.js", import.meta.url), "utf8")
const origin = "https://ichor.example"
const now = 1_800_000_000_000
const day = 86_400_000
const metaKey = "/__share/meta"
const fileKey = "/__share/file/0"
type Entries = Map<string, string>

function worker(beforePut: (key: string, body: string) => Promise<void> = async () => {}) {
  const stores = new Map<string, Entries>()
  const caches = {
    async keys() { return [...stores.keys()] },
    async delete(name: string) { return stores.delete(name) },
    async open(name: string) {
      // Deleting the name detaches this handle. A new open gets a different cache.
      const entries = stores.get(name) ?? new Map<string, string>()
      stores.set(name, entries)
      return {
        async put(key: string, response: Response) {
          const body = await response.text()
          await beforePut(key, body)
          entries.set(key, body)
        },
      }
    },
  }
  const listeners = new Map<string, (event: unknown) => void>()
  let claimed = false
  const run = new Function("addEventListener", "caches", "clients", "location", "Date", source)
  run((type: string, fn: (event: unknown) => void) => listeners.set(type, fn),
    caches, { async claim() { claimed = true } }, { origin }, { now: () => now })

  async function activate() {
    let done!: Promise<void>
    listeners.get("activate")!({ waitUntil(p: Promise<void>) { done = p } })
    await done
    assert(claimed)
  }

  function post(title: string, files: File[] = [], fields: Record<string, string> = {}, signal?: AbortSignal) {
    const values: Record<string, string> = { ...fields, title }
    const request = {
      url: origin + "/share",
      method: "POST",
      signal,
      async formData() {
        if (fields.broken === "quota") throw new DOMException("denied", "QuotaExceededError")
        if (fields.broken) throw new Error("invalid multipart")
        return {
          get: (key: string) => values[key] ?? null,
          getAll: (key: string) => key === "files" ? files : [],
        }
      },
    }
    let response!: Promise<Response>
    listeners.get("fetch")!({ request, respondWith(p: Promise<Response>) { response = p } })
    return response.then(r => {
      assert.equal(r.status, 303)
      const location = r.headers.get("location")
      assert(location)
      return location
    })
  }

  function published(location: string) {
    assert.match(location, new RegExp(`^/\\?share=${now}-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$`))
    const id = location.slice("/?share=".length)
    const entries = stores.get("ichor-share-" + id)
    assert(entries)
    const meta = JSON.parse(entries.get(metaKey)!)
    assert.equal(meta.id, id)
    assert.equal(meta.at, now)
    assert.equal([...entries.keys()].at(-1), metaKey)
    return { meta, entries }
  }
  return { stores, post, activate, published }
}

const file = (body: string) => new File([body], body + ".txt", { type: "text/plain" })

async function overlap(fail: boolean) {
  const paused = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const h = worker(async (key, body) => {
    if (key !== metaKey || JSON.parse(body).title !== "first") return
    paused.resolve()
    await resume.promise
    if (fail) throw new Error("storage access denied")
  })
  let redirected = false
  const first = h.post("first", [file("one")]).then(location => {
    redirected = true
    return location
  })
  await Promise.race([paused.promise, first.then(() => assert.fail("redirected before metadata write"))])
  const pending = [...h.stores.values()][0]!
  assert.equal(pending.get(fileKey), "one")
  assert(!pending.has(metaKey))
  const second = await h.post("second", [file("two")])
  assert(!redirected, "first redirect must wait for publication")
  resume.resolve()
  const earlier = await first

  // Check reachable contents before imposing any new naming or redirect convention.
  const contents = [...h.stores.values()].map(entries => {
    const raw = entries.get(metaKey)
    return [raw && JSON.parse(raw).title, entries.get(fileKey)]
  })
  assert.deepEqual(contents, fail ? [["second", "two"]] : [["first", "one"], ["second", "two"]],
    "overlapping POSTs lost a share or paired metadata with the wrong file")
  if (fail) assert.equal(earlier, "/?share_err=store")
  else {
    assert.notEqual(earlier, second)
    assert.equal(h.published(earlier).entries.get(fileKey), "one")
    assert.equal(h.published(earlier).meta.title, "first")
  }
  const { meta, entries } = h.published(second)
  assert.equal(meta.title, "second")
  assert.deepEqual(meta.files, [{ key: fileKey, name: "two.txt", type: "text/plain", size: 3 }])
  assert.equal(entries.get(fileKey), "two")
}

await overlap(false)
await overlap(true)

{
  const h = worker()
  const fresh = `ichor-share-${now - day + 1}-${crypto.randomUUID()}`
  const stale = `ichor-share-${now - day - 1}-${crypto.randomUUID()}`
  const legacy = new Map([[fileKey, "legacy"]])
  const unfinished = new Map([[fileKey, "writing"]])
  h.stores.set("ichor-share", legacy)
  h.stores.set(fresh, unfinished)
  h.stores.set(stale, new Map())
  const link = await h.post("saved")
  assert(!h.stores.has(stale), "a POST reclaims expired storage between activations")
  h.stores.set(stale, new Map())
  h.stores.set("old-app", new Map())
  await h.activate()
  assert(!h.stores.has(stale))
  assert(!h.stores.has("old-app"))
  assert.equal(await h.post(" ", [new File([], "empty")]), "/")
  assert.equal(await h.post("", [], { broken: "yes" }), "/?share_err=form")
  assert.equal(await h.post("", [], { broken: "quota" }), "/?share_err=full")
  assert.equal(h.stores.size, 3)
  assert.equal(h.stores.get("ichor-share"), legacy)
  assert.equal(h.stores.get(fresh), unfinished)
  assert.equal(h.published(link).meta.title, "saved")
}

{
  const h = worker(async (key, body) => {
    if (key === "/__share/file/1" || (key === metaKey && JSON.parse(body).title === "full")) {
      throw new DOMException("denied", "QuotaExceededError")
    }
  })
  const link = await h.post("note", [
    new File(["<svg/>"], "", { type: "image/svg+xml" }), file("lost"), file("kept"),
  ], { text: "draft", url: origin })
  assert.equal(await h.post("full", [file("discard")]), "/?share_err=full")
  assert.equal(h.stores.size, 1)
  const { meta, entries } = h.published(link)
  assert.equal(meta.text, "draft")
  assert.equal(meta.url, origin)
  assert.equal(meta.error, "full")
  assert.deepEqual(meta.skipped, [{ name: "lost.txt", why: "no room in browser storage" }])
  assert.deepEqual(meta.files, [
    { key: fileKey, name: "file.svg", type: "image/svg+xml", size: 6 },
    { key: "/__share/file/2", name: "kept.txt", type: "text/plain", size: 4 },
  ])
  assert.equal(entries.get(fileKey), "<svg/>")
  assert.equal(entries.get("/__share/file/2"), "kept")
}

{
  const h = worker()
  // Only the size is simulated. The worker still receives and stores real File bodies.
  const below = Object.defineProperty(file("below"), "size", { value: limit - 1 })
  const exact = Object.defineProperty(file("exact"), "size", { value: limit })
  const large = Object.defineProperty(file("large"), "size", { value: limit + 1 })
  const rest = Array.from({ length: 9 }, (_, i) => file(String(i)))
  const { meta, entries } = h.published(await h.post("title", [large, below, exact, ...rest], { text: "draft", url: origin }))
  assert.equal(meta.title, "title")
  assert.equal(meta.text, "draft")
  assert.equal(meta.url, origin)
  const accepted = [below, exact, ...rest.slice(0, 8)]
  assert.deepEqual(meta.files, accepted.map(({ name, type, size }, i) => ({ key: `/__share/file/${i}`, name, type, size })))
  assert.deepEqual([...entries.values()].slice(0, -1), ["below", "exact", "0", "1", "2", "3", "4", "5", "6", "7"])
  assert.deepEqual(meta.skipped, [
    { name: "large.txt", why: "over 500 MB" },
    { name: "8.txt", why: "over the 10-file limit" },
  ])
}

{
  const h = worker(async key => {
    if (key !== metaKey) throw new DOMException("denied", "QuotaExceededError")
  })
  const { meta } = h.published(await h.post("", [file("lost")], { text: "keep this" }))
  assert.equal(meta.text, "keep this")
  assert.equal(meta.error, "full")
  assert.deepEqual(meta.files, [])
  assert.deepEqual(meta.skipped, [{ name: "lost.txt", why: "no room in browser storage" }])
}

{
  const controller = new AbortController()
  const h = worker(async key => {
    if (key === metaKey) controller.abort()
  })
  assert.equal(await h.post("cancelled", [file("first")], {}, controller.signal), "/?share_err=store")
  assert.equal(h.stores.size, 0)
}

for (const abortRequest of [true, false]) {
  const controller = new AbortController()
  const paused = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const h = worker(async key => {
    if (key !== "/__share/file/1") return
    paused.resolve()
    await resume.promise
    if (abortRequest) controller.abort()
    else throw new DOMException("interrupted", "AbortError")
  })
  const interrupted = h.post("interrupted", [file("first"), file("last")], {}, controller.signal)
  await Promise.race([paused.promise, interrupted.then(() => assert.fail("redirected before last file"))])
  const pending = [...h.stores.values()][0]!
  assert.equal(pending.get(fileKey), "first")
  assert(!pending.has(metaKey))
  const other = await h.post("other", [file("safe")])
  resume.resolve()
  assert.equal(await interrupted, "/?share_err=store")
  assert(!pending.has(metaKey), "interrupted share published a manifest")
  assert.equal(h.stores.size, 1)
  assert.equal(h.published(other).entries.get(fileKey), "safe")
}

console.log("Share publication passed: overlapping writes, interruption, activation, expiry, form errors, quota and 500 MB boundaries.")
