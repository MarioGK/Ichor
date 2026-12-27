import { hasInbox } from "../decisions.ts"
import { liveSnapshot, projectHeard, questHeard } from "../live.ts"
import { parseRoute } from "../routes.ts"
import { where } from "../where.ts"
import { POWER, prefs, reducedMotion } from "./prefs.ts"
import { MOMENT_INFO, type MomentDetail } from "./types.ts"

export function inboxCandidate(d: MomentDetail) {
  if (d.sample || (d.name !== "wound" && d.name !== "back" && d.name !== "stuck")) return false
  if (parseRoute(where()).at !== "inbox") return false
  const page = document.querySelector(".ib-page")
  return !!page && !page.closest('[hidden], [inert], [aria-hidden="true"], [data-hidden="true"]')
    && page.checkVisibility?.({ visibilityProperty: true }) !== false
}

export function inboxAccess(d: MomentDetail) {
  const live = liveSnapshot()
  const quest = d.questId && questHeard(d.questId)
  if (!quest || !projectHeard(quest.project) || (d.project && quest.project !== d.project)) return false
  const project = live.project.find(p => p.id === quest.project)
  return !!project && hasInbox(live.me, [project])
}

// Pixel art belongs to the same foreground row as its words. Queued pictures
// start when mounted and disappear with their caption, with no frame timers.
export function illustrateInbox(node: HTMLElement, d: MomentDetail) {
  const canvas = document.createElement("canvas")
  canvas.width = 80
  canvas.height = 32
  canvas.setAttribute("aria-hidden", "true")
  // Keep the destination and body from the shared caption. A finding
  // without a state change gets its event name in the same heading slot.
  if (!node.querySelector("[data-effect-state]")) {
    const title = document.createElement("strong")
    title.textContent = MOMENT_INFO[d.name].label
    const text = document.createElement("span")
    text.dataset.effectText = ""
    text.textContent = node.textContent
    node.replaceChildren(title, text)
  }
  node.className = "inbox-moment"
  node.prepend(canvas)
  const c = canvas.getContext("2d")
  if (!c) return
  const palette = getComputedStyle(document.documentElement)
  const color = (name: string) => palette.getPropertyValue("--" + name).trim()
  const light = color("bad-bright"), blood = color("blood-bright"), shadow = color("bad-border"), silver = color("text")
  const rect = (ink: string, x: number, y: number, w: number, h: number) => {
    c.fillStyle = ink
    c.fillRect(x, y, w, h)
  }
  for (let side = 0; side < 2; side++) {
    c.save()
    if (side) { c.translate(80,0); c.scale(-1,1) }
    // Stepped pinions flank the return, broken stone flanks the fracture.
    for (let i = 0; i < 6; i++) {
      const y = d.name === "back" ? 3 + 3*i : 15 - (i%3)
      const x = d.name === "back" ? 3 + 3*i : 2 + 4*i
      rect(shadow,x,y,d.name === "back" ? 18 - i*2 : 3,d.name === "back" ? 4 : 2 + i%3*2)
      rect(i > 3 ? light : blood,x,y,d.name === "back" ? 18 - i*2 : 2,1)
    }
    for (let i = 0; i < 5; i++) rect(i%2 ? blood : light,6+i*5,24+(i*7)%5,1,1)
    c.restore()
  }
  if (d.name === "stuck") {
    for (let x = 26; x <= 52; x += 5) {
      rect(shadow,x,4,3,22)
      rect(light,x,4,1,20)
      rect(blood,x+1,26,1,2)
    }
    for (const y of [7,19]) {
      rect(blood,22,y,36,4)
      rect(light,22,y,36,1)
      for (let x=24; x<=54; x+=10) rect(silver,x,y+1,2,2)
    }
  } else if (d.name === "back") {
    for (let i = 0; i < 6; i++) {
      rect(silver,25+i*2,12-i*2,5,3)
      rect(light,25+i*2,13+i*2,5,3)
    }
    rect(light,29,11,22,5)
    rect(silver,29,11,22,2)
    for (let i = 0; i < 5; i++) rect(i<2 ? light : blood,47+2*i,12+i*3,6,5)
  } else {
    for (let i = 0; i < 14; i++) {
      const x = 46-i+(i%5===0 ? 3 : 0)
      const w = Math.min(13,5+i*2, 30-i*2)
      rect(shadow,x-w-3,2+i*2,w,2)
      rect(blood,x+1,2+i*2,w,2)
      rect(light,x-5,2+i*2,2,2)
      rect(silver,x+1,2+i*2,1,2)
    }
  }
  node.dataset.strength = prefs().strength
  if (reducedMotion() || !POWER[prefs().strength]) node.dataset.still = ""
}
