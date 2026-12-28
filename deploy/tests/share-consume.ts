/** Run with Bun. No DOM or service worker needed: control exactly when each cache operation completes. */
import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import { readerKey } from "../../src/web/reply-draft.ts"
import type { Pending } from "../../src/web/share-pending.ts"

const web = import.meta.dir + "/../../src/web/"
const legacy = "ichor-share", meta = "/__share/meta", file = "/__share/file/0"
const at = Date.now()
const id = (n: number) => `${at}-00000000-0000-4000-8000-${String(n).padStart(12, "0")}`
const name = (n: number) => legacy + "-" + id(n)
type Entry = string | (() => Promise<Blob>)
const stores = new Map<string, Map<string, Entry>>()
function create(key: string) {
  const entries = new Map<string, Entry>()
  stores.set(key, entries)
  return entries
}
function publish(n: number, extra = {}) {
  const entries = create(name(n))
  entries.set(meta, JSON.stringify({ id: id(n), at, text: "note " + n, ...extra }))
  return entries
}
let beforeDelete = async (_key: string) => {}
let beforeRead = async (_path: string, _key: string) => {}
const storage = {
  keys: async () => [...stores.keys()],
  has: async (key: string) => stores.has(key),
  delete: async (key: string) => { await beforeDelete(key); return stores.delete(key) },
  open: async (key: string) => {
    const entries = stores.get(key) ?? create(key)
    return {
      async match(path: string) {
        const data = entries.get(path)
        await beforeRead(path, key)
        if (typeof data === "function") return { ok: true, blob: data }
        return data === undefined ? undefined : new Response(data)
      },
      keys: async () => [...entries.keys()].map(path => new Request("https://app.test" + path)),
      delete: async (path: string | Request) => entries.delete(typeof path === "string" ? path : new URL(path.url).pathname),
    }
  },
}
const page = { href: "https://app.test/?share_err=worker" }
const replaceState = (_state: unknown, _title: string, url: string) => { page.href = new URL(url, page.href).href }
Object.assign(globalThis, { caches: storage, location: page, history: { replaceState } })

// Exercise the original private reader on the baseline, before importing anything added by the fix.
const ts = new Bun.Transpiler({ loader: "ts" })
const writing = create(legacy)
writing.set(file, "still writing")
function intact() {
  assert.equal(stores.get(legacy)?.get(file), "still writing", "reader destroyed a file before publication")
}
const modulePath = web + "share-pending.ts"
if (!existsSync(modulePath)) {
  const gate = readFileSync(web + "game/gate.tsx", "utf8")
  const old = gate.slice(gate.indexOf("const SHARE_CACHE"), gate.indexOf("const revoke ="))
  const run = new Function("caches", "accept", ts.transformSync(old + "\naccept(readPending())"))
  await new Promise(resolve => run(storage, resolve))
  intact()
  throw new Error("Expected the baseline reader to delete the unfinished cache")
}

const { shareReader } = await import(modulePath) as typeof import("../../src/web/share-pending.ts")
page.href = "https://app.test/last/chat"
const displays: Pending[] = []
let shown: Pending | undefined
const reader = shareReader(p => {
  shown = p
  if (p) displays.push(p)
})
function current(): Pending {
  assert.ok(shown)
  return shown
}
async function dismiss() {
  const p = current()
  assert.ok(reader.begin(p))
  await reader.finish(p, true)
}
Reflect.deleteProperty(globalThis, "caches")
await reader.check()
assert.equal(current().error, "Ichor could not receive the share. Open Ichor and share again, or attach the files with the clip.")
assert.equal(current().files.length, 0)
assert.equal(current().text, "")
await dismiss()
assert.equal(shown, undefined)
Object.assign(globalThis, { caches: storage })
await reader.check()
intact()
writing.set(meta, JSON.stringify({ at, files: [{ key: file, name: "legacy.txt" }] }))
await reader.check()
assert.equal(await current().files[0]?.file.text(), "still writing")
const replacement = create(legacy)
replacement.set(meta, JSON.stringify({ at, text: "replacement" }))
await dismiss()
assert.ok(replacement.has(meta))
await reader.check()
assert.equal(current().text, "replacement")
await dismiss()
assert.ok(!replacement.has(meta))
stores.clear()

// Pause after observing no metadata. A focus while that lookup is pending must cause one more pass.
const a = create(name(1))
a.set(file, "<svg onload='throw 1'></svg>")
const started = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>()
beforeRead = async path => {
  if (path === meta) { started.resolve(); await resume.promise }
}
const reading = reader.check()
await started.promise
await reader.check()
await reader.check()
a.set(meta, JSON.stringify({
  id: id(1), at, text: "keep me", error: "full",
  files: [{ key: file, name: "a.svg" }, { key: file, name: "duplicate.svg" }, { key: "/__share/file/1", name: "lost.docx" }],
  skipped: [{ name: "big.zip", why: "over 50 MB" }],
}))
resume.resolve()
await reading
beforeRead = async () => {}
assert.equal(current().id, id(1), "missed the focus queued during publication")
await reader.check()
assert.equal(displays.filter(p => p.id === id(1)).length, 1)
const first = current()
assert.equal(first.text, "keep me")
assert.deepEqual(first.files.map(f => [f.file.name, f.preview]), [["a.svg", undefined]])
assert.deepEqual(first.skipped.map(s => s.name), ["big.zip", "lost.docx"])
assert.match(first.error!, /full/)
assert.ok(reader.begin(first))
assert.ok(!reader.begin(first))
await reader.finish(first, false)
assert.equal(current(), first)
assert.ok(stores.has(name(1)))

const deleting = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
beforeDelete = async key => {
  assert.equal(key, name(1))
  deleting.resolve()
  await release.promise
}
const cancel = dismiss()
await deleting.promise
publish(2)
await reader.check()
release.resolve()
await cancel
beforeDelete = async () => {}
assert.equal(current().id, id(2))
assert.ok(stores.has(name(2)) && !stores.has(name(1)))
assert.ok(!reader.begin(first))
publish(3)
await reader.check()
assert.equal(current().id, id(3))
assert.ok(stores.has(name(2)))
page.href = "https://app.test/?other=yes&share=" + id(2) + "#here"
await reader.check()
assert.equal(current().id, id(2))
assert.equal(page.href, "https://app.test/?other=yes#here")
await reader.check()
assert.equal(current().id, id(2))
await dismiss()

create(name(4)).set(meta, "{")
publish(5, { at: at - 86_400_001 })
publish(6, { id: id(7) })
for (const bad of [id(4), id(6), id(8), "../bad", id(2) + "-extra"]) {
  page.href = "https://app.test/?share=" + bad
  await reader.check()
  assert.match(current().error!, /clip/)
  assert.equal(current().text, "")
  await dismiss()
}
await reader.check()
assert.equal(current().id, id(3))
assert.ok(stores.has(name(4)) && stores.has(name(6)) && !stores.has(name(5)))
reader.stop()

// Unmount during an explicit read. The next mount still gets the landing, even after routing.
page.href = "https://app.test/?share=" + id(3)
const abandoned = shareReader(() => assert.fail("stale display"))
const late = abandoned.check()
abandoned.stop()
page.href = "https://app.test/last/chat"
await late
publish(9)
const fresh = shareReader(p => { shown = p })
await fresh.check()
assert.equal(current().id, id(3))
fresh.stop()

// A read started before the pick cannot re-open the consumed share when it completes.
const racing = shareReader(p => { shown = p })
await racing.check()
const picked = current()
assert.equal(picked.id, id(9))
const waiting = Promise.withResolvers<void>(), continueRead = Promise.withResolvers<void>()
beforeRead = async (_, key) => {
  if (key === name(9)) { waiting.resolve(); await continueRead.promise }
}
const scan = racing.check()
await waiting.promise
assert.ok(racing.begin(picked))
await racing.finish(picked, true)
continueRead.resolve()
await scan
assert.equal(current().id, id(3))
assert.ok(!stores.has(name(9)))
racing.stop()

// Simulate the reported size on a small real Blob, without allocating hundreds of MiB.
stores.clear()
const limit = 524288000
const pathFor = (i: number) => "/__share/file/" + i
const slices: number[][] = []
function sized(size: number) {
  const blob = new Blob(["payload"])
  const slice = blob.slice.bind(blob)
  return Object.defineProperties(blob, {
    size: { value: size },
    slice: { value(start: number, end: number) {
      slices.push([start, end])
      return slice(start, end)
    } },
  })
}
const entries = publish(10, { text: "shared note", files: [
  { key: file, name: "declared.zip", size: limit + 1 },
  { key: pathFor(1), name: "below.zip", size: limit - 1 },
  { key: pathFor(2), name: "exact.zip", size: limit },
  { key: pathFor(3), name: "actual.zip" },
  { key: pathFor(4), name: "truncated.txt", size: 8 },
  { key: pathFor(5), name: "local.zip" },
  { key: pathFor(6), name: "legacy-limit.zip" },
  { key: pathFor(7), name: "underreported.zip", size: 7 },
] })
const reads: string[] = []
beforeRead = async path => { reads.push(path) }
entries.set(file, "unread")
entries.set(pathFor(1), async () => sized(limit - 1))
entries.set(pathFor(2), async () => sized(limit))
entries.set(pathFor(3), async () => sized(limit + 1))
entries.set(pathFor(4), "short")
const noSpace = new DOMException("Quota exceeded", "QuotaExceededError")
entries.set(pathFor(5), async () => { throw noSpace })
entries.set(pathFor(6), async () => sized(limit))
entries.set(pathFor(7), async () => sized(limit + 1))
const recovering = shareReader(p => { shown = p })
await recovering.check()
const partial = current()
assert.equal(partial.id, id(10))
assert.equal(partial.text, "shared note")
assert.ok(!reads.includes(file), "a declared oversize body was requested")
assert.deepEqual(slices, [[0, 4096], [0, 4096], [0, 4096]])
assert.deepEqual(partial.files.map(f => f.file.name), ["below.zip", "exact.zip", "legacy-limit.zip"])
assert.deepEqual(partial.skipped.map(s => [s.name, s.why]), [
  ["declared.zip", "over 500 MB"], ["actual.zip", "over 500 MB"],
  ["truncated.txt", "could not be read"], ["local.zip", "no room in browser storage"],
  ["underreported.zip", "over 500 MB"],
])
assert.match(partial.error!, /full.*part of the share.*Free up space.*clip/)
assert.ok(recovering.begin(partial))
await recovering.finish(partial, false)
assert.equal(current(), partial)
recovering.stop()
assert.equal(stores.get(name(10)), entries)

// A reload after a failed choice can read the previously unavailable file.
entries.set(pathFor(5), "available again")
page.href = "https://app.test/?share=" + id(10)
beforeRead = async path => { if (path === meta) throw noSpace }
const interrupted = shareReader(p => { shown = p })
await interrupted.check()
assert.match(current().error!, /full.*Free up space.*clip/)
assert.equal(current().files.length, 0)
interrupted.stop()
assert.equal(stores.get(name(10)), entries)
beforeRead = async () => {}
const reload = shareReader(p => { shown = p })
await reload.check()
assert.equal(current().id, id(10))
assert.equal(await current().files.find(f => f.file.name === "local.zip")?.file.text(), "available again")
reload.stop()

const empty = publish(11, { text: "", files: [{ key: file, name: "only.zip" }] })
empty.set(file, async () => { throw noSpace })
const failed = shareReader(p => { shown = p })
await failed.check()
assert.equal(current().id, id(11))
assert.equal(current().files.length, 0)
assert.equal(current().text, "")
assert.match(current().error!, /full.*share is unavailable.*Free up space.*clip/)
assert.ok(stores.has(name(11)))
failed.stop()

// Run the actual fill and change functions with a controlled tray. Completing both uploads synchronously
// would invoke the registered send if fill forgot to clear queued before take.
const composer = readFileSync(web + "composer.tsx", "utf8")
function body(start: string) {
  const i = composer.indexOf(start)
  assert.ok(i >= 0)
  return composer.slice(i, composer.indexOf("\n}", i) + 2)
}
const source = body("function change(chat:") + "\n" + body("function fill(chat:")
const draft = { text: "unsent", re: { id: "reply" }, files: [{ name: "old", ready: false }], queued: true }
const keyFor = (chat: string) => readerKey(chat, "member")
const ownerKey = readerKey("chat", "owner")
const ownerDraft = { ...draft, text: "owner's draft" }
const boxes = new Map([[keyFor("chat"), draft], [ownerKey, ownerDraft]])
const box = (chat: string) => boxes.get(keyFor(chat))!
let sent = 0
const sends = new Map([[keyFor("chat"), () => sent++]])
const runFill = new Function("readerKey", "boxes", "box", "sends", "listeners", "unloading", "files", "text",
  ts.transformSync(source + `
    function take(chat, target, files) {
      change(chat, { files: [...box(chat).files, ...files].map(f => ({ name: f.name, ready: true })) })
    }
    fill("chat", {}, { files, text })
  `))
runFill(keyFor, boxes, box, sends, [], true, [first.files[0]!.file])
assert.equal(sent, 0)
assert.equal(boxes.get(ownerKey), ownerDraft)
assert.deepEqual(box("chat"), { ...draft, queued: false, files: [{ name: "old", ready: true }, { name: "a.svg", ready: true }] })
boxes.set(keyFor("chat"), draft)
runFill(keyFor, boxes, box, sends, [], true, partial.files.map(f => f.file), partial.text)
assert.equal(sent, 0)
assert.equal(box("chat").text, "unsent\n\nshared note")
assert.equal(box("chat").queued, false)
assert.deepEqual(box("chat").files.map(f => f.name), ["old", "below.zip", "exact.zip", "legacy-limit.zip"])
assert.equal(boxes.get(ownerKey), ownerDraft)
console.log("Unpublished files survived, late cleanup preserved the next share, landing errors survived routing and the draft stayed unsent.")
