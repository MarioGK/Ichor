/** The owner deletes an archived project on the real page and puts it back: phone and desktop, a wrong name, a lost answer. Made-up data. */
import assert from "node:assert/strict"
import { mkdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { findChromium, withPage, type Page } from "../page-kit.ts"
import { enter, made, start, stored } from "../settings-kit.ts"
import { AUDIT, size } from "../settings-shots.ts"

if (!findChromium()) { console.log("Skipped: no Chromium here."); process.exit(0) }
const out = process.env.SHOTS ?? join(process.env.HOME!, "ichor/shots/project-delete")
mkdirSync(out, { recursive: true })
const name = "Old lighthouse"
made.quest = [...(made.quest ?? []), { id: "rest-q", project: "rest", n: 3, title: "Paint the tower and mend the very long staircase", goal: "", round: 1, state: "paused", at: 5 }] as never
made.message = [...(made.message ?? []), { id: "rest-m", project: "rest", from: "you", by: "owner", text: "Paint it white", at: 5 }] as never

const row = '[data-archived="rest"]', dialog = "[data-project-delete]", gone = '[data-deleted="rest"]'
const button = (text: string, inside = "document") => `[...${inside}.querySelectorAll("button")].find(b => b.innerText.trim() === ${JSON.stringify(text)} && !b.closest("[inert]"))`
const sheet = `document.querySelector('[role="dialog"]')`

async function press(page: Page, target: string, touch: boolean) {
  await page.waitFor(`(() => { const b = ${target}; return !!b && !b.disabled })()`, { label: target, timeout: 10_000 })
  const at = await page.eval<{ x: number; y: number }>(`(() => { const b = ${target}; b.scrollIntoView({ block: "center" }); for (const a of document.getAnimations()) try { a.finish() } catch {}; const r = b.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 } })()`)
  assert(await page.eval(`${target}.contains(document.elementFromPoint(${at.x}, ${at.y}))`), `covered: ${target}`)
  if (touch) await page.tap(at); else await page.mouseDrag([at, at])
}
const type = async (page: Page, text: string) => {
  await page.eval(`(() => { const e = document.querySelector("${dialog} input"); e.focus(); e.select() })()`)
  await page.cdp("Input.insertText", { text })
}

for (const width of process.env.WIDTH ? [Number(process.env.WIDTH)] : [360, 390, 1440]) {
  const ichor = await start(), touch = width < 1000
  try {
    await withPage(async page => { try {
      await size(page, width)
      const audit = async (where: string) => assert.deepEqual(await page.eval(AUDIT), [], `${where} at ${width}`)
      await enter(page, ichor.url, "owner", "settings/archive")
      await page.waitFor(`!!document.querySelector('${row}') && document.body.innerText.includes("Nothing is deleted.")`, { label: "the archive" })
      await audit("archive")
      await page.shot(join(out, `${width}-1-archive.png`))

      await press(page, button("Delete…", `document.querySelector('${row}')`), touch)
      await page.waitFor(`!!document.querySelector("${dialog} input")`, { label: "the impact" })
      const text = await page.eval<string>(`document.querySelector("${dialog}").innerText`)
      for (const words of ["You can restore this project", "keeps all stored data", "1 quest", "1 unfinished", "Q3 Paint the tower", "1 message", "keys and logins"]) assert(text.includes(words), words)
      assert(await page.eval(`${button("Delete project", sheet)}.disabled`), "no delete before the name")
      await type(page, "old lighthouse")
      assert(await page.eval(`${button("Delete project", sheet)}.disabled`), "no delete with another name")
      await audit("dialog")
      assert(await page.eval(`(() => { const s = ${sheet}, r = s.getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight })()`), "the dialog fits")
      assert.equal(await page.eval(`[...${sheet}.querySelectorAll("button, input")].filter(e => e.getBoundingClientRect().height < 43.5).map(e => e.ariaLabel || e.innerText || e.tagName).join()`), "", "large enough to tap")
      await page.shot(join(out, `${width}-2-confirm.png`))

      await type(page, name)
      await press(page, button("Delete project", sheet), touch)
      await page.waitFor(`!!document.querySelector('${gone}') && !document.querySelector('${row}') && !${sheet}`, { label: "deleted" })
      await audit("trash")
      await page.shot(join(out, `${width}-3-deleted.png`))
      assert(stored(ichor.home, "project", "rest").archived && stored(ichor.home, "quest", "rest-q") && stored(ichor.home, "message", "rest-m"), "all is still stored")
      const headers = { authorization: `Bearer ${readFileSync(join(ichor.home, "key"), "utf8").trim()}` }
      const api = async (path: string) => { const r = await fetch(ichor.url + path, { headers }); return { status: r.status, text: await r.text() } }
      for (const path of ["/api/state", "/api/history"]) {
        const { status, text } = await api(path)
        assert(status === 200 && text.includes("harbor") && !text.includes(name) && !text.includes("rest-q"), path)
      }
      for (const path of ["/api/state?project=rest", "/api/message/rest-m", "/api/quest/rest-q"]) assert.equal((await api(path)).status, 404, path)

      // After a reload the last archived one is gone and the way back is still there.
      await page.reload()
      await page.waitFor(`!!document.querySelector('${gone}')`, { label: "deleted after a reload", timeout: 20_000 })
      assert(!await page.eval(`!!document.querySelector('${row}')`))
      await press(page, button("Put back in archive", `document.querySelector('${gone}')`), touch)
      await page.waitFor(`!!document.querySelector('${row}') && !document.querySelector('${gone}')`, { label: "put back" })
      await page.shot(join(out, `${width}-4-put-back.png`))
      assert(stored(ichor.home, "project", "rest").archived, "still archived")

      // No connection: nothing is claimed, and the dialog stays with what was typed.
      await press(page, button("Delete…", `document.querySelector('${row}')`), touch)
      await page.waitFor(`!!document.querySelector("${dialog} input")`, { label: "the impact again" })
      await type(page, name)
      await page.eval(`(() => { const send = WebSocket.prototype.send; window.__send = send; WebSocket.prototype.send = function (x) { if (String(x).includes('"what":"delete"')) { send.call(this, x); this.close(); return } return send.call(this, x) } })()`)
      await press(page, button("Delete project", sheet), touch)
      await page.waitFor(`!!${sheet}?.innerText.includes("Trying again is safe")`, { label: "an unsure answer", timeout: 20_000 })
      await page.shot(join(out, `${width}-5-unsure.png`))
      await page.eval(`WebSocket.prototype.send = window.__send`)
      const end = Date.now() + 15_000
      while (await page.eval(`!!${sheet}`)) {
        assert(Date.now() < end, "the retry was not accepted")
        if (await page.eval(`(() => { const b = ${button("Try again", sheet)}; return !!b && !b.disabled })()`)) await page.eval(`${button("Try again", sheet)}.click()`)
        await Bun.sleep(300)
      }
      await page.waitFor(`!!document.querySelector('${gone}') && !document.querySelector('${row}')`, { label: "deleted by the retry" })
    } catch (e) {
      console.error(await page.eval(`(${sheet} ?? document.querySelector("main")).innerText`))
      await page.shot(join(out, `${width}-failed.png`))
      throw e
    } })
    console.log(`ok  ${width} px: impact, wrong name, delete, reload, put back, a lost answer and its retry`)
  } finally { await ichor.close() }
}
