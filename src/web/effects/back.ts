import type { Quest } from "../../types.ts"
import { onHello } from "../live.ts"
import { captionNews } from "./caption-queue.ts"
import { newsSince, type News } from "./happened.ts"
import { metMoment } from "./met.ts"
import { questPlace, visibleBox } from "./places.ts"
import { POWER, prefs, reducedMotion } from "./prefs.ts"
import { offerSound } from "./say.ts"
import { playMomentSound, soundEligible } from "./sound-lazy.ts"

const KEY = "effects-here", AWAY = 60_000, STEP = 380, LONG = 1100, MOST = 5
const quiet = () => document.hidden || !document.hasFocus() || reducedMotion() || POWER[prefs().strength] === 0
const typing = () => !!document.activeElement?.closest?.('input, textarea, select, [contenteditable="true"], [contenteditable=""]')
const foreground = () => !!document.querySelector("#effect:not([data-still])")

type ReturnNews = News & { silent: boolean }
let waiting: ReturnNews[] = []
const returning = (n: News): ReturnNews => ({ ...n, silent: !soundEligible() })

let looking: ReturnType<typeof setTimeout> | undefined
let ending: ((e?: Event) => void) | undefined
const lit = new Set<string>()

const claimed = new Set<string>()
export function claimNews(id: string, delivery: boolean) {
  if (delivery) {
    lit.add(id)
    if (waiting.some(n => n.quest === id)) waiting = waiting.filter(n => n.quest !== id)
  } else {
    claimed.add(id)
    if (waiting.some(n => n.quest === id && n.kind !== "live")) waiting = waiting.filter(n => n.quest !== id || n.kind === "live")
  }
}
const unclaimed = (n: News) => !(n.kind === "live" ? lit : claimed).has(n.quest) && !waiting.some(w => w.quest === n.quest)

const here = () => { try { return Number(localStorage.getItem(KEY)) || undefined } catch { return undefined } }
const stay = () => { if (!document.hidden) try { localStorage.setItem(KEY, String(Date.now())) } catch {} }

type Light = { el: Element; again: () => Element | null; live: number; you: number; part: number }

function places(list: readonly News[]): { lights: Light[]; found: Set<string> } {
  const lights = new Map<Element, Light>(), found = new Set<string>()
  for (const n of list) {
    const p = questPlace(n.quest)
    if (!p) continue
    found.add(n.quest)
    const l = lights.get(p) ?? { el: p, again: () => questPlace(n.quest), live: 0, you: 0, part: 0 }
    l[n.kind]++
    lights.set(p, l)
  }
  return { lights: [...lights.values()], found }
}

function play(lights: Light[], silent: boolean) {
  ending?.(new Event("again"))
  const live = lights.filter(l => l.live).slice(0, MOST), rest = lights.filter(l => !l.live).slice(0, 4)
  const box = document.createElement("div"), strength = prefs().strength
  box.className = "back-lights"
  box.setAttribute("aria-hidden", "true")
  document.documentElement.append(box)
  const shown: { node: HTMLElement; light: Light; was?: string }[] = []
  let frame = 0, over: ReturnType<typeof setTimeout> | undefined

  const follow = () => {
    for (const s of shown) {
      if (!s.light.el.isConnected) s.light.el = s.light.again() ?? s.light.el
      const r = s.light.el.getBoundingClientRect(), is = `${r.left},${r.top},${r.width},${r.height}`
      if (is === s.was) continue
      s.was = is
      const b = visibleBox(s.light.el)
      s.node.style.visibility = b ? "visible" : "hidden"
      if (!b) continue
      const w = Math.round(b.visible.width), h = Math.round(b.visible.height)
      if (s.node.dataset.size !== `${w}x${h}`) { s.node.dataset.size = `${w}x${h}`; s.node.style.width = `${w}px`; s.node.style.height = `${h}px` }
      s.node.style.transform = `translate(${b.visible.left}px, ${b.visible.top}px)`
    }
    frame = requestAnimationFrame(follow)
  }
  const add = (light: Light, delay: number) => {
    const node = document.createElement("div"), tone = light.live ? "live" : light.you ? "you" : "part"
    node.className = "back-light"
    node.dataset.tone = tone
    const ring = node.appendChild(document.createElement("i")), shine = node.appendChild(document.createElement("b"))
    const full = tone === "part" ? .6 : strength === "calm" ? .7 : 1, wide = strength === "wild" ? 1.05 : 1.02
    const time = { delay, duration: LONG, easing: "cubic-bezier(.2, .7, .2, 1)", fill: "both" as const }
    ring.animate([{ opacity: 0, transform: `scale(${wide})` }, { opacity: full, transform: "scale(1)", offset: .18 }, { opacity: full, transform: "scale(1)", offset: .64 }, { opacity: 0, transform: "scale(1)" }], time)
    if (tone === "part") shine.remove()
    else shine.animate([{ opacity: 0, transform: "translateX(-100%)" }, { opacity: full, transform: "translateX(-35%)", offset: .18 }, { opacity: 0, transform: "translateX(108%)", offset: .72 }, { opacity: 0, transform: "translateX(110%)" }], time)
    box.append(node)
    shown.push({ node, light })
  }
  live.forEach((l, i) => add(l, i * STEP))
  for (const l of rest) add(l, live.length * STEP)
  follow()
  const sound = live.length && !silent && !typing() ? playMomentSound("live", .5) : undefined

  const end = (e?: Event) => {
    if (ending !== end) return
    ending = undefined
    cancelAnimationFrame(frame)
    clearTimeout(over)
    for (const e of ["pointerdown", "wheel", "keydown", "hashchange"]) removeEventListener(e, end, true)
    sound?.stop()
    box.remove()
    if (!e && live.length && !document.hidden) offerSound()
  }
  ending = end
  for (const e of ["pointerdown", "wheel", "keydown", "hashchange"]) addEventListener(e, end, { capture: true, passive: true })
  over = setTimeout(() => end(), live.length * STEP + LONG * 1.6 + 80)
}

function look(ms = 4000) {
  clearTimeout(looking)
  if (!waiting.length || document.hidden) return
  if (!POWER[prefs().strength]) return
  const until = performance.now() + ms
  let before = -1
  const again = () => {
    looking = undefined
    if (document.hidden || !waiting.length) return
    if (typing() || foreground()) {
      if (performance.now() < until) looking = setTimeout(again, 240)
      return
    }
    if (quiet()) { waiting.forEach(captionNews); return }
    const { lights, found } = places(waiting)
    if (lights.length && lights.length === before) {
      waiting.forEach(captionNews)
      for (const n of waiting) if (found.has(n.quest) && n.kind === "live") { lit.add(n.quest); metMoment("delivered", "seen") }
      const silent = waiting.some(n => found.has(n.quest) && n.kind === "live" && n.silent)
      waiting = waiting.filter(n => n.kind === "live" && !found.has(n.quest))
      play(lights, silent)
      return
    }
    before = lights.length
    if (performance.now() < until) looking = setTimeout(again, 160)
    else { waiting.forEach(captionNews); waiting = waiting.filter(n => n.kind === "live") }
  }
  looking = setTimeout(again, 240)
}

let quests: () => Iterable<Quest> = () => []
export function playWhenBack(all: () => Iterable<Quest>) {
  quests = all
  let first = true
  onHello(h => {
    const last = here(), away = last !== undefined && Date.now() - last > AWAY
    const list = newsSince(quests(), h.feast, away ? last : undefined).filter(unclaimed)
    if (first || h.reconnect) waiting.push(...list.map(returning))
    first = false
    if (!document.hidden) { stay(); look(15_000) }
  })
  function back() {
    if (document.hidden || !document.hasFocus()) return
    const last = here()
    if (last !== undefined && Date.now() - last > AWAY)
      waiting.push(...newsSince(quests(), undefined, last).filter(unclaimed).map(returning))
    claimed.clear()
    stay()
    look()
  }
  addEventListener("blur", () => ending?.(new Event("away")))
  addEventListener("focus", back)
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) { ending?.(new Event("away")); try { localStorage.setItem(KEY, String(Date.now())) } catch {}; return }
    back()
  })
  addEventListener("hashchange", () => { if (waiting.length) look(1500) })
  let still: ReturnType<typeof setTimeout> | undefined
  addEventListener("scroll", () => {
    if (!waiting.length) return
    clearTimeout(still)
    still = setTimeout(() => look(600), 120)
  }, { capture: true, passive: true })
  addEventListener("pagehide", stay)
  let heartbeat: ReturnType<typeof setInterval> | undefined
  const heartbeatForPage = () => {
    clearInterval(heartbeat)
    if (!document.hidden) heartbeat = setInterval(stay, 30_000)
  }
  document.addEventListener("visibilitychange", heartbeatForPage)
  const firstPage = onHello(() => { firstPage(); setTimeout(heartbeatForPage, 250) })
}
