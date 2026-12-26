// Opt-in via ICHOR_PAGE=1 bun deploy/tests/share-files.ts. The server fallback
// is reproducible. We don't know which handler answered the historical miss.
import assert from "node:assert/strict"
import { Database } from "bun:sqlite"
import { join } from "node:path"
import type { IchorServer, Page } from "./page-kit.ts"

export const shareDestination = /^\?share=\d{13}-[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/
const wordType = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
const svg = (round: number) => `<svg data-round="${round}" xmlns="http://www.w3.org/2000/svg" id="hostile-share" onload="top.__shareXss=true"><script>top.__shareXss=true</script></svg>`
const recovery = "Ichor could not receive the share. Open Ichor and share again, or attach the files with the clip."
const sheet = '.gt-share[role="dialog"][aria-labelledby="share-title"]'
const chat = 'location.pathname === "/lantern/chat" && !!document.querySelector(".say textarea")'
const safe = `!window.__shareXss && !document.querySelector('#hostile-share, .gt-share-file :is(img,iframe,object,embed,script,svg:not(.icon)), .tray :is(img,iframe,object,embed,script,svg:not(.icon))')`

function word(bytes: string, name: string) {
  return `new File([Uint8Array.from(atob("${bytes}"), c => c.charCodeAt(0))], "${name}", {type: "${wordType}"})`
}

function form(bytes: string, round: number) {
  return `(() => {
    const form = document.createElement("form")
    form.action = "/share"
    form.method = "POST"
    form.enctype = "multipart/form-data"
    const input = document.createElement("input")
    input.type = "file"
    input.name = "files"
    input.multiple = true
    const data = new DataTransfer()
    data.items.add(${word(bytes, "brief.docx")})
    data.items.add(new File([${JSON.stringify(svg(round))}], "diagram.svg", {type:"image/svg+xml"}))
    input.files = data.files
    form.append(input)
    document.body.append(form)
    const controller = navigator.serviceWorker.controller
    const state = {script: controller?.scriptURL ?? null, state: controller?.state ?? null}
    form.requestSubmit()
    return state
  })()`
}

// Observe the document redirect before startup routing or the reader can replace the URL.
async function submit(page: Page, origin: string, expression: string, round: number) {
  const trace: {
    round: number; controller?: { script: string | null; state: string | null }
    post?: string; contentType?: string; status?: number; worker?: boolean; get?: string; landed?: string
  } = { round }
  const client = (page as any).cdpClient
  const event = "Network.requestWillBeSent"
  const listeners = client.listeners.get(event) ?? new Set()
  let postId: string | undefined
  const observe = ({ type, requestId, request, redirectResponse }: any) => {
    if (type !== "Document") return
    if (request.method === "POST" && request.url === origin + "/share") {
      postId = requestId
      trace.post = request.url
      trace.contentType = request.headers["Content-Type"] ?? request.headers["content-type"]
    }
    if (postId && requestId === postId && redirectResponse?.url === trace.post && request.method === "GET") {
      trace.status = redirectResponse.status
      trace.worker = !!redirectResponse.fromServiceWorker
      trace.get = request.url
    }
  }
  listeners.add(observe)
  client.listeners.set(event, listeners)
  const loaded = client.waitEvent("Page.loadEventFired")
  try {
    trace.controller = await page.eval<NonNullable<typeof trace.controller>>(expression)
    await loaded.promise
    trace.landed = await page.eval<string>('performance.getEntriesByType("navigation")[0].name')
    assert.equal(trace.post, origin + "/share")
    assert.match(trace.contentType ?? "", /^multipart\/form-data; boundary=/i)
    assert.equal(trace.status, 303)
    assert.equal(trace.worker, round !== 0)
    assert.ok(trace.get)
    assert.equal(trace.landed, trace.get)
    if (!round) {
      assert.equal(trace.get, origin + "/?share_err=worker")
    } else {
      assert.deepEqual(trace.controller, { script: origin + "/sw.js", state: "activated" })
      const dest = new URL(trace.get)
      assert.equal(dest.origin + dest.pathname, origin + "/")
      assert.match(dest.search, shareDestination)
    }
    return trace.get
  } finally {
    loaded.cancel()
    listeners.delete(observe)
    console.log("Share navigation", JSON.stringify(trace))
  }
}

async function focus(page: Page) {
  await page.eval(`new Promise(done => {
    dispatchEvent(new Event("focus"))
    requestAnimationFrame(() => requestAnimationFrame(() => done(true)))
  })`)
}

async function dismiss(page: Page) {
  await page.eval('document.querySelector(".gt-share-foot button").click()')
  await page.waitFor('!document.querySelector(".gt-share")')
}

async function bypass(page: Page, origin: string, expression: string, shots: string) {
  await page.cdp("Network.setBypassServiceWorker", { bypass: true })
  try {
    await submit(page, origin, expression, 0)
    await page.waitFor(`${chat} && document.querySelector(".gt-share-err")?.innerText === ${JSON.stringify(recovery)}`,
      { label: "visible recovery after server redirect into last chat" })
    assert.ok(await page.eval('!location.search && !document.querySelector(".gt-share-row, .gt-share-file")'))
    await page.shot(join(shots, "share-worker-recovery-390.png"))
    await dismiss(page)
    console.log("Server bypass showed the recovery message and dismissed successfully.")
  } finally {
    await page.cdp("Network.setBypassServiceWorker", { bypass: false })
  }
  await page.reload()
  await page.waitFor(`${chat} && navigator.serviceWorker.controller?.scriptURL === location.origin + "/sw.js"`)
  assert.ok(await page.eval('!document.querySelector(".gt-share")'))
}

async function prepare(page: Page, bytes: string, round: number) {
  await page.waitFor(chat)
  assert.ok(await page.eval('!document.querySelector(".tray li, .gt-share")'))
  await page.eval(`(() => {
    const field = document.querySelector(".say textarea")
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(field, "Unsent ${round}")
    field.dispatchEvent(new Event("input", {bubbles:true}))
    const data = new DataTransfer()
    data.items.add(${word(bytes, "viewer.docx")})
    const input = document.querySelector('.say input[type="file"]')
    input.files = data.files
    input.dispatchEvent(new Event("change", {bubbles:true}))
  })()`)
  await page.waitFor(`!!document.querySelector('.tray [data-state="ready"] .chip-open')`)
  await page.eval('document.querySelector(".tray .chip-open").click()')
  await page.waitFor(`document.querySelector('.vf-sheet[role="dialog"]')?.innerText.includes("AMBER-LANTERN-41")`)
  await page.eval('document.querySelector(".vf-sheet .vf-close").click()')
  await page.waitFor('!document.querySelector(".vf-sheet")')
}

async function verifySheet(page: Page) {
  assert.ok(await page.eval(`${safe} && document.querySelectorAll('${sheet}').length === 1 &&
    document.querySelector(".gt-share-head").textContent.includes("Draft only") &&
    !document.querySelector(".gt-share-err, .gt-share-skip")`))
  assert.deepEqual(await page.eval(`[...document.querySelectorAll(".gt-share-file")].map(row =>
    [row.querySelector(".gt-share-name").title, row.dataset.kind])`),
    [["brief.docx", "word"], ["diagram.svg", "svg"]])
}

async function verifyDraft(page: Page, round: number, picked: boolean) {
  const files = picked ? ["viewer.docx", "brief.docx", "diagram.svg"] : ["viewer.docx"]
  await page.waitFor(`${chat} && document.querySelectorAll('.tray li[data-state="ready"]').length === ${files.length}`)
  assert.deepEqual(await page.eval<string[]>('[...document.querySelectorAll(".tray li")].map(li => li.querySelector(".filename").title).sort()'), files.sort())
  assert.equal(await page.eval('document.querySelector(".say textarea").value'), "Unsent " + round)
  assert.ok(await page.eval(`${safe} && !document.querySelector(".outbox li") && !localStorage.getItem("ichor.outbox")`))
}

async function finish(page: Page, round: number, shots: string) {
  await page.waitFor(`${chat} && !!document.querySelector('${sheet}')`, { label: "share sheet in last chat" })
  await verifySheet(page)
  await verifyDraft(page, round, false)
  await focus(page)
  await verifySheet(page)
  if (round === 1) await page.shot(join(shots, "share-reload-390.png"))
  const pick = round % 2 === 1
  if (pick) {
    await page.eval('[...document.querySelectorAll(".gt-share-row")].find(b => b.textContent.includes("Lantern")).click()')
    await page.waitFor('!document.querySelector(".gt-share")')
  } else await dismiss(page)
  await verifyDraft(page, round, pick)
  await focus(page)
  await verifyDraft(page, round, pick)
  assert.ok(await page.eval('!document.querySelector(".gt-share")'))
}

// Read the exact copies uploaded by picking. A stale SVG from a previous round
// has the same name and kind, but different bytes.
async function verifyCopies(page: Page, home: string, bytes: string, round: number) {
  const ids = await page.eval<Record<string, string>>(`Object.fromEntries([...document.querySelectorAll(".tray li")]
    .map(row => [row.querySelector(".filename").title, row.dataset.mediaId]))`)
  const file = (name: string) => Bun.file(join(home, "media", ids[name]!))
  assert.ok(Buffer.from(await file("brief.docx").arrayBuffer()).equals(Buffer.from(bytes, "base64")), "Wrong Word contents")
  assert.equal(await file("diagram.svg").text(), svg(round))
}

async function clearDraft(page: Page) {
  await page.eval(`(() => {
    for (const b of document.querySelectorAll(".tray .chip-remove")) b.click()
    const field = document.querySelector(".say textarea")
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(field, "")
    field.dispatchEvent(new Event("input", {bubbles:true}))
  })()`)
  await page.waitFor('!document.querySelector(".tray li") && !document.querySelector(".say textarea").value')
}

export async function exerciseReloads(page: Page, server: IchorServer, bytes: string, shots: string) {
  const db = new Database(join(server.home, "ichor.db"), { readonly: true })
  const messages = () => db.query("SELECT id FROM docs WHERE kind = 'message' ORDER BY id").all()
  const before = messages()
  const destinations = new Set<string>()
  const failures: unknown[] = []
  let attempts = 0, successes = 0
  try {
    await page.setViewport({ width: 390, height: 844, scale: 3, mobile: true, touch: true })
    await page.waitFor(`${chat} && localStorage.getItem("last") === "w/p-lantern"`)
    await page.eval('localStorage.setItem("device", JSON.stringify({start:"chat"}))')
    try {
      await bypass(page, server.url, form(bytes, 0), shots)
    } catch (error) {
      failures.push(error)
      console.error("Failed server bypass", error)
      await page.goto(server.url + "/lantern/chat")
      await page.waitFor(`${chat} && navigator.serviceWorker.controller?.scriptURL === location.origin + "/sw.js"`)
    }
    assert.deepEqual(messages(), before)
    for (let round = 1; round <= 30; round++) {
      const expression = form(bytes, round)
      await prepare(page, bytes, round)
      await page.reload()
      attempts++
      try {
        const dest = await submit(page, server.url, expression, round)
        assert.ok(!destinations.has(dest), "Reused share ID")
        destinations.add(dest)
        await finish(page, round, shots)
        if (round % 2 === 1) await verifyCopies(page, server.home, bytes, round)
        assert.deepEqual(messages(), before, "Share sent a message automatically")
        successes++
      } catch (error) {
        failures.push(error)
        console.error("Failed share", round, error)
        await page.goto(server.url + "/lantern/chat")
        await page.waitFor(chat)
        if (await page.eval('!!document.querySelector(".gt-share")')) await dismiss(page)
      }
      await clearDraft(page)
    }
    assert.deepEqual(messages(), before)
    if (failures.length) throw new AggregateError(failures, "Share navigation checks failed")
    await page.eval('localStorage.removeItem("device")')
  } finally {
    db.close()
    console.log(`390px viewer → reload → native share: ${successes}/${attempts} succeeded (30 planned). Server bypass counted separately. Historical cause unconfirmed.`)
  }
}
