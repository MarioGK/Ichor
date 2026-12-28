/** Actual desktop and touch gestures against the signed-in application. */
import assert from "node:assert/strict"
import { fakeLive, god, leader, quest } from "../fake-live.ts"
import { findChromium, withPage } from "../page-kit.ts"

const chromeBin = findChromium()
if (!chromeBin) {
  if (process.argv.includes("--require-browser")) throw new Error("Context menu requires Chromium")
  console.log("Context menu skipped (Chromium unavailable).")
  process.exit(0)
}
const live = await fakeLive({
  project: [god("Lantern")],
  leader: [leader("Mara", "Lantern", { quest: "q1" })],
  quest: [quest(1, "Lantern", "working", { hero: "Mara", title: "Make search faster" })],
  message: [{ id: "m1", project: "Lantern", at: Date.now(), from: "god", text: "The branch is ready." }],
})
try {
  await withPage({ chromeBin }, async page => {
    await page.cdp("Page.addScriptToEvaluateOnNewDocument", { source: `
      Object.defineProperty(navigator, 'clipboard', {value: {writeText: async t => window.copied = t}})
    ` })
    const watchMenu = async () => page.eval(`(() => {
      // The animated rim lives in a separate paint layer and can finish between CDP calls.
      const seen = { enter: [], exit: [] }
      let bounds
      const observer = new MutationObserver(records => {
        for (const record of records) for (const node of record.addedNodes) {
          if (!(node instanceof Element) || !node.matches('[data-shape="menu"][data-control-motion]')) continue
          const phase = node.dataset.controlMotion
          if (phase === 'enter') bounds = document.querySelector('.context-menu[open]')?.getBoundingClientRect()
          if (!bounds || (phase !== 'enter' && phase !== 'exit')) continue
          const rect = node.getBoundingClientRect()
          if (!['x','y','width','height'].every(k => Math.abs(rect[k] - bounds[k]) < 1)) continue
          for (const animation of node.getAnimations({ subtree: true })) {
            if (animation.playState === 'running') seen[phase].push({ animation, node })
          }
        }
      })
      observer.observe(document.documentElement, { childList: true })
      window.__menuMotion = {
        count: phase => seen[phase].length,
        stop: () => observer.disconnect(),
        settled: () => [...seen.enter, ...seen.exit].every(({ animation, node }) =>
          !node.isConnected && !animation.pending && animation.playState !== 'running'),
      }
    })()`)
    const menu = "document.querySelector('.context-menu[open]')"
    const opened = () => page.waitFor(`!!${menu}`, { timeout: 1800, label: "Ichor context menu open" })
    const closed = () => page.waitFor(`!${menu}`, { timeout: 300, label: "menu dismissed immediately" })
    const noStaleDialog = () => page.waitFor(`document.querySelectorAll('dialog.context-menu').length === 0`, { timeout: 300, label: "context-menu dialog removed" })
    const noRunningMotion = () => page.waitFor(`window.__menuMotion.settled()`, { timeout: 900, label: "exit animation settled and cleaned up" })
    const items = () => page.eval<string[]>(`[...${menu}.querySelectorAll('[role=menuitem]')].map(b => b.textContent.trim())`)
    const point = (selector: string) => page.eval<{ x: number; y: number }>(`(() => {
      const r = document.querySelector('${selector}').getBoundingClientRect()
      return { x:r.x+r.width/2, y:r.y+r.height/2 }
    })()`)
    const right = async (selector: string) => {
      const p = await point(selector)
      for (const type of ["mousePressed", "mouseReleased"]) {
        await page.cdp("Input.dispatchMouseEvent", { type, button: "right", clickCount: 1, ...p })
      }
      await opened()
    }
    const shot = async (name: string) => { if (process.env.SHOTS) await page.shot(process.env.SHOTS + "/" + name + ".png") }
    await page.setViewport({ width: 1440, height: 900, mobile: false })
    await page.goto(live.url + "/#w/Lantern")
    await page.waitFor("!!document.querySelector('.gb-row[data-quest=q1]')")
    const scrollBeforeMenu = await page.eval<number>("window.scrollY")
    await watchMenu()
    await right(".mn-row")
    assert.ok((await items()).includes("Quest board"))
    await page.waitFor(`window.__menuMotion.count('enter') > 0`, { timeout: 500, label: "context-menu entrance animation started on popup" })
    assert.equal(await page.eval("window.__menuMotion.count('enter')"), 1, "one entrance animation on the popup")
    await page.press("End")
    await page.press("Home")
    assert.equal(await page.eval("document.activeElement.textContent.trim()"), (await items())[0]!)
    assert.equal(await page.eval("window.__menuMotion.count('exit')"), 0, "no exit before dismissal")
    await page.press("Escape")
    await closed()
    await noStaleDialog()
    await page.waitFor("window.__menuMotion.count('exit') > 0", { timeout: 500, label: "distinct exit animation observed after logical close" })
    await page.eval("window.__menuMotion.stop()")
    assert.equal(await page.eval("window.__menuMotion.count('exit')"), 1, "one distinct exit after immediate logical close")
    await noRunningMotion()
    assert.equal(await page.eval<number>("window.scrollY"), scrollBeforeMenu, "closing menu does not scroll the page")
    await right(".mn-row")
    await page.press("Escape")
    await closed()
    await right(".gb-row[data-quest=q1]")
    assert.equal(await page.eval<number>("document.querySelectorAll('.context-menu[open]').length"), 1, "rapid reopen keeps only one open menu")
    assert.ok((await items()).includes("Open quest"))
    await shot("menu-quest")
    await page.eval(`${menu}.querySelector('[data-action="copy-link"]').click()`)
    await closed()
    await noStaleDialog()
    assert.match(await page.eval<string>("window.copied"), /\/lantern\/.*1/)
    console.log("Desktop God and quest menus, enter/exit motion, rapid reopen, arrow focus, Escape and canonical quest link passed")
    await page.press("j")
    await page.waitFor("!!document.querySelector('.gb-row[data-quest=q1][data-selected]')")
    await right(".gb-row[data-quest=q1]")
    assert.ok((await items()).includes("Copy quest number"))
    await shot("menu-side")
    await page.eval(`${menu}.querySelector('[data-action="copy-number"]').focus()`)
    await page.press("Enter")
    await closed()
    assert.equal(await page.eval("window.copied"), "#1", "Enter chooses the menu action even with a quest selected")
    await page.eval("document.querySelector('.mn-row').focus()")
    const scrollBeforeKeyMenu = await page.eval<number>("window.scrollY")
    await page.press("F10", { shift: true })
    await opened()
    assert.ok((await items()).includes("Workspace settings"))
    await page.press("ArrowDown")
    assert.equal(await page.eval("document.activeElement.textContent.trim()"), (await items())[1]!)
    await page.press("Escape")
    await closed()
    await noStaleDialog()
    assert.ok(await page.eval("document.activeElement.matches('.mn-row')"))
    assert.equal(await page.eval<number>("window.scrollY"), scrollBeforeKeyMenu, "keyboard focus recovery does not scroll")
    await right(".mn-row")
    await page.eval(`${menu}.querySelector('[data-action="open-board"]').click()`)
    await page.waitFor("location.pathname === '/lantern/board' && !!document.querySelector('.gb-row[data-quest=q1]')")
    console.log("Quest board resolves the selected quest")
    await right(".mn-row")
    await page.eval(`${menu}.querySelector('[data-action="open-chat"]').click()`)
    await page.waitFor("!!document.querySelector('.gchat-item[data-msg=m1] .md p')")
    const message = ".gchat-item[data-msg=m1] .md p"
    await right(message)
    assert.ok((await items()).includes("Reply"))
    await page.eval(`${menu}.querySelector('[data-action=reply]').click()`)
    await page.waitFor("document.querySelector('.composer-reply')?.textContent.includes('The branch is ready')")
    assert.equal(await page.eval("document.activeElement.tagName"), "TEXTAREA")
    assert.ok(await page.eval(`(() => {
      const native = el => el.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true,button:2}))
      if (!native(document.activeElement)) return false
      const msg = document.querySelector('${message}')
      getSelection().selectAllChildren(msg)
      const result = native(msg)
      getSelection().removeAllRanges()
      return result
    })()`), "native text selection and composer menus")
    await closed()
    console.log("Shift+F10, focus return, message reply, native composer and selection menus passed")
    for (const width of [360, 390]) {
      await page.setViewport({ width, height: 800, mobile: true })
      await page.goto(live.url + "/#w/Lantern/board")
      await page.waitFor("!!document.querySelector('.gb-row[data-quest=q1]')")
      const center = await point(".gb-row[data-quest=q1]")
      await page.cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ ...center, id: 0 }] })
      await opened()
      await page.cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] })
      await Bun.sleep(120)
      assert.ok((await items()).includes("Open quest"), "lifting a finger did not choose a menu item")
      assert.ok(await page.eval(`(() => {
        const el=${menu}, r=el.getBoundingClientRect()
        return r.x>=0 && r.y>=0 && r.right<=innerWidth && r.bottom<=innerHeight &&
          el.scrollWidth <= el.clientWidth && [...el.querySelectorAll('button')].every(b=>b.offsetHeight>=44)
      })()`), "sheet fits and all actions are thumb-sized")
      await shot("menu-" + width)
      await page.tap({ x: 20, y: 30 })
      await closed()
      const nav = ".mn-ptab[data-nav=inbox]"
      const tab = await point(nav)
      await page.cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ ...tab, id: 0 }] })
      await opened()
      await page.cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] })
      await page.tap(await point(".context-menu [data-action=out]"))
      await page.waitFor("!!document.querySelector('.ib-page')")
      console.log("Touch quest menu and Inbox tab passed at " + width + "px")
    }
    await page.setViewport({ width: 1440, height: 900, mobile: false })
    live.quietly("user", "me", { role: "member" })
    await page.goto(live.url + "/#w/Lantern")
    await page.waitFor("!!document.querySelector('.gb-row[data-quest=q1]')")
    await right(".gb-row[data-quest=q1]")
    assert.ok(!(await items()).includes("Reject quest"), "member sees no owner-only rejection shortcut")
    assert.ok(!(await items()).includes("View agents"), "member sees no owner-only agent transcripts")
    assert.ok(!(await items()).includes("View changes"), "member sees no owner-only changes tab")
    assert.ok((await items()).includes("View proof"), "member keeps proof access")
    await page.press("Escape")
    await closed()
    await right(".mn-top, .mn-head")
    assert.ok(!(await items()).includes("Inbox"), "member sees no owner-only inbox")
    console.log("Member menu keeps proof and hides agents, changes and Inbox")
  })
} finally {
  live.close()
}
