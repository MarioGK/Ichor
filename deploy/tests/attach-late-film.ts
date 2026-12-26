/** Standalone Bun regression. Run the real attachment queue and render the ready chip. */
import assert from "node:assert/strict"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { Media } from "../../src/types.ts"
import type { AttachFile } from "../../src/web/attach.ts"
import type { PreparedFilm } from "../../src/web/film-limits.ts"

const video: Media = {
  id: "original", name: "own.webm", type: "video/webm", kind: "video", size: 4, by: "me", at: 1,
}
const next: Media = { ...video, id: "next", name: "next.txt", type: "text/plain", kind: "text" }
const stills = Array.from({ length: 4 }, (_, at) => ({ id: "still-" + at, at }))
const saved = { ...video, film: { stills, missing: ["No speech"] } }
const empty = { ...video, film: { stills: [], missing: ["No pictures", "No speech"] } }
const other = { ...saved, id: "unrelated", film: { stills, words: "Other video" } }

const listeners = new Set<() => void>()
let media: Media[] = []
function publish(...docs: Media[]) {
  media = docs
  for (const listener of listeners) listener()
}

const uploads: string[] = []
const submissions: string[] = []
let aborts = 0
let succeedAt = 0
function sendFilm(id: string, film: PreparedFilm, signal: AbortSignal) {
  submissions.push(id + (film.silent ? ":fallback" : ":first"))
  if (submissions.length === succeedAt) return Promise.resolve(saved)
  return new Promise<Media>((_, reject) => {
    signal.addEventListener("abort", () => {
      aborts++
      reject(new DOMException("Aborted", "AbortError"))
    }, { once: true })
  })
}

// Intercept the two module boundaries before importing the pipeline, also on the old revision.
const unused = () => { throw new Error("Unexpected media or page operation") }
Bun.plugin({
  name: "controlled attachments",
  setup(build) {
    build.onLoad({ filter: /\/web\/live\.ts$/ }, () => ({
      loader: "object" as const,
      exports: {
        liveSnapshot: () => ({ media }),
        useOwner: unused, useAllTasks: unused, useLive: unused,
        onLive(listener: () => void) {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
        holds: new Set(), useProjectLogoId: unused, order: unused, useRole: unused,
      },
    }))
    build.onLoad({ filter: /\/web\/media-chunks\.ts$/ }, () => ({
      loader: "object" as const,
      exports: {
        getLoadedUpload: () => undefined,
        loadUpload: async () => ({
          send(file: File) {
            uploads.push(file.name)
            return { done: Promise.resolve(file.name === video.name ? video : next), stop: unused }
          },
        }),
        loadFilm: async () => ({
          prepareFilm: async () => ({
            stills: stills.map(({ at }) => ({ at, blob: new Blob(["jpeg"]) })),
            missing: [],
          }),
          sendFilm,
        }),
        loadPhoto: unused, getLoadedMark: unused, getLoadedPicture: unused, loadMark: unused, loadPicture: unused,
      },
    }))
  },
})

const { startAttach, attachActive } = await import("../../src/web/attach.ts")
const { Tray } = await import("../../src/web/tray.tsx")

// Advance only the actual scheduled callbacks. Yield one event-loop turn for Blob reads and promises.
const settle = () => new Promise<void>(resolve => setImmediate(resolve))
const timers = new Map<number, { ms: number; fire: () => void }>()
let serial = 0
const realTimers = { setTimeout, clearTimeout }
Object.assign(globalThis, {
  setTimeout(fire: () => void, ms: number) {
    timers.set(++serial, { ms, fire })
    return serial
  },
  clearTimeout(key: number) { timers.delete(key) },
})

async function expire(ms: number) {
  assert.deepEqual([...timers.values()].map(t => t.ms), [ms])
  const [key, timer] = [...timers][0]!
  timers.delete(key)
  timer.fire()
  await settle()
}

function enqueue(doc: Media) {
  const bytes = doc === video ? new Uint8Array([0x1a, 0x45, 0xdf, 0xa3]) : "next"
  const file = new File([bytes], doc.name, { type: doc.type })
  const item: AttachFile = { key: doc.id, name: doc.name, type: doc.type, size: file.size, ready: false, part: 0 }
  let patches = 0
  const stop = startAttach({
    chat: "one", target: {}, file, name: doc.name, speechEnabled: () => true,
    patch(change) { patches++; Object.assign(item, change) },
    onError(why) { assert.fail(why) },
  })
  return { item, stop, patches: () => patches }
}

function ready(item: AttachFile, quiet?: string) {
  assert.equal(item.ready, true)
  assert.equal(item.id, video.id)
  assert.equal(item.part, 1)
  assert.equal(item.error, undefined)
  const html = renderToStaticMarkup(createElement(Tray, {
    files: [item], onDrop: unused, onRetry: unused, onAttachMarked: unused,
  }))
  assert.match(html, /data-state="ready"/)
  assert.match(html, /own\.webm/)
  if (quiet !== "No stills or words") assert.doesNotMatch(html, /No stills or words/)
  assert.equal(item.quiet, quiet)
  if (quiet) assert.ok(html.includes(quiet), html)
  else assert.doesNotMatch(html, /tray-quiet/)
  if (item.preview) URL.revokeObjectURL(item.preview)
}

async function scenario(name: string, success = 0) {
  media = name === "already saved" ? [saved] : [video]
  uploads.length = submissions.length = aborts = 0
  succeedAt = success
  const first = enqueue(video)
  const second = enqueue(next)
  await settle()
  if (success !== 1) {
    assert.deepEqual(uploads, [video.name])
    await expire(35_000)
    assert.equal(aborts, 1)
    if (!success) {
      assert.equal(first.item.id, video.id)
      if (name === "unavailable") media = []
      await expire(10_000)
      assert.equal(aborts, 2)
    }
  }

  if (name === "late stills") {
    publish(other, video)
    await settle()
    publish(other, empty)
    await settle()
    publish(other, saved)
    await settle()
    ready(first.item, "No spoken words")
  } else if (name === "cancel" || name === "cancel before patch") {
    assert.equal(listeners.size, 1)
    assert.equal(first.item.ready, false)
    const before = first.patches()
    if (name === "cancel before patch") publish(saved)
    first.stop()
    await settle()
    assert.equal(listeners.size, 0)
    assert.equal(timers.size, 0)
    publish(saved)
    await settle()
    assert.equal(first.patches(), before)
    assert.equal(first.item.ready, false)
  } else if (success || name === "already saved") {
    ready(first.item, "No spoken words")
  } else {
    const docs = name === "missing" ? [empty] : name === "unavailable" ? [] : [video]
    publish(other, ...docs)
    await settle()
    assert.equal(listeners.size, 1)
    assert.equal(first.item.ready, false)
    assert.equal(second.item.ready, false)
    if (name === "at expiry") media = [saved] // Snapshot advanced before its notification.
    await expire(5_000)
    ready(first.item, name === "missing" ? "No stills or words" : name === "at expiry" ? "No spoken words" : undefined)
  }

  assert.deepEqual(uploads, [video.name, next.name])
  assert.deepEqual(submissions, success === 1 ? ["original:first"] : ["original:first", "original:fallback"])
  assert.equal(second.item.ready, true)
  assert.equal(second.item.id, next.id)
  assert.equal(attachActive(), false)
  assert.equal(listeners.size, 0)
  assert.equal(timers.size, 0)
  console.log(name, first.item.id, first.item.ready ? first.item.quiet ?? "ready" : "removed", "next ready")
}

try {
  for (const name of ["late stills", "already saved", "missing", "withheld", "unavailable", "at expiry", "cancel", "cancel before patch"]) {
    await scenario(name)
  }
  await scenario("normal success", 1)
  await scenario("fallback success", 2)
} finally {
  Object.assign(globalThis, realTimers)
}
