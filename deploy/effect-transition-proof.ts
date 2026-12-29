import { fakeLive, god, leader, quest } from "./fake-live.ts"

type Browser = {
  goto(url: string): Promise<void>
  setMotion(mode: "normal" | "reduced"): Promise<void>
  eval<T>(expr: string): Promise<T>
  waitFor(expr: string, label: string, timeout?: number): Promise<void>
}
type Row = {
  id: string; label: string; headline?: string; body: string; start: number; ms: number
  placement?: string; contrast: number; lines: number; scrolled?: number; error?: string
}
type Scene = { name: string; id: string; still: boolean; at: number }
type Batch = { rows: Row[]; scenes: Scene[]; duplicates: string[] }
type Expected = [number, string, RegExp, headline?: string]

// Observe the app's additions and removals, including short-lived duplicates between screenshots.
const observe = String.raw`(() => {
  const probe = window.proof = { rows: [], scenes: [], duplicates: [] }
  const mounted = new Map()
  const selector = "[data-effect-caption]"
  new MutationObserver(records => {
    for (const r of records) {
      for (const el of r.removedNodes) {
        const row = mounted.get(el)
        if (row) {
          row.ms = performance.now() - row.start - (row.pausedMs ?? 0)
          mounted.delete(el)
        }
      }
      for (const el of r.addedNodes) {
        if (r.target.closest?.(".effect-live-status") && el.textContent)
          probe.duplicates.push(el.textContent)
        if (!(el instanceof HTMLElement)) continue
        if (el.matches(".effect-scene, .quest-reaction-overlay")) {
          probe.scenes.push({ id: el.dataset.questId, name: el.dataset.name, still: !!el.dataset.still, at: performance.now() })
          for (const status of el.querySelectorAll("[role=status]"))
            if (!status.closest("[aria-hidden=true]")) probe.duplicates.push(status.textContent)
        }
        // Chat reuses the interactive card across queue entries. The shared log
        // adds one complete announcement per occurrence, even for identical text.
        if (el.matches(".effect-live-status") && r.target.matches?.(".effect-captions")) {
          const row = { start: performance.now(), ms: 0, pendingDetails: true }
          probe.rows.push(row)
          mounted.set(el, row)
          continue
        }
        if (!el.matches(selector)) continue
        if (el.hasAttribute("data-god-caption")) {
          if (document.querySelectorAll(selector).length > 1) probe.duplicates.push(el.textContent)
          continue
        }
        const label = el.querySelector("strong[data-effect-state]")?.textContent.trim()
        const copy = el.cloneNode(true)
        copy.querySelector("strong[data-effect-state]")?.remove()
        const row = { id: el.dataset.quest, label, body: copy.textContent.trim(), start: performance.now(), ms: 0 }
        probe.rows.push(row)
        mounted.set(el, row)
      }
    }
  }).observe(document.body.parentElement, { childList: true, subtree: true })

  const luminance = color => {
    const rgb = color.match(/[\d.]+/g).map(Number)
    if (rgb.length > 3 && rgb[3] < 1) throw Error("Translucent caption color " + color)
    const [r,g,b] = rgb.map(v => v / 255).map(v => v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4)
    return .2126*r + .7152*g + .0722*b
  }
  const contrast = el => {
    let bg = el
    while (getComputedStyle(bg).backgroundColor === "rgba(0, 0, 0, 0)") bg = bg.parentElement
    const a = luminance(getComputedStyle(el).color), b = luminance(getComputedStyle(bg).backgroundColor)
    return (Math.max(a,b)+.05)/(Math.min(a,b)+.05)
  }
  window.inspectRows = () => {
    for (const [notice,row] of mounted) {
      const chat = notice.matches(".effect-live-status")
      const el = chat ? document.querySelector("[data-god-caption]") : notice
      if (chat) {
        // The log updates synchronously. React can still show the previous
        // folded card until its next commit. Never open that card for this row.
        if (row.pendingDetails && el?.dataset.quest !== "q" + notice.textContent.match(/#(\d+)\b/)?.[1]) continue
        if (!el || document.querySelectorAll(selector).length !== 1) throw Error("Expected one chat update")
        if (!row.pendingDetails) {
          if (el.dataset.quest !== row.id) throw Error("Chat changed without an announcement")
          continue
        }
        const editor = document.querySelector(".gchat .write textarea")
        if (document.activeElement !== editor) throw Error("Chat update moved composer focus")
        if (el.dataset.godCaption === "card" || (el.dataset.godCaption === "folded" && el.hasAttribute("data-crowded"))) {
          // Queue changes can land just before a poll. A fractional entrance
          // translation can round a 44px DOMRect short. Keep the row pending
          // until the rendered endpoint, without restarting its reading clock.
          const { opacity, transform } = getComputedStyle(el)
          if (opacity !== "1" || (transform !== "none" && !new DOMMatrix(transform).isIdentity)) continue
          const rect = el.getBoundingClientRect()
          const head = el.closest(".gchat-head").getBoundingClientRect()
          row.placement = el.dataset.godCaption
          if (rect.left < 0 || rect.right > innerWidth || rect.top < 0 || rect.bottom > innerHeight)
            throw Error("Chat update outside viewport " + el.dataset.quest)
          if (row.placement === "folded" && (rect.top < head.top || rect.bottom > head.bottom ||
              rect.left < head.left || rect.right > head.right)) throw Error("Compact update outside header")
          if (!el.querySelector("button[data-god-caption-toggle]") || !el.querySelector("button[data-god-caption-dismiss]"))
            throw Error("Missing chat action " + el.dataset.quest)
          for (const button of el.querySelectorAll("button")) {
            const r = button.getBoundingClientRect()
            const hit = document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)
            if (r.width < 44 || r.height < 44 || !button.contains(hit))
              throw Error("Unreachable chat control " + button.className + " " + el.dataset.quest +
                " " + row.placement + " " + r.width + "x" + r.height + " hit " + hit?.tagName + "." + hit?.getAttribute("class"))
          }
          row.opened = performance.now()
          el.querySelector("[data-god-caption-toggle]").click()
          continue
        }
        if (el.dataset.godCaption !== "details") throw Error("Missing chat details")
        row.pendingDetails = false
        row.id = el.dataset.quest
        row.headline = el.querySelector("[data-effect-state]").innerText.trim()
        row.label = notice.textContent.split(": ")[0]
        const prefix = row.label + ": "
        if (!notice.textContent.startsWith(prefix) || el.querySelector("[data-effect-text]")?.innerText !== notice.textContent)
          throw Error("Chat explanation differs from the announcement: " + notice.textContent)
        row.body = notice.textContent.slice(prefix.length)
      }
      const heading = el.querySelector("strong[data-effect-state]")
      const fail = reason => row.error ??= reason
      if (!heading || el.querySelectorAll("[data-effect-state]").length !== 1) {
        fail("expected one strong heading")
        continue
      }
      if (!notice.closest('[role=log][aria-live=polite]') || notice.closest("[aria-hidden=true]") ||
          el.closest("[aria-hidden=true]") || el.querySelector('[aria-live],[role=status]') ||
          (chat ? document.querySelector(".gchat-head [aria-live], .gchat-head [role=status]") ||
            el.querySelector(".god-cap-body")?.closest("[aria-hidden=true]") ||
            el.querySelector(".god-cap-body [aria-hidden=true]") : el.querySelector("[aria-hidden=true]")))
        fail("live region")
      const title = chat ? row.headline : row.label
      if (!title || heading.textContent.trim() !== title || !el.innerText.includes(title)) fail("stale or hidden heading")
      const rect = el.getBoundingClientRect()
      if (rect.left < -1 || rect.top < -1 || rect.right > innerWidth+1 || rect.bottom > innerHeight+1 ||
          el.scrollWidth > el.clientWidth+1 || el.scrollHeight > el.clientHeight+1) fail("caption outside viewport")
      if (chat && el.hasAttribute("data-god-header")) {
        const h = el.closest(".gchat-head").getBoundingClientRect()
        if (rect.top < h.top || rect.bottom > h.bottom || rect.left < h.left || rect.right > h.right)
          fail("compact details outside header")
      }
      const style = getComputedStyle(heading)
      if (parseFloat(style.fontSize) < 13 || Number(style.fontWeight) < 600)
        fail("heading lacks emphasis")
      const body = el.querySelector("[data-effect-text]") ?? el
      if (!body.innerText.includes(row.body)) fail("hidden or stale explanation")
      row.contrast = Math.min(contrast(body), contrast(heading))
      const content = chat ? el.querySelector(".god-cap-body") : el
      const range = document.createRange()
      range.selectNodeContents(content)
      const textRects = () => [...range.getClientRects()].filter(r => r.width && r.height)
      const lines = textRects()
      row.lines = new Set(lines.map(r => Math.round(r.top))).size
      // Expanded chat details scroll vertically when nearby controls limit the
      // card height. Verify both ends in the actual scrollport before capture.
      const toggle = chat ? el.querySelector("[data-god-caption-toggle]") : null
      const bounds = toggle ? toggle.getBoundingClientRect() : rect
      if (bounds.left < rect.left-1 || bounds.right > rect.right+1 ||
          bounds.top < rect.top-1 || bounds.bottom > rect.bottom+1) fail("details outside caption")
      if (!lines.length || lines.some(r => r.left < bounds.left-1 || r.right > bounds.right+1 ||
          r.top < bounds.top-1)) fail("text overflow")
      if (lines.some(r => r.bottom > bounds.bottom+1)) {
        if (!toggle || !["auto", "scroll"].includes(getComputedStyle(toggle).overflowY)) {
          fail("text overflow")
        } else {
          toggle.scrollTop = toggle.scrollHeight
          const end = textRects()
          row.scrolled = toggle.scrollTop
          if (!row.scrolled || end.length !== lines.length || end.some(r => r.bottom > bounds.bottom+1) ||
              !end.some(r => r.top >= bounds.top-1))
            fail("unreachable caption text")
          toggle.scrollTop = 0
        }
      }
      for (const node of [el.parentElement, el, ...el.querySelectorAll("*")]) {
        if (chat && node.closest(".god-cap-portrait, .god-cap-dismiss svg")) continue
        const css = getComputedStyle(node)
        if (!node.getClientRects().length || css.visibility !== "visible" || Number(css.opacity) < .99)
          fail("invisible text")
      }
      for (const control of document.querySelectorAll(".gchat-head button,.gchat-needs-bar,.gchat .say,.gchat .chat button,.gb-actions button,.tabbar,textarea,input:not([type=hidden]),.app > header button")) {
        if (chat && el.contains(control)) continue
        const r = control.getBoundingClientRect()
        const pane = control.closest(".gchat .chat")?.getBoundingClientRect()
        if (pane && (r.bottom <= pane.top || r.top >= pane.bottom || rect.bottom <= pane.top || rect.top >= pane.bottom)) continue
        const x = Math.max(0, r.left) + Math.min(r.width / 2, 8)
        const y = Math.max(rect.top, r.top) + 1
        if (r.width && r.height && r.bottom > rect.top && r.top < rect.bottom &&
            r.left < rect.right && r.right > rect.left && (chat || control.contains(document.elementFromPoint(x,y))))
          fail("covers " + control.outerHTML.slice(0,90))
      }
    }
    return { ...probe, rows: probe.rows.filter(row => !row.pendingDetails || row.ms) }
  }
})()`

export async function transitionProof(driver: Browser, tag: string, width: number, snap: (name: string) => Promise<void>) {
  const titles = ["Raise the beacon", "Harbor lights", "Bridge repairs", "Choose a lens", "Tower foundations",
    "Survey the coast", "Open the port", "Send the signal", "Calm the strait"]
  const live = await fakeLive({
    project: [god("Lantern")], leader: [leader("Sable", "Lantern")],
    quest: titles.map((title, i) => quest(i+1, "Lantern", ["working","going","working","working","working","planning","pushing","going","working"][i]!, {
      title: i ? title : title + " for the north shore " + "LongUnbrokenName".repeat(6),
      hero: "Sable", ...(i === 2 ? { may: [] } : {}),
    })),
  })
  const results: (Batch & { scenario: string })[] = []
  const check = (ok: unknown, detail: string) => { if (!ok) throw Error(tag + " " + detail) }
  const change = (n: number, patch: object) => live.change("quest", "q"+n, patch)
  async function open(board: boolean) {
    await driver.goto(live.url + (board ? "/?cards#w/Lantern/board" : "/#w/Lantern"))
    await driver.setMotion("normal")
    await driver.waitFor(`document.hasFocus() && innerWidth === ${width} && !!document.querySelector('${board ? '.gb-row[data-quest="q1"]' : ".gchat .write textarea"}')`, tag + " surface")
    if (!board) {
      await driver.eval('document.querySelector(".gchat .write textarea").focus()')
      await driver.waitFor('document.activeElement.matches(".gchat .write textarea")', tag + " composer focus")
    }
    await driver.eval(observe)
  }
  async function batch(scenario: string, expected: Expected[]) {
    const until = Date.now() + 35000
    let proof: Batch
    const captured = new Set<string>()
    do {
      await Bun.sleep(180)
      proof = await driver.eval<Batch>("inspectRows()")
      const { rows, duplicates } = proof
      check(!duplicates.length && rows.length <= expected.length, scenario + " duplicate " + JSON.stringify(proof))
      for (const row of rows) {
        const item = expected.find(([n,label]) => row.id === "q"+n && row.label === label)
        if (!item || row.error) throw Error(tag + " " + scenario + " " + JSON.stringify(row))
        const [n,label,reason,headline] = item
        check(row.headline === headline, "unexpected headline " + JSON.stringify(row))
        const title = titles[n-1]!
        const explanation = row.body.replace(title,"").replace(/#\d+/g,"")
        check(row.body.split("#"+n).length === 2 && row.body.split(title).length === 2 &&
          reason.test(explanation) && !row.body.startsWith(label + ":") && !/PRIVATE/.test(row.body), JSON.stringify(row))
        check(row.contrast >= 4.5 && row.lines >= (width < 500 && n === 1 ? 3 : 1), "contrast or wrapping " + JSON.stringify(row))
        if (!row.ms && !captured.has(label)) {
          if (row.placement) console.log(tag, row.id, row.placement, "details reachable with composer focused")
          await snap(scenario + "-" + label)
          captured.add(label)
          if (scenario.startsWith("chat")) {
            await driver.eval(`(() => {
              const current = proof.rows.at(-1)
              current.pausedMs = performance.now() - current.opened
              document.querySelector("[data-god-caption=details] [data-god-caption-toggle]").click()
            })()`)
          }
        }
      }
      // The final chat status persists until dismissed. Leave it available for
      // the entire reading allowance, then exercise its real dismiss control.
      if (scenario.startsWith("chat") && rows.length === expected.length && !rows.at(-1)?.ms) {
        await driver.eval(String.raw`(() => {
          const last = proof.rows.at(-1)
          const words = (last.label + " " + last.body).trim().split(/\s+/).length
          if (performance.now() - last.start - last.pausedMs >= Math.max(4000, 1000 + words * 1000 / 3))
            document.querySelector("[data-god-caption=folded] [data-god-caption-dismiss]")?.click()
        })()`)
      }
      if (rows.length === expected.length && rows.every(r => r.ms)) break
      await snap("")
    } while (Date.now() < until)
    check(captured.size === expected.length && proof.rows.every(r => {
      const words = (r.label + " " + r.body).trim().split(/\s+/).length
      return r.ms >= Math.max(4000, 1000 + words * 1000 / 3) - 100
    }), scenario + " duration " + JSON.stringify(proof))
    results.push({ scenario, ...proof })
    await driver.eval("proof.rows = []; proof.scenes = []; true")
    return proof
  }
  try {
    await open(false)
    const at = Date.now()
    change(4, { questions: [{ id: "clarify", n: 1, who: "leader", server: "local", thread: "PRIVATE", at,
      state: "open", kind: "asked", about: "other", parts: [{ text: "Which lens?", choices: ["Blue","Clear"] }] }] })
    change(5, { wait: { n: 1, key: "room", cause: "room", at }, events: [{ at, what: "waits", cause: "room" }] })
    await batch("chat", [[4,"Question requested",/answer|ask|question|reply|input/i,"Question on #4"], [5,"Waiting",/server|room|wait|available|continue|capacity/i,"#5 is waiting"]])
    change(2, { state: "stuck", broke: { at, saw: ["PRIVATE trace"] }, events: [{ at, what: "stuck", cause: "live" }] })
    change(3, { state: "stuck", why: "PRIVATE diagnostic", events: [{ at, what: "stuck", cause: "merge" }] })
    await batch("chat-failure", [[2,"Broken",/live|fail|broke|problem|check|repair|page/i,"#2 hit a failure"], [3,"Stuck",/stuck|block|help|merge|join|stop|continue|attention|intervention/i,"#3 is stuck"]])
    await open(true)
    change(6, { state: "asking", plan: { summary: "Trace the shore", assumed: [], risks: [] } })
    change(7, { state: "push?" })
    await batch("cards", [[6,"Plan approval requested",/plan|approv/i], [7,"Release approval requested",/release|live|ship|publish/i]])

    await driver.eval(`Object.defineProperty(document,"hasFocus",{configurable:true,value:()=>false}); dispatchEvent(new Event("blur"))`)
    change(1, { state: "judging" })
    await driver.waitFor(`!!document.querySelector('.gb-row[data-quest="q1"][data-state="judging"]')`, tag + " updated during blur")
    change(1, { state: "working" })
    await driver.waitFor(`!!document.querySelector('.gb-row[data-quest="q1"][data-state="working"]')`, tag + " rapid return")
    change(9, { state: "judging" })
    await driver.waitFor(`!!document.querySelector('.gb-row[data-quest="q9"][data-state="judging"]')`, tag + " second quest updated during blur")
    await Bun.sleep(800)
    check(await driver.eval("!proof.rows.length && !proof.scenes.length"), "played while blurred")
    await snap("blurred")
    const centerCard = () => driver.eval(`document.querySelector('.gb-row[data-quest="q1"]').scrollIntoView({block:"center",behavior:"instant"})`)
    await centerCard()
    await driver.eval(`delete document.hasFocus; dispatchEvent(new Event("focus"))`)
    const replay = await batch("cards-rapid-replay", [[1,"Working",/repair|back|fix|work|build|team/i], [9,"Angel review",/review|check/i]])
    const [first, second] = replay.scenes
    check(replay.scenes.length === 2 && first?.id === "q1" && (first.name === "back" || first.name === "taken") &&
      second?.id === "q9" && second?.name === "judge" && second.at - first.at >= 620 &&
      replay.scenes.every(s => !s.still) && replay.rows.filter(r => r.id === "q1").length === 1 &&
      replay.rows.filter(r => r.id === "q9").length === 1, "replay " + JSON.stringify(replay))

    await centerCard()
    await driver.setMotion("reduced")
    change(1, { state: "judging" })
    await driver.waitFor(`!!document.querySelector('.gb-row[data-quest="q1"][data-state="judging"]')`, tag + " reduced card")
    await centerCard()
    await driver.waitFor(`proof.scenes.some(s => s.id === "q1" && s.still)`, tag + " reduced scene", 5000)
    change(8, { state: "delivered", ended: Date.now() })
    const reduced = await batch("cards-reduced", [[1,"Angel review",/review|check/i], [8,"Delivered",/deliver|live|ship|complete|finish/i]])
    check(reduced.scenes.some(s => s.id === "q1" && s.name === "judge") && reduced.scenes.every(s => s.still), "missing still " + JSON.stringify(reduced))
    return { tag, results, focusLoss: "emulated blur", replayGapMs: replay.scenes[1]!.at - replay.scenes[0]!.at,
      reducedMotionStill: true, rapidReplayInOrder: true }
  } finally {
    await live.close()
  }
}
