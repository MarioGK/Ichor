import { writeFileSync } from "node:fs"
import { launchPage } from "../page-kit.ts"
import { WebKitBrowser } from "../phone.ts"
import type { PhoneLifecycle } from "../phone-lifecycle.ts"

export const zone = "America/New_York"
export type Engine = "chromium" | "webkit"
type Driver = {
  eval<T = unknown>(expression: string): Promise<T>
  wait(expression: string, label: string, ms: number): Promise<unknown>
  press(x: number, y: number): Promise<void>
  key(code: "Enter" | "Space"): Promise<void>
  dragOff(x: number, y: number): Promise<void>
  type(text: string): Promise<void>
  offline(value: boolean): Promise<void>
  reload(): Promise<void>
  shot(path: string): Promise<void>
}

export class Profile {
  stage = "open"
  constructor(readonly name: string, readonly driver: Driver) {}
  mark(stage: string) {
    this.stage = stage
    console.log(this.name, stage)
  }
  eval<T = unknown>(expression: string) { return this.driver.eval<T>(expression) }
  async waitFor(expression: string, ms = 10_000) {
    await this.driver.wait(expression, this.name + " " + this.stage, ms)
  }
  async center(target: string) {
    await this.waitFor(`!!(${target}) && !document.querySelector('.app > main')?.getAnimations().length`)
    await this.eval(`(${target}).scrollIntoView({block:"center", behavior:"instant"})`)
  }
  async activate(target: string, stage: string) {
    this.mark(stage)
    await this.waitFor(`!!(${target}) && !(${target}).disabled`)
    await this.center(target)
    // Layout can change after scrolling, a live update, or focus leaving the editor.
    // Require consecutive samples at the same hit-tested point before dispatch.
    await this.eval("window.lastHit = null; window.trustedClick = false")
    const ready = `(() => {
      const el = ${target}
      if (!el || el.disabled) return false
      const r = el.getBoundingClientRect()
      const x = Math.round(r.left + r.width / 2), y = Math.round(r.top + r.height / 2)
      const hit = document.elementFromPoint(x,y), prior = window.lastHit
      const ok = r.height >= 44 && r.left >= 0 && r.right <= innerWidth && el.contains(hit)
      const coveredByOffer = !el.contains(hit) && !!hit?.closest(".effect-offer")
      window.lastHit = {x,y,ok,coveredByOffer,height:r.height,hit:hit?.outerHTML.slice(0,160)}
      if (!ok || !prior?.ok || prior.x !== x || prior.y !== y) return false
      el.addEventListener("click", e => { window.trustedClick = e.isTrusted }, {capture:true, once:true})
      return true
    })()`
    // A linked delivery can cover Return now for 15s. Wait only for a real
    // obstruction before dispatch. Never retry a gesture or edit its trace.
    const point = () => this.eval<{ x: number; y: number; coveredByOffer: boolean }>("window.lastHit")
    await this.waitFor(`${ready} || window.lastHit?.coveredByOffer`)
    let hit = await point()
    if (hit.coveredByOffer) {
      console.log(this.name, stage, "waiting for the sound offer to close")
      await this.waitFor('!document.querySelector(".effect-offer")', 20_000)
      await this.center(target)
      await this.waitFor(ready)
      hit = await point()
    }
    await this.driver.press(hit.x, hit.y)
    await this.waitFor("window.trustedClick === true")
  }
}

export async function openProfiles(life: PhoneLifecycle, engine: Engine, bin: string, width: number, height: number,
  url: string, script: string, profiles: Profile[], tokens = ["first", "second", "other"]) {
  const mobile = width < 500
  const wk = engine === "webkit" ? await WebKitBrowser.launch(bin, life) : undefined
  for (const token of tokens) {
    const name = `${engine} ${width}x${height} ${token}`
    console.log(name, "open")
    let driver: Driver
    if (wk) {
      const p = await wk.newPage({ active: true })
      // The WebKit process and all of its ephemeral contexts belong to life.
      // PageHandle exposes tap but no desktop mouse or document preload. Contexts
      // are created serially, so the last proxy belongs to this profile alone.
      const pageProxyId = [...wk["pagePrefs"].keys()].at(-1)!
      await p.setViewport(width, height, "dark", false, mobile)
      await p.setCookie("ichor", token, url)
      await p.navigate(url + "/health")
      const load = async () => {
        await wk["sendTarget"](pageProxyId, "Page.setTimeZone", { timeZone: zone })
        await wk["sendTarget"](pageProxyId, "Page.setBootstrapScript", { source: script })
        await p.navigate(url + "/inbox")
      }
      await load()
      driver = {
        eval: p.eval, wait: p.waitFor, reload: load,
        async press(x, y) {
          if (mobile) return p.touchTap!(x, y)
          for (const type of ["down", "up"])
            await wk["send"]("Input.dispatchMouseEvent", { type, x, y, button: "left", buttons: type === "down" ? 1 : 0,
              modifiers: 0, clickCount: 1 }, { pageProxyId })
        },
        async key(code) {
          const enter = code === "Enter"
          for (const type of ["keyDown", "keyUp"])
            await wk["send"]("Input.dispatchKeyEvent", { type, code, key: enter ? "Enter" : " ",
              windowsVirtualKeyCode: enter ? 13 : 32, modifiers: 0, isKeypad: false,
              text: type === "keyDown" ? enter ? "\r" : " " : "" }, { pageProxyId })
        },
        async dragOff(x, y) {
          for (const type of ["down", "move", "up"])
            await wk["send"]("Input.dispatchMouseEvent", { type, x: type === "down" ? x : 2,
              y: type === "down" ? y : 2, button: "left", buttons: type === "up" ? 0 : 1,
              modifiers: 0, clickCount: 1 }, { pageProxyId })
        },
        async type(text) { await wk["sendTarget"](pageProxyId, "Page.insertText", { text }) },
        async offline(offline) { await wk["sendTarget"](pageProxyId, "Network.setEmulateOfflineState", { offline }) },
        async shot(path) { writeFileSync(path, await p.picture!()) },
      }
    } else {
      const p = await launchPage({ chromeBin: bin, viewport: { width, height, mobile, touch: mobile } })
      life.own(() => p.close())
      await p.cdp("Emulation.setTimezoneOverride", { timezoneId: zone })
      await p.cdp("Page.addScriptToEvaluateOnNewDocument", { source: script })
      await p.cdp("Network.setCookie", { name: "ichor", value: token, url })
      await p.goto(url + "/inbox")
      driver = {
        eval: <T>(expr: string) => p.eval<T>(expr), wait: (expr, label, timeout) => p.waitFor(expr, { label, timeout }),
        offline: value => p.setNetwork(value ? "offline" : "online"),
        reload: () => p.reload(), shot: async path => { await p.shot(path) },
        key: code => p.press(code),
        async dragOff(x, y) {
          for (const type of ["mousePressed", "mouseMoved", "mouseReleased"])
            await p.cdp("Input.dispatchMouseEvent", { type, x: type === "mousePressed" ? x : 2,
              y: type === "mousePressed" ? y : 2, button: "left", buttons: type === "mouseReleased" ? 0 : 1, clickCount: 1 })
        },
        async type(text) { await p.cdp("Input.insertText", { text }) },
        async press(x, y) {
          if (mobile) return p.tap([x, y])
          for (const type of ["mousePressed", "mouseReleased"])
            await p.cdp("Input.dispatchMouseEvent", { type, x, y, button: "left", buttons: type === "mousePressed" ? 1 : 0, clickCount: 1 })
        },
      }
    }
    profiles.push(new Profile(name, driver))
  }
}

// Observe the actual transport, including duplicate sends that would converge to the same user document.
export const observeReturns = `(() => {
  const send = WebSocket.prototype.send
  const record = row => {
    const rows = JSON.parse(sessionStorage.returnTrace || "[]")
    rows.push({ ...row, time: performance.now(), focus: document.activeElement?.className })
    sessionStorage.returnTrace = JSON.stringify(rows)
  }
  WebSocket.prototype.send = function(data) {
    const result = send.call(this, data)
    if (typeof data === "string" && data.startsWith("{")) {
      const op = JSON.parse(data)
      if (op.order === "inbox.snooze" && op.trigger === null) record({ type:"operation", key:op.key, project:op.project })
    }
    return result
  }
  for (const type of ["pointerdown","touchstart","pointerup","touchend","mousedown","mouseup","click"]) {
    addEventListener(type, e => {
      const b = e.target.closest?.(".ib-snooze-return,.effect-offer button")
      if (!b) return
      const point = e.changedTouches?.[0] ?? e
      record({ type, trusted:e.isTrusted, label:b.textContent.trim(), x:point.clientX, y:point.clientY,
        pointer:e.pointerType, effects:localStorage.getItem("effects") })
    }, true)
  }
})()`
