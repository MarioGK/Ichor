// bun deploy/atlas-dependency-back.ts
import assert from "node:assert/strict"
import { madeUpWorld } from "./made-up-worlds.ts"
import { startBrowser, startIchor, type BrowserPage } from "./page.ts"

const { project, leaders, quests, tasks } = madeUpWorld({ cities: 2, quests: 100 })
const city = "/lantern/city/interface"
const world = ".atlas-city-back"
const scroll = 'document.querySelector(".atlas-city-scroll")'
const card = (n: number) => `.atlas-city-card[data-place="mw-q-${n}"]`
const toggle = (n: number) => card(n) + " + .atlas-wait-toggle"
const link = (n: number, index = 1) => `#city-waits-mw-q-${n} > li:nth-child(${index}) > a`
const element = (selector: string) => `document.querySelector('${selector}')`

// Keep the sources deep in a long list, away from their destinations even on wide screens.
for (const q of quests) {
  if (q.n !== 22 && q.n !== 24) q.hero = leaders[0]!.id
  if (q.n === 59) Object.assign(q, { title: "Source", behind: [23, 22, 24] })
  if (q.n === 65) Object.assign(q, { title: "Second source", behind: [21] })
  if (q.n === 23) q.title = "Local target"
  if (q.n === 21) q.title = "Second target"
}

async function activate(page: BrowserPage, selector: string, touch: boolean) {
  const el = element(selector)
  await page.waitFor(`${el}?.offsetHeight > 0`, selector)
  const point = await page.eval<{ x: number; y: number }>(`(async () => {
    const el = ${el}
    el.scrollIntoView({block:"center"})
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))
    const box = el.getBoundingClientRect()
    return {x:box.left + box.width/2, y:box.top + box.height/2}
  })()`)
  if (touch) await page.touchTap(point.x, point.y)
  else {
    await page.eval(`${el}.focus()`)
    await page.key("Enter")
  }
}

async function focused(page: BrowserPage, selector: string, path: string) {
  await page.waitFor(`(() => {
    const el = ${element(selector)}
    if (location.pathname !== "${path}" || !el || el !== document.activeElement) return false
    const r = el.getBoundingClientRect(), parent = el.closest(".atlas-city-scroll, .atlas-city-head").getBoundingClientRect()
    return r.height > 0 && r.top >= Math.max(0,parent.top)-1 && r.bottom <= Math.min(innerHeight,parent.bottom)+1
      && el.contains(document.elementFromPoint(r.left+r.width/2,r.top+r.height/2))
  })()`, `visible focus on ${selector} at ${path}`)
}

async function marked(page: BrowserPage, n: number) {
  await focused(page, card(n) + '[aria-current="location"]', city + "/mw-q-" + n)
}

async function restored(page: BrowserPage, n: number, path: string) {
  await page.eval("history.back()")
  await focused(page, toggle(n), path)
  assert.ok(await page.eval(`(() => {
    const button = document.activeElement
    const list = document.getElementById(button.getAttribute("aria-controls"))
    const box = button.closest(".atlas-city-scroll").getBoundingClientRect()
    return button.getAttribute("aria-expanded") === "true" && list === button.nextElementSibling
      && !list.hidden && list.offsetHeight > 0 && list.getBoundingClientRect().top < box.bottom && list.contains(${element(link(n))})
  })()`), "expanded source controls its visible list")
}

async function open(page: BrowserPage, n: number, touch: boolean) {
  if (!await page.eval(`${element(link(n))} !== null`)) await activate(page, toggle(n), touch)
  await page.waitFor(`${element(link(n))}?.offsetHeight > 0`, "open waits for " + n)
}

async function guards(page: BrowserPage, touch: boolean) {
  await open(page, 59, touch)
  await page.eval('history.replaceState({other:"preserved"}, "")')
  // Observe the click after React, then cancel native navigation in the fixture.
  for (const flags of [{ ctrlKey: true }, { metaKey: true }, { altKey: true }, { shiftKey: true }, { button: 1 }]) {
    assert.ok(await page.eval(`(() => {
      let native = false
      document.addEventListener("click", e => { native = !e.defaultPrevented; e.preventDefault() }, {once:true})
      ${element(link(59))}.dispatchEvent(new MouseEvent("click", {bubbles:true,cancelable:true,...${JSON.stringify(flags)}}))
      return native
    })()`))
    assert.deepEqual(await page.eval("history.state"), { other: "preserved" })
  }
  for (const [index, path] of [[2, "/lantern/city/quest%20page/mw-q-22"], [3, "/lantern/citadel"]] as const) {
    await open(page, 59, touch)
    await activate(page, link(59, index), touch)
    await page.waitFor(`location.pathname === "${path}"`, path)
    await page.eval("history.back()")
    await page.waitFor(`location.pathname === "${city}" && ${element(toggle(59))}`, "return from " + path)
    assert.deepEqual(await page.eval("history.state"), { other: "preserved" })
    assert.equal(await page.eval(`${element(toggle(59))}.getAttribute("aria-expanded")`), "false")
  }
}

async function chain(page: BrowserPage, touch: boolean) {
  await activate(page, ".atlas-city-delivered", touch)
  await open(page, 59, touch)
  await page.eval(`${element(link(59))}.focus()`)
  assert.equal(await page.eval(`${element(link(59))}.pathname`), city + "/mw-q-23")
  await page.eval(`${element(link(59))}.scrollIntoView({block:"center"})`)
  const top = await page.eval<number>(`${scroll}.scrollTop`)
  assert.ok(top > 0, "source is below the first screen")
  await activate(page, link(59), touch)
  await marked(page, 23)

  const before = await page.eval("[history.length, history.state]")
  await open(page, 59, touch)
  await activate(page, link(59), touch)
  await marked(page, 23)
  assert.deepEqual(await page.eval("[history.length, history.state]"), before)

  await open(page, 65, touch)
  await activate(page, link(65), touch)
  await marked(page, 21)
  await restored(page, 65, city + "/mw-q-23")
  assert.ok(await page.eval(`${element(card(23))}.matches('[aria-current="location"]')`))
  await restored(page, 59, city)
  assert.ok(await page.eval(`Math.abs(${scroll}.scrollTop - ${top}) <= 1`), "source scroll anchor")
  assert.ok(await page.eval(`!!document.querySelector('.atlas-city-delivered[aria-expanded="true"]')`))
  assert.equal(await page.eval("history.state.other"), "preserved")
}

async function fallbacks(page: BrowserPage, touch: boolean) {
  await page.eval(`${element(world)}.focus(); liveChange({id:"mw-q-59",set:{title:"Changed source"}})`)
  await page.waitFor(`${element(card(59))}.textContent.includes("Changed source")`, "live title")
  await focused(page, world, city)
  await activate(page, link(59), touch)
  await marked(page, 23)
  await page.eval('liveChange({id:"mw-q-59",set:{behind:[]}})')
  await page.waitFor(`${element(card(59))} && !${element(toggle(59))}`, "waits removed")
  await page.eval("history.back()")
  await focused(page, card(59), city)

  await open(page, 65, touch)
  await activate(page, link(65), touch)
  await marked(page, 21)
  await page.eval('liveChange({gone:"mw-q-65"})')
  await page.waitFor(`!${element(card(65))}`, "source removed")
  await page.eval("history.back()")
  await focused(page, world, city)
}

async function navigation(page: BrowserPage, touch: boolean) {
  await activate(page, card(23), touch)
  await page.waitFor('location.pathname === "/lantern/23-local-target" && !document.querySelector(".atlas-city-view")', "ordinary quest")
  await page.eval("history.back()")
  await page.waitFor(`location.pathname === "${city}" && ${element(card(23))}`, "quest return")
  await activate(page, world, touch)
  await page.waitFor('location.pathname === "/lantern" && document.querySelector(".atlas-world")', "World")
  await page.eval("history.back()")
  await page.waitFor(`location.pathname === "${city}" && ${element(card(23))}`, "city again")
  await page.key("Escape")
  await page.waitFor('location.pathname === "/lantern" && document.querySelector(".atlas-world")', "Escape")
}

const app = await startIchor({ docs: [
  { kind: "project", doc: project },
  ...leaders.map(doc => ({ kind: "leader", doc })),
  ...quests.map(doc => ({ kind: "quest", doc })),
  ...tasks.map(doc => ({ kind: "task", doc })),
] })
try {
  const browser = await startBrowser()
  try {
    for (const [width, height] of [[360, 640], [390, 844], [1440, 900], [1900, 1080]] as const) {
      const touch = width < 500
      const page = await browser.newPage({ width, height, mobile: touch, isolated: true })
      try {
        // Deliver fixture changes through the real live client without touching other pages.
        await page.cdp("Page.addScriptToEvaluateOnNewDocument", { source: `
          window.WebSocket = class extends WebSocket {
            constructor(...args) {
              super(...args)
              if (this.url.includes("/live?")) window.liveChange = change =>
                this.dispatchEvent(new MessageEvent("message", {data:JSON.stringify({kind:"quest",...change})}))
            }
          }` })
        await page.goto(app.url + "/open/" + encodeURIComponent(app.key))
        await page.waitFor('document.querySelector(".app") && !document.querySelector(".gate")', "signed in", 15000)
        await page.eval('location.hash = "#w/lantern/city/interface"')
        await page.waitFor(`location.pathname === "${city}" && ${element(toggle(59))}`, "scrollable city")
        await guards(page, touch)
        await chain(page, touch)
        await fallbacks(page, touch)
        await navigation(page, touch)
        console.log(width, touch ? "touch" : "Enter", "Back #65 → #59, expanded lists, card and World focus, navigation passed")
      } finally { await page.close() }
    }
  } finally { await browser.close() }
} finally { await app.close() }
