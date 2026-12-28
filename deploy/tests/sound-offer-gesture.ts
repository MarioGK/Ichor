/** Copy this file, sound-offer-fixture.ts and inbox-snooze-browser.ts unchanged to the shipped tree. */
import assert from "node:assert/strict"
import { findChromium } from "../page-kit.ts"
import { findWebKit } from "../phone-webkit.ts"
import { withPhoneLifecycle } from "../phone-lifecycle.ts"
import { observeReturns, openProfiles, type Profile } from "./inbox-snooze-browser.ts"
import { soundFixture, traceGesture } from "./sound-offer-fixture.ts"

type Point = { x: number; y: number }
type Row = { type: string; target: string; trusted: boolean; ms: number; focus: string; offerHit: boolean; prefs: string | null }
const early = 'document.querySelector(".ib-snooze-return")'
const field = 'document.querySelector(".gask-part-input")'
const on = 'document.querySelector(".effect-offer button")'
const decline = 'document.querySelectorAll(".effect-offer button")[1]'
const calm = 'document.querySelectorAll(".strength-group button")[1]'
const prefs = 'JSON.parse(localStorage.effects || "{}")'
const draft = "Lighthouse cover"

async function ready(p: Profile) {
  await p.waitFor(`typeof window.fixtureDue === "function" && !!${early} && !${early}.disabled &&
    !!${field} && document.fonts.status === "loaded" && !document.querySelector(".gt-connection")`)
}
async function settings(p: Profile) {
  await p.eval('location.hash = "settings/effects"')
  await p.waitFor(`${calm}?.textContent === "Calm" && !document.querySelector(".app[data-pending]")`)
  await p.center(calm)
}
async function persisted(p: Profile, sound: boolean) {
  if (await p.eval('!!document.querySelector(".fx-page")')) await p.eval('location.hash = "inbox"')
  await ready(p)
  await p.driver.reload()
  await ready(p)
  await p.eval("window.fixtureDue(); window.framesChecked = false; requestAnimationFrame(() => requestAnimationFrame(() => window.framesChecked = true)); true")
  await p.waitFor("window.framesChecked")
  assert.ok(await p.eval(`!${on} && ${prefs}.offered === true && ${prefs}.sound === ${sound}`))
  console.log(p.name, "reloaded, repeated delivery", await p.eval(prefs))
}
async function deliberate(p: Profile, enable: boolean, calibrate?: (point: Point) => void) {
  await p.eval("window.fixtureDue(); true")
  await p.waitFor(`${on}?.innerText.trim() === "Sound on" && ${decline}?.innerText.trim() === "Not now" &&
    ${prefs}.offered && ${prefs}.sound === false && document.fonts.status === "loaded"`)
  const point = await p.eval<Point>(`(() => {
    const b = ${on}, r = b.getBoundingClientRect()
    const x = Math.round(r.left + r.width/2), y = Math.round(r.top + r.height/2)
    if (!b.contains(document.elementFromPoint(x,y))) throw Error("Sound on not hittable")
    return {x,y}
  })()`)
  calibrate?.(point)
  await p.activate(enable ? on : decline, enable ? "Sound on" : "Not now")
  await p.waitFor(`!${on} && ${prefs}.sound === ${enable}`)
  assert.deepEqual(await p.eval('eventsSeen.filter(e => e.type==="click").map(e => [e.target,e.trusted])'),
    [[enable ? "Sound on" : "Not now", true]])
  console.log(p.name, "Sound on center", point, await p.eval(prefs), await p.eval("JSON.stringify(eventsSeen)"))
  await persisted(p, enable)
}

async function checkSequence(p: Profile, start: string, due: string, label: string) {
  await p.waitFor('eventsSeen.some(e => e.type === "click")', 2000)
  const rows = await p.eval<Row[]>("eventsSeen")
  const press = rows.findIndex(e => e.type === start)
  const finish = rows.findIndex(e => e.type === due)
  const delivery = rows.findIndex(e => e.type === "due")
  const click = rows.findIndex(e => e.type === "click")
  assert.ok(press >= 0 && finish >= press && delivery > finish && click > delivery, "delivery between press and click")
  assert.equal(rows[delivery]!.prefs, null)
  assert.ok(rows.every(e => e.trusted))
  assert.equal(rows[press]!.target, label)
  assert.equal(rows[finish]!.target, label)
  console.log(p.name, due + " to click (ms)", rows[click]!.ms - rows[finish]!.ms)
  if (start === "touchstart") {
    for (const type of ["pointerdown", "pointerup", "mousedown", "mouseup"])
      assert.deepEqual(rows.filter(e => e.type === type).map(e => e.target), [label], type)
    assert.ok(rows.findIndex(e => e.type === "mousedown") > delivery)
  }
  assert.deepEqual(rows.filter(e => e.type === "click").map(e => e.target), [label])
  assert.ok(!rows.slice(delivery, click + 1).some(e => e.offerHit), "offer became a hit target during the gesture")
  assert.ok(!rows.some(e => e.focus === "Sound on" || e.focus === "Not now"))
  assert.ok(await p.eval(`!${prefs}.sound`))
}

async function race(p: Profile, point: Point, mobile: boolean, inbox: boolean) {
  const target = inbox ? early : calm
  if (inbox) {
    // At 360px focusing the editor releases the sticky question actions.
    // Enter editing layout before activate measures the trusted tap point.
    await p.eval(`${field}.focus({preventScroll:true})`)
    await p.activate(field, "enter draft")
    await p.waitFor(`document.activeElement === ${field}`)
    await p.driver.type(draft)
    await p.waitFor(`${field}.value === "${draft}"`)
  } else await settings(p)
  // Place only the intended control at the measured overlap. Keep Feast, its
  // stacking order, layout, hit testing and the native input pipeline untouched.
  const { x, y } = point
  await p.eval(`(() => {
    const b = ${target}, r = b.getBoundingClientRect()
    b.focus({preventScroll:true})
    const w = Math.min(r.width, innerWidth - 16)
    const left = Math.max(0, Math.min(innerWidth-w, ${x}-w/2)), top = ${y}-r.height/2
    Object.assign(b.style, {position:"fixed", width:w+"px", height:r.height+"px", left:left+"px", top:top+"px"})
    // Container queries can establish a containing block for fixed descendants.
    const placed = b.getBoundingClientRect()
    b.style.left = left + (left - placed.left) + "px"
    b.style.top = top + (top - placed.top) + "px"
  })()`)
  await p.waitFor(`${target}.contains(document.elementFromPoint(${x},${y})) && document.activeElement === ${target}`)
  const due = mobile ? "touchend" : "mousedown"
  await p.eval(`window.arm("${due}")`)
  await p.driver.press(x,y)
  await checkSequence(p, mobile ? "touchstart" : "pointerdown", due, inbox ? "Return now" : "Calm")
  if (inbox) {
    await p.waitFor('!!document.querySelector(".ib-snooze-trigger")')
    assert.equal(await p.eval(`${field}.value`), draft)
    assert.ok(await p.eval(`!${prefs}.sound && !document.activeElement.closest(".effect-offer")`))
    assert.deepEqual(await p.eval('JSON.parse(sessionStorage.returnTrace).filter(e => e.type==="operation").map(e => e.key)'),
      ["book:question:edition"])
  } else assert.equal(await p.eval(`${calm}.getAttribute("aria-pressed")`), "true")
}

async function keyboard(p: Profile, code: "Enter" | "Space") {
  await settings(p)
  await p.eval(`${calm}.focus(); window.arm("keydown")`)
  await p.driver.key(code)
  await checkSequence(p, "keydown", "keydown", "Calm")
  assert.ok(await p.eval(`document.activeElement === ${calm} && ${prefs}.strength === "calm" &&
    eventsSeen.some(e => e.type === "keyup" && e.target === "Calm")`))
}

async function cancel(p: Profile) {
  await settings(p)
  const { x, y } = await p.eval<Point>(`(() => {
    const r = ${calm}.getBoundingClientRect()
    window.arm("mousedown")
    return {x:Math.round(r.left+r.width/2),y:Math.round(r.top+r.height/2)}
  })()`)
  await p.driver.dragOff(x,y)
  assert.ok(await p.eval(`eventsSeen.some(e => e.type==="due" && e.trusted && e.target==="Calm") &&
    eventsSeen.some(e => e.type==="mouseup" && e.trusted && e.target!=="Calm") &&
    !eventsSeen.some(e => e.type==="click" && e.target==="Calm") && !${prefs}.sound && ${calm}.getAttribute("aria-pressed")==="false"`))
  await p.activate(calm, "new gesture after cancelled press")
  assert.ok(await p.eval(`${prefs}.strength === "calm" && !${prefs}.sound &&
    eventsSeen.filter(e => e.type==="click" && e.target==="Calm").length === 1`))
}

const fixture = await soundFixture()
const failures: string[] = []
try {
  for (const engine of ["chromium","webkit"] as const) {
    const bin = engine === "webkit" ? findWebKit().bin : findChromium()
    if (!bin) { failures.push(engine + " required engine unavailable"); continue }
    for (const [width,height] of [[360,740],[390,844],[1440,900]] as const) {
      const mobile = width < 500
      let point: Point | undefined
      const cases: Record<string, (p: Profile) => Promise<unknown>> = {
        enable: p => deliberate(p, true, measured => { point = measured }),
        inbox: p => { assert.ok(point); return race(p,point,mobile,true) },
        effects: p => { assert.ok(point); return race(p,point,mobile,false) },
        Enter: p => keyboard(p,"Enter"),
        Space: p => keyboard(p,"Space"),
        decline: p => deliberate(p,false),
        settings: async p => {
          await settings(p)
          for (const enabled of [true,false]) {
            await p.activate('document.querySelector(".fx-sound")', "toggle Sound")
            assert.equal(await p.eval(`${prefs}.sound`), enabled)
            await persisted(p,enabled)
            if (enabled) await settings(p)
          }
        },
      }
      if (!mobile) cases.cancel = cancel
      for (const [name, run] of Object.entries(cases)) {
        const label = [engine,width,height,name].join(" ")
        try {
          await withPhoneLifecycle(async life => {
            const profiles: Profile[] = []
            await openProfiles(life,engine,bin,width,height,fixture.url,observeReturns + ";" + traceGesture,profiles,[name])
            const p = profiles[0]!
            try {
              await ready(p)
              assert.ok(await p.eval(`innerWidth === ${width} && innerHeight === ${height} && !localStorage.getItem("effects")`))
              await run(p)
            } finally {
              console.log(label, await p.eval(`JSON.stringify({events:eventsSeen,returns:sessionStorage.returnTrace,
                prefs:localStorage.effects,draft:${field}?.value,focus:document.activeElement?.className})`).catch(String))
            }
          })
          console.log(label, "passed")
        } catch (error) {
          console.error(label,error)
          failures.push(label + " " + String(error).slice(0,200))
        }
      }
    }
  }
} finally { await fixture.close() }
assert.deepEqual(failures, [], "sound offer browser evidence")
