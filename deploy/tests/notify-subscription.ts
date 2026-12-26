/** The real notification settings UI with a controlled browser push service. No pushes leave the test. */
import assert from "node:assert/strict"
import { findChromium, startIchor, withPage } from "../page-kit.ts"

if (!findChromium()) {
  console.log("Notification subscription skipped (Chromium unavailable).")
  process.exit(0)
}

const app = await startIchor()
try {
  await withPage({ viewport: "phone" }, async page => {
    await page.cdp("Page.addScriptToEvaluateOnNewDocument", { source: `
      window.pushTest = { failures: 2, attempts: 0, prompts: 0, posts: 0, permission: "default" }
      Object.defineProperty(Notification, "permission", { get: () => pushTest.permission })
      Notification.requestPermission = async () => { pushTest.prompts++; return pushTest.permission = "granted" }
      PushManager.prototype.getSubscription = async () => pushTest.subscription || null
      PushManager.prototype.subscribe = async () => {
        pushTest.attempts++
        if (pushTest.denied) {
          pushTest.permission = "denied"
          throw new DOMException("Blocked", "NotAllowedError")
        }
        if (pushTest.failures-- > 0) throw new DOMException("Registration failed", "AbortError")
        return pushTest.subscription = {
          endpoint: "https://example.invalid/local",
          toJSON() { return { endpoint: this.endpoint, keys: { auth: "auth", p256dh: "key" } } },
          async unsubscribe() { pushTest.subscription = null; return true }
        }
      }
      const request = window.fetch
      window.fetch = async (path, init) => {
        if (path === "/push/key") return Response.json({ key: "AQID" })
        if (path === "/push/subscribe") {
          pushTest.posts++
          await new Promise(resolve => pushTest.confirm = resolve)
          return Response.json({ ok: !pushTest.reject, prefs: {} })
        }
        if (path === "/push/test") return Response.json({ gone: true, wrong: "Subscription expired." }, { status: 410 })
        return request(path, init)
      }
    ` })
    const root = ".st-main[data-tab=notifications]"
    const control = `document.querySelector('${root} [role=switch]')`
    const errors = `document.querySelectorAll('${root} [role=alert]')`
    const retry = `[...document.querySelectorAll('${root} button')].find(b => b.textContent.trim() === 'Try again')`
    await page.setViewport({ width: 360, height: 740, mobile: true })
    await app.signIn(page, "settings/notifications")
    await page.waitFor(`${control} && !${control}.disabled`)
    await page.eval(`${control}.click()`)
    await page.waitFor(`${errors}.length && !!${retry}`)
    if (process.env.SHOTS) await page.shot(process.env.SHOTS + "/notify-failure-360.png")
    assert.equal(await page.eval(`${errors}.length`), 1, "Show the failure once")
    assert.equal(await page.eval(`${control}.checked`), false, "A rejected subscription must leave the switch off")
    assert.deepEqual(await page.eval("[pushTest.attempts, pushTest.prompts, pushTest.posts]"), [2, 1, 0])
    assert.equal(await page.eval("document.documentElement.scrollWidth"), 360)
    console.log("360px: failed subscription retried once, one alert, switch off, no server subscription.")

    await page.setViewport({ width: 390, height: 844, mobile: true })
    const point = await page.eval<[number, number]>(`(() => {
      const { x, y, width, height } = ${retry}.getBoundingClientRect()
      if (height < 44) throw Error("Retry target too small")
      return [x + width/2, y + height/2]
    })()`)
    await page.eval("pushTest.failures = 1")
    await page.tap(point)
    await page.waitFor("!!pushTest.confirm")
    assert.equal(await page.eval(`${control}.disabled && !${control}.checked`), true, "Wait for server confirmation")
    await page.eval("pushTest.confirm()")
    await page.waitFor(`${control}.checked && !${control}.disabled`)
    assert.deepEqual(await page.eval("[pushTest.attempts, pushTest.prompts, pushTest.posts]"), [4, 1, 1])
    assert.equal(await page.eval(`${errors}.length`), 0)
    assert.equal(await page.eval("document.documentElement.scrollWidth"), 390)
    if (process.env.SHOTS) await page.shot(process.env.SHOTS + "/notify-on-390.png")
    console.log("390px: touch retry recovered after a transient failure, one permission prompt, checked only after server confirmation.")

    await page.setViewport({ width: 1440, height: 920 })
    await page.eval(`[...document.querySelectorAll('${root} button')].find(b => b.textContent.includes("Send it now")).click()`)
    await page.waitFor(`!${control}.checked && document.body.innerText.includes("expired")`)
    await page.eval(`pushTest.reject = true; pushTest.confirm = null; ${control}.click()`)
    await page.waitFor("!!pushTest.confirm")
    await page.eval("pushTest.confirm()")
    await page.waitFor(`${errors}.length === 1 && !${control}.disabled`)
    assert.equal(await page.eval(`${control}.checked`), false, "A 200 response without confirmation cannot turn notifications on")
    await page.eval(`pushTest.denied = true; pushTest.subscription = null; ${control}.click()`)
    await page.waitFor('document.body.innerText.includes("blocked in this browser")')
    assert.equal(await page.eval("pushTest.attempts"), 6)
    console.log("1440px: expired subscription visible, unconfirmed response kept off, blocked permission explained without retry.")
  })
} finally {
  await app.close()
}
