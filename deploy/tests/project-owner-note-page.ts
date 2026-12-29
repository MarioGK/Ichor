/** Signed-in workspace Owner, real God chat, real WebSocket orders, isolated TerraScale.
 * bun --install=fallback --prefer-offline deploy/tests/project-owner-note-page.ts --require-browser
 */
import assert from "node:assert/strict"
import { mkdirSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { startIchor } from "../page-kit.ts"
import { freePort } from "../side.ts"
import type { Message, Project } from "../../src/types.ts"

const driver = "playwright-core@1.66.1"
const playwright = await import(driver).catch(() => undefined)
if (!playwright && !process.argv.includes("--require-browser")) {
  console.log("Project Owner browser check skipped. Use bun --install=fallback --prefer-offline deploy/tests/project-owner-note-page.ts --require-browser.")
  process.exit(0)
}
assert(playwright, "Run with bun --install=fallback --prefer-offline to enable the Chrome driver.")
const capture = process.argv.includes("--capture=before") ? "before" : "after"
const shots = join(process.env.SHOTS || join(homedir(), "ichor", "shots"), "owner-retry", capture)
mkdirSync(shots, { recursive: true })
const person = "rafael", peer = "marina"
const workspaces = ["bryta", "ichor"]
const token = crypto.randomUUID()
const port = freePort()
const app = await startIchor({
  cwd: process.env.ICHOR_PAGE_CHECKOUT,
  env: { ICHOR_DEV: "1", ICHOR_PORT: String(port), ICHOR_ORIGIN: "http://127.0.0.1:" + port, ICHOR_OWNER: "owner@example.invalid" },
  beforeStart(_, ts) {
    for (const id of ["owner", person, peer]) {
      const email = id + "@example.invalid"
      ts.seed("user", { id, email, name: id[0]!.toUpperCase() + id.slice(1), role: id === "owner" ? "owner" : "guest", at: 1 })
      if (id === person) ts.seedSession({ user: id, token, email })
    }
    for (const id of workspaces) {
      ts.seed("project", { id, name: id === "ichor" ? "Ichor" : "Bryta", branch: "main", url: "https://example.invalid/" + id,
        rule: "any", servers: [], push: "ask", members: [person, peer], owners: [person, peer], peopleRev: 1,
        models: { god: "test", leader: "test", party: "test", judge: "test", helper: "test" } })
    }
  },
})
const errors: string[] = []
async function until(test: () => unknown, label: string) {
  for (const end = Date.now() + 8000; Date.now() < end; await Bun.sleep(20)) if (test()) return
  throw new Error(label)
}
type Frame = { payload: string | Buffer }
function decoded({ payload }: Frame) {
  try { return JSON.parse(String(payload)) } catch { return {} }
}
let browser: Awaited<ReturnType<typeof playwright.chromium.launch>> | undefined
try {
  browser = await playwright.chromium.launch({ channel: "chrome", headless: true, chromiumSandbox: true })
  for (const [width, height] of [[360, 740], [390, 844], [1440, 900]] as const) {
    const mobile = width < 600
    const context = await browser.newContext({ viewport: { width, height }, isMobile: mobile, hasTouch: mobile, deviceScaleFactor: 1 })
    await context.addCookies([{ name: "ichor", value: token, url: app.url, httpOnly: true }])
    const page = await context.newPage()
    const shot = (name: string) => page.screenshot({ path: join(shots, width + "-" + name + ".png") })
    page.setDefaultNavigationTimeout(45000)
    page.setDefaultTimeout(15000)
    const requests: { order: string; project: string; id: string; retrySeq?: number; ack?: string; text?: string }[] = []
    const replies = new Map<string, string | undefined>()
    const accepted = new Set<string>()
    let ownsBoth = false
    page.on("pageerror", (e: Error) => errors.push(e.message))
    page.on("websocket", (socket: { url(): string; on(name: string, cb: (frame: Frame) => void): void }) => {
      if (new URL(socket.url()).pathname !== "/live") return
      socket.on("framesent", frame => {
        const m = decoded(frame)
        if (m.order === "note.retry" || m.order === "say") requests.push(m)
      })
      socket.on("framereceived", frame => {
        const m = decoded(frame)
        if (m.ack) replies.set(m.ack, m.wrong)
        if (m.got) accepted.add(m.got)
        if (m.docs && !ownsBoth) ownsBoth = m.me?.id === person && m.me.role === "member"
          && workspaces.every(id => m.docs.project?.some((p: Project) => p.id === id && p.projectOwner))
      })
    })
    const press = async (selector: string) => {
      const control = page.locator(selector)
      await control.scrollIntoViewIfNeeded()
      const box = await control.boundingBox()
      assert(box && box.height >= 44 && box.x >= 0 && box.x + box.width <= width + 1, JSON.stringify({ selector, box }))
      if (mobile) await control.tap()
      else await control.click()
    }
    // Use the same browser session to test a stale or unauthorized order even when the control is absent.
    const refused = async (project: string, id: string, retrySeq: number, reason: string) => {
      const prior = app.ts.get<Message>("message", id)
      const wrong = await page.evaluate((payload: { project: string; id: string; retrySeq: number }) =>
        new Promise<string | undefined>((resolve, reject) => {
          const socket = new WebSocket("ws://" + location.host + "/live")
          const timer = setTimeout(() => { socket.close(); reject(new Error("No retry decision")) }, 5000)
          socket.onmessage = event => {
            const frame = JSON.parse(event.data)
            if (frame.docs) socket.send(JSON.stringify({ order: "note.retry", ack: "probe", ...payload }))
            if (frame.ack !== "probe") return
            clearTimeout(timer)
            socket.close()
            if (frame.again) reject(new Error("Only a permanent permission or state refusal counts"))
            else resolve(frame.wrong)
          }
        }), { project, id, retrySeq })
      assert(wrong, "Allowed a " + reason + " retry")
      assert.deepEqual(app.ts.get<Message>("message", id), prior)
      console.log(JSON.stringify({ width, project, denied: reason, wrong }))
    }
    try {
      for (const project of workspaces) {
        const id = project + "-own-" + width, other = project + "-peer-" + width
        const at = Date.now() - 100
        const failed = { id, project, from: "you", by: person, text: "Please fix the date on the invoice.", note: "open",
          state: "failed", missed: 3, at } as const
        app.ts.seed("message", { ...failed, id: other, by: peer, text: "Please check the totals.", at: at - 1 })
        app.ts.seed("message", failed)
        await page.goto(app.url + "/#w/" + project + "/chat")
        const row = '[data-message-id="' + id + '"]', retry = row + " .gchat-retry-btn"
        await page.locator(retry).waitFor({ state: "visible" })
        assert(ownsBoth, "Expected a signed-in Member with project Owner rights in both workspaces")
        await page.locator(".gchat-msg").filter({ hasText: "Please check the totals." }).first().waitFor()
        assert.equal(await page.locator('[data-message-id="' + other + '"], .gchat-msg[data-from="them"] .gchat-retry-btn').count(), 0)
        await refused(project, other, 0, "peer")
        const draft = "Create a quest to test the " + project + " invoice on mobile. " + width
        await page.locator(".say textarea").fill(draft)
        let rejected = false
        for (const retrySeq of [0, 1]) {
          const n = requests.length
          await press(retry)
          await until(() => requests[n]?.ack && replies.has(requests[n]!.ack!), "No retry acknowledgement")
          const sent = requests[n]!
          const wrong = replies.get(sent.ack!)
          console.log(JSON.stringify({ width, project, order: sent.order, id: sent.id, retrySeq: sent.retrySeq, wrong: wrong ?? null }))
          assert.deepEqual([sent.order, sent.project, sent.id, sent.retrySeq], ["note.retry", project, id, retrySeq])
          if (wrong) {
            await page.locator(row + " .gchat-retry-err").waitFor()
            assert.equal(await page.locator(row + " .gchat-retry-err").innerText(), wrong)
            await shot(project + "-refused")
            errors.push(width + " " + project + " " + wrong)
            rejected = true
            break
          }
          await until(() => app.ts.get<Message>("message", id)?.retrySeq === retrySeq + 1, "Retry was not saved")
          const saved = app.ts.get<Message>("message", id)!
          assert.deepEqual([saved.state, saved.missed, saved.text, saved.project, saved.by, saved.note],
            [undefined, undefined, failed.text, project, person, "open"])
          await page.locator(row + '[data-stage="waiting"]').waitFor()
          assert.equal(await page.locator(".say textarea").inputValue(), draft)
          if (retrySeq === 0) {
            app.ts.seed("message", { ...saved, state: "failed", missed: 3 })
            await page.locator(retry).waitFor()
            await refused(project, id, 0, "stale")
          }
        }
        if (!rejected) await shot(project + "-retried")
        const n = requests.length
        await press(".say .send")
        await until(() => requests[n]?.id && accepted.has(requests[n]!.id), "Wish missed its acknowledgement")
        const wish = requests[n]!
        assert.deepEqual([wish.order, wish.project, wish.text], ["say", project, draft])
        await until(() => app.ts.get<Message>("message", wish.id)?.by === person, "Wish was not saved")
        const matches = app.ts.docs<Message>("message").filter(m => m.text === draft)
        assert.deepEqual(matches.map(m => [m.id, m.by, m.project, m.note]), [[wish.id, person, project, "open"]])
        assert.equal(app.ts.get<Message>("message", other)?.state, "failed")
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true)
        await page.locator('[data-message-id="' + wish.id + '"][data-stage="waiting"]').waitFor()
        await shot(project + "-sent")
        console.log(JSON.stringify({ width, project, order: "say", acknowledged: true, stored: matches.length, author: person }))
        if (rejected) continue
        const before = app.ts.get("project", project)!
        app.ts.seed("message", { ...app.ts.get("message", id), state: "failed", missed: 3 })
        await page.locator(retry).waitFor()
        app.ts.seed("project", { ...before, owners: [peer], peopleRev: Number(before.peopleRev) + 1 })
        await page.locator(retry).waitFor({ state: "detached" })
        assert.equal(await page.locator(row + '[data-stage="failed"]').count(), 1, "Demotion must preserve the message")
        await refused(project, id, 2, "demoted")
        app.ts.seed("project", { ...before, peopleRev: Number(before.peopleRev) + 2 })
        await page.locator(retry).waitFor()
      }
    } catch (error) {
      await shot("diagnostic")
      console.error((await page.locator("body").innerText()).slice(-500))
      throw error
    } finally {
      await context.close()
      for (const message of app.ts.docs<Message>("message")) app.ts.remove("message", message.id)
    }
  }
  assert.deepEqual(errors, [])
  console.log("Both projects accepted the author's two retries and a fresh wish at 360, 390 and 1440 px.")
} finally {
  await browser?.close()
  await app.close()
}
