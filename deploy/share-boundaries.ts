// Browser scenarios for ICHOR_PAGE=1 bun deploy/tests/share-files.ts.
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { open, unlink } from "node:fs/promises"
import { join } from "node:path"
import type { Media, Message } from "../src/types.ts"
import type { IchorServer, Page } from "./page-kit.ts"
import { submit } from "./share-reload.ts"

const limit = 524288000
const field = 'document.querySelector(".say textarea")'
const chat = 'location.pathname === "/lantern/chat" && !!' + field
const typed = "Keep my original draft"

export async function shareShots(page: Page, shots: string, state: string) {
  for (const [width, height] of [[360, 740], [390, 844], [1440, 900]] as const) {
    const touch = width < 500
    await page.setViewport({ width, height, touch, mobile: touch, scale: touch ? 2 : 1 })
    await page.eval("new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))")
    assert.ok(await page.eval(`document.documentElement.scrollWidth <= innerWidth + 1 &&
      [...document.querySelectorAll(".gt-share, .gt-share-preview, .gt-share-skip, .gt-share-err")]
        .every(el => el.scrollWidth <= el.clientWidth + 1) &&
      [...document.querySelectorAll(".gt-share button, .say .send")].every(el =>
        !el.getClientRects().length || el.getBoundingClientRect().height >= 44)`), state + " layout at " + width)
    const path = join(shots, `share-${state}-${width}.png`)
    await page.shot(path)
    console.log(path)
  }
}

export async function prepareDraft(page: Page, server: IchorServer) {
  await page.goto(server.url + "/lantern/chat")
  await page.waitFor(chat + ' && !!navigator.serviceWorker.controller && !document.querySelector(".tray li")')
  await page.eval(`(() => {
    const field = ${field}
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(field, "${typed}")
    field.dispatchEvent(new Event("input", {bubbles:true}))
  })()`)
  const ids = () => server.ts.docs<Message>("message").filter(m => m.from === "you").map(m => m.id).sort()
  const before = ids()
  return async (draft = typed) => {
    await page.waitFor(`${chat} && ${field}.value === ${JSON.stringify(draft)}`, { label: "preserved draft" })
    assert.ok(await page.eval('!document.querySelector(".outbox li") && !localStorage.getItem("ichor.outbox")'))
    assert.deepEqual(ids(), before, "Share posted before Send")
  }
}

// Write a different marker in every MiB so a repeated or reordered part fails the digest.
async function fixture(path: string, size: number) {
  const file = await open(path, "wx")
  const hash = createHash("sha256")
  try {
    const block = Buffer.alloc(1024 * 1024, 0xa5)
    for (let at = 0; at < size; at += block.length) {
      block.writeUInt32LE(at)
      const part = block.subarray(0, size - at)
      const { bytesWritten } = await file.write(part, 0, part.length, at)
      assert.equal(bytesWritten, part.length)
      hash.update(part)
    }
    return hash.digest("hex")
  } finally { await file.close() }
}

async function postFile(page: Page, server: IchorServer, size: number, name: string) {
  const path = join(server.home, name)
  const digest = await fixture(path, size)
  try {
    await page.eval(`(() => {
      const form = document.createElement("form")
      form.hidden = true
      form.action = "/share"
      form.method = "POST"
      form.enctype = "multipart/form-data"
      const input = document.createElement("input")
      input.type = "file"
      input.name = "files"
      input.id = "shared-file"
      const text = document.createElement("input")
      text.name = "text"
      text.value = "Review ${size}"
      form.append(input, text)
      document.body.append(form)
    })()`)
    await page.chooseFiles("#shared-file", [path])
    assert.equal(await page.eval('document.querySelector("#shared-file").files[0].size'), size)
    await submit(page, server.url, `(() => {
      const worker = navigator.serviceWorker.controller
      document.querySelector("#shared-file").form.requestSubmit()
      return {script:worker.scriptURL, state:worker.state}
    })()`, size, 120_000)
    await page.waitFor('!!document.querySelector(".gt-share")', { timeout: 90_000, label: name })
    return digest
  } finally { await unlink(path) }
}

// Lose only the first successful part reply. All bytes and the status probe go to real Ichor.
const interrupt = `(() => {
  const open = XMLHttpRequest.prototype.open
  const trace = window.shareTrace = {}
  const request = window.fetch
  window.fetch = async function(url, options) {
    const response = await request.call(window, url, options)
    if (trace.path && url === trace.path && options?.method === "GET") {
      trace.confirmed = (await response.clone().json()).at
      window.fetch = request
    }
    return response
  }
  XMLHttpRequest.prototype.open = function(method, url, ...args) {
    open.call(this, method, url, ...args)
    if (method !== "PUT" || !url.startsWith("/media/up/")) return
    if (trace.at) {
      trace.next = url
      XMLHttpRequest.prototype.open = open
      return
    }
    this.addEventListener("load", event => {
      if (this.status !== 200) return
      event.stopImmediatePropagation()
      trace.at = JSON.parse(this.responseText).at
      trace.path = url.split("?")[0]
      this.dispatchEvent(new ProgressEvent("error"))
    }, {once:true})
  }
})()`

export async function exerciseBoundaries(page: Page, server: IchorServer, shots: string) {
  console.log("Chromium emulation only. Physical phones, iPhone Safari and the system share menu were not tested.")
  for (const size of [limit + 1, limit - 1, limit]) {
    const unsent = await prepareDraft(page, server)
    const name = `archive-${"project-".repeat(9)}${size}.bin`
    const digest = await postFile(page, server, size, name)
    const cleaned = () => page.waitFor(`caches.keys().then(keys => !keys.some(k => k.startsWith("ichor-share-")))`,
      { label: "share cache released" })
    await unsent()
    assert.ok(await page.eval('!document.querySelector(".tray li")'))
    if (size > limit) {
      const skip = await page.eval<string>('document.querySelector(".gt-share-skip")?.innerText || ""')
      assert.ok(skip.includes(name) && skip.includes("500 MB"), skip)
      assert.ok(await page.eval('!document.querySelector(".gt-share-file")'))
      await shareShots(page, shots, "rejected")
      await page.eval('document.querySelector(".gt-share-foot button").click()')
      await page.waitFor('!document.querySelector(".gt-share")')
      await unsent()
      await cleaned()
      console.log("Rejected", skip)
      continue
    }
    const offered = `document.querySelector(".gt-share-name")?.title === "${name}"`
    assert.ok(await page.eval(offered))
    if (size === limit) {
      await page.reload()
      await page.waitFor(offered, { timeout: 90_000, label: "pending share after reload" })
      await unsent()
    }
    await page.setViewport({ width: 390, height: 844, mobile: true, touch: true })
    await page.eval(interrupt)
    const point = await page.eval<[number, number]>(`(() => {
      const rows = [...document.querySelectorAll(".gt-share-row")]
      if (!rows.some(b => b.innerText.includes("Harbor"))) throw Error("Missing second destination")
      const r = rows.find(b => b.innerText.includes("Lantern")).getBoundingClientRect()
      return [r.x + r.width / 2, r.y + r.height / 2]
    })()`)
    await page.tap(point)
    const draft = typed + "\n\nReview " + size
    await page.waitFor("window.shareTrace.at > 0", { timeout: 30_000, label: "interrupted part" })
    await unsent(draft)
    await page.waitFor(`!!document.querySelector('.tray li[data-state="ready"]')`, { timeout: 240_000, interval: 250, label: "resumed " + name })
    assert.ok(await page.eval(`shareTrace.confirmed === shareTrace.at && shareTrace.next === shareTrace.path + "?at=" + shareTrace.at`))
    assert.ok(await page.eval('!document.querySelector(".gt-share") && document.querySelectorAll(".tray li").length === 1'))
    await cleaned()
    const id = await page.eval<string>('document.querySelector(".tray li").dataset.mediaId')
    const media = server.ts.get<Media>("media", id)
    assert.equal(media?.size, size)
    assert.equal(media?.name, name)
    assert.equal(media?.project, "p-lantern")
    await shareShots(page, shots, "draft-" + size)
    await unsent(draft)
    await page.eval('document.querySelector(".say .send").click()')
    await page.waitFor(`!document.querySelector(".tray li, .outbox li") && !localStorage.getItem("ichor.outbox") &&
      document.body.innerText.includes("Review ${size}") && !!document.querySelector('[data-media-id="${id}"]')`,
      { timeout: 30_000, label: "sent message and attachment in chat" })
    const sent = server.ts.docs<Message>("message").filter(m => m.from === "you" && m.text === draft)
    assert.equal(sent.length, 1)
    assert.equal(sent[0]?.project, "p-lantern")
    assert.deepEqual(sent[0]?.media, [id])
    const stored = await fetch(server.ts.url + "/buckets/ichor_media/objects/" + encodeURIComponent(id), { method: "HEAD" })
    assert.equal(stored.status, 200)
    assert.equal(stored.headers.get("content-length"), String(size))
    assert.equal(stored.headers.get("x-terrascale-sha256"), digest)
    console.log("Confirmed", name, size, digest, await page.eval("shareTrace"))
  }
}
