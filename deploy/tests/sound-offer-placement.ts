/** A first delivery is already on screen when the user acts. No retries or waiting for expiry. */
import assert from "node:assert/strict"
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { findChromium } from "../page-kit.ts"
import { withPhoneLifecycle } from "../phone-lifecycle.ts"
import { findWebKit } from "../phone-webkit.ts"
import { observeReturns, openProfiles, type Profile } from "./inbox-snooze-browser.ts"
import { soundFixture, traceGesture } from "./sound-offer-fixture.ts"

const shots = process.env.SHOTS
if (shots) mkdirSync(shots, { recursive: true })
const target = 'document.querySelector(".ib-snooze-return")'
const offer = 'document.querySelector(".effect-offer")'
const point = `(() => {
  const el = ${target}, r = el.getBoundingClientRect()
  const x = Math.round(r.x + r.width/2), y = Math.round(r.y + r.height/2)
  const hit = document.elementFromPoint(x,y)
  return {x,y,hit:hit.closest("button")?.textContent.trim() || hit.className}
})()`
type Point = { x: number; y: number; hit: string }

async function check(p: Profile, keyboard: boolean) {
  await p.waitFor(`typeof fixtureDue === "function" && !!${target} && !${target}.disabled &&
    document.fonts.status === "loaded" && !document.querySelector(".gt-connection")`)
  await p.center(target)
  if (keyboard) await p.eval(`${target}.focus({preventScroll:true})`)
  const before = await p.eval<Point>(point)
  assert.equal(before.hit, "Return now")
  await p.eval("fixtureDue(); true")
  await p.waitFor(`!!${offer} && JSON.parse(localStorage.effects).offered`)
  const visible = await p.eval<Point>(point)
  const controls = await p.eval(`(() => {
    const box = ${offer}.getBoundingClientRect()
    const bar = document.querySelector(".mn-phonebar")?.getBoundingClientRect()
    const buttons = [${target}, ...${offer}.querySelectorAll("button")]
    return {
      fits: document.documentElement.scrollWidth <= innerWidth && box.left >= 0 && box.right <= innerWidth &&
        box.top >= 0 && box.bottom <= (bar?.height ? bar.top : innerHeight),
      reachable: buttons.filter(b => {
        const r = b.getBoundingClientRect()
        return r.height >= 44 && r.width >= 44 && [r.top+2, r.bottom-2].every(y =>
          [r.left+3, r.right-3].every(x => b.contains(document.elementFromPoint(x,y))))
      }).map(b => b.textContent.trim()),
      sound: JSON.parse(localStorage.effects).sound,
      focus: document.activeElement === ${target},
    }
  })()`)
  console.log(p.name, JSON.stringify({ before, visible, controls }))
  const shot = async (label: string) => {
    if (shots && !keyboard) await p.driver.shot(join(shots, p.name.replaceAll(" ", "-") + "-" + label + ".png"))
  }
  await shot("offer")
  assert.deepEqual(visible, before, "The invitation moved or intercepted Return now")
  assert.deepEqual(controls, { fits: true, reachable: ["Return now", "Sound on", "Not now"], sound: false, focus: keyboard })
  // Use the original physical point. The snooze driver's normal wait for an overlay is intentionally absent.
  if (keyboard) await p.driver.key("Enter")
  else await p.driver.press(before.x, before.y)
  await p.waitFor('!!document.querySelector(".ib-snooze-trigger")', 3000)
  assert.ok(await p.eval(`!!${offer} && !JSON.parse(localStorage.effects).sound`))
  assert.deepEqual(await p.eval('eventsSeen.filter(e => e.type === "click").map(e => [e.target,e.trusted])'), [["Return now", true]])
  assert.deepEqual(await p.eval('JSON.parse(sessionStorage.returnTrace).filter(e => e.type==="operation").map(e => e.key)'),
    ["book:question:edition"])
  await shot("returned")
  if (keyboard) {
    await p.eval(`${offer}.querySelector("button").focus()`)
    await p.driver.key("Space")
    await p.waitFor(`!${offer} && JSON.parse(localStorage.effects).sound`, 3000)
  } else {
    // The phone bar hides when typing. Blurring on mousedown would put its
    // navigation under the pointer before the browser dispatches the click.
    const field = 'document.querySelector(".gask-part-input")'
    await p.eval(`${field}.focus({preventScroll:true}); true`)
    await p.center(field)
    await p.driver.type("Lighthouse cover")
    const decline = await p.eval<{ x: number; y: number }>(`(() => {
      const r = ${offer}.querySelectorAll("button")[1].getBoundingClientRect()
      return {x: Math.round(r.left+r.width/2), y: Math.round(r.top+r.height/2)}
    })()`)
    await p.driver.press(decline.x, decline.y)
    await p.waitFor(`!${offer}`, 3000)
    assert.ok(await p.eval(`document.activeElement === ${field} && ${field}.value === "Lighthouse cover" &&
      !JSON.parse(localStorage.effects).sound && eventsSeen.at(-1).type === "click" &&
      eventsSeen.at(-1).target === "Not now" && eventsSeen.at(-1).trusted`))
  }
  console.log(p.name, "one trusted Return now, one operation, sound off until separate consent")
}

const fixture = await soundFixture()
const failures: string[] = []
try {
  for (const engine of ["chromium", "webkit"] as const) {
    const bin = engine === "webkit" ? findWebKit().bin : findChromium()
    assert.ok(bin, engine + " required")
    for (const [width,height] of [[360,740],[390,844],[1440,900]] as const) {
      await withPhoneLifecycle(async life => {
        const profiles: Profile[] = []
        await openProfiles(life, engine, bin, width, height, fixture.url, observeReturns + ";" + traceGesture, profiles, ["pointer", "keyboard"])
        for (const [i,p] of profiles.entries()) {
          try { await check(p, i === 1) } catch (error) {
            console.error(p.name, error)
            failures.push(p.name)
          }
        }
      })
    }
  }
} finally { await fixture.close() }
assert.deepEqual(failures, [])
