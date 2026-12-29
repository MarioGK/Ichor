/** Time the mount and first draw of each real stage canvas, independently of the replay scheduler.
 * Verifies one latest result per affected quest after hidden transitions, inter-quest cadence,
 * repeated visibility changes during drain, live foreground arrival, reduced-motion still,
 * strength "none", and preserved history, open decisions, draft, focus, selection and scroll.
 * Pass --capture=before or --capture=after to save deterministic frames and text logs. */
import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { resolve } from "node:path"
import type { Happened, Quest, Question } from "../../src/types.ts"
import { fakeLive, god, leader, quest } from "../fake-live.ts"
import { findChromium, withPage, type Page } from "../page-kit.ts"

const capture = process.argv.find(a => a.startsWith("--capture="))?.slice(10)
if (capture && !["before", "after"].includes(capture)) throw new Error("Use --capture=before or --capture=after")
const shotsDir = resolve(process.env.REPLAY_SHOTS || homedir() + "/ichor/shots", "effects-replay")
const saveArtifacts = !!capture || !!process.env.REPLAY_SHOTS
if (saveArtifacts) mkdirSync(shotsDir, { recursive: true })

if (!findChromium()) {
  console.log("SKIP replay timing, Chromium unavailable")
  process.exit(process.argv.includes("--require-browser") ? 1 : 0)
}

const instrument = (firstRow: string) => `
  localStorage.setItem("effects", JSON.stringify({strength:"strong", offered:true, sound:false}))
  // The first live message arms the app's four-second stage warmup.
  let helloAt
  window.WebSocket = class extends WebSocket {
    constructor(...args) {
      super(...args)
      this.addEventListener("message", () => { helloAt ??= performance.now() }, {once:true})
    }
  }
  // Snapshot at the first render, before the scheduled stage warmup can
  // race a slow driver round trip. Include the modules used by this route.
  const initial = new MutationObserver(() => {
    if (!document.querySelector(${JSON.stringify(firstRow)})) return
    window.firstScripts = performance.getEntriesByType("resource")
      .filter(r => r.initiatorType === "script" && r.name.endsWith(".js")).map(r => r.name)
    window.firstRenderMs = performance.now() - helloAt
    initial.disconnect()
  })
  initial.observe(document, {childList:true, subtree:true})
  window.starts = []
  window.controlGaps = []
  window.mountTurnMs = []
  window.returns = []
  window.lights = 0
  window.mounted = []
  window.transfers = []
  const transferred = new Set()
  window.captions = []
  window.announcements = []
  const eligible = () => !document.hidden && document.hasFocus()
  let ready = eligible()
  function gate() {
    if (!ready && eligible()) returns.push(performance.now())
    ready = eligible()
  }
  addEventListener("focus", gate)
  addEventListener("blur", gate)
  document.addEventListener("visibilitychange", gate)
  const mountedAt = new WeakMap()
  const nextFrame = new WeakSet()
  // Timestamp the actual mount. Mutation observers run later, potentially
  // after layout and caption work that compresses the observed interval.
  const append = Element.prototype.append
  Element.prototype.append = function(...nodes) {
    append.apply(this, nodes)
    if (this !== document.documentElement) return
    for (const node of nodes) {
      if (!(node instanceof Element) || !node.matches(".effect-scene, #effect, .quest-reaction-overlay")) continue
      const at = performance.now()
      mountedAt.set(node, at)
      requestAnimationFrame(() => nextFrame.add(node))
      // Scrolling to the next row may move the current effect to its own
      // notice. Record that handoff separately from new replay launches.
      const previous = starts.at(-1)
      if (node.dataset.reactionNotice && previous && !previous.notice &&
          previous.id === node.dataset.name + "/" + node.dataset.questId &&
          mounted.at(-1)?.isConnected === false) {
        transferred.add(node)
        continue
      }
      const index = mounted.length
      setTimeout(() => { mountTurnMs[index] = performance.now() - at }, 0)
    }
  }
  const drawn = new WeakSet()
  function firstDraw(canvas, reaction) {
    const box = reaction ? canvas : canvas.parentElement
    if (box?.matches(".effect-scene, #effect, .quest-reaction-overlay") && box.isConnected) {
      const at = performance.now()
      drawn.add(canvas)
      const notice = !!box.dataset.reactionNotice
      const caption = notice && document.querySelector('[data-effect-caption][data-reaction][data-quest="' + box.dataset.questId + '"][data-moment="' + box.dataset.name + '"]')
      const frame = notice && box.getBoundingClientRect(), bounds = caption && caption.getBoundingClientRect()
      const insideNotice = !!bounds && frame.width > 0 && frame.height > 0 &&
        frame.left >= bounds.left - 1 && frame.top >= bounds.top - 1 &&
        frame.right <= bounds.right + 1 && frame.bottom <= bounds.bottom + 1
      const draw = { id: box.dataset.name + "/" + box.dataset.questId, name: box.dataset.name || "",
        questId: box.dataset.questId || "", at, mountedAt: mountedAt.get(box), immediate: !nextFrame.has(box),
        eligible: eligible(), still: !!box.dataset.still, notice, insideNotice,
        words: reaction ? document.querySelector('[data-reaction-still][data-quest="' + box.dataset.questId + '"]')?.innerText
          : box.querySelector('[role=status]')?.textContent }
      if (transferred.has(canvas)) {
        transfers.push(draw)
        return
      }
      starts.push(draw)
      // Time each uninterrupted interval against an independent browser timer.
      if ([1, 4, 5].includes(starts.length)) {
        const index = starts.length - 1, from = performance.now()
        setTimeout(() => { controlGaps[index] = performance.now() - from }, 700)
      }
      dispatchEvent(new Event("replay-draw"))
    }
  }
  const clear = CanvasRenderingContext2D.prototype.clearRect
  CanvasRenderingContext2D.prototype.clearRect = function(...args) {
    if (!drawn.has(this.canvas) && !this.canvas.matches(".quest-reaction-overlay,.impact-overlay")) firstDraw(this.canvas, false)
    return clear.apply(this, args)
  }
  // Both kinds of card effects can clear a canvas without drawing any pixels.
  const fill = CanvasRenderingContext2D.prototype.fillRect
  CanvasRenderingContext2D.prototype.fillRect = function(...args) {
    const result = fill.apply(this, args)
    if (!drawn.has(this.canvas) && this.globalAlpha > 0 && args[2] && args[3]) {
      if (this.canvas.matches(".quest-reaction-overlay")) firstDraw(this.canvas, true)
      else if (this.canvas.matches(".impact-overlay")) firstDraw(this.canvas, false)
    }
    return result
  }
  function recordCard(node) {
    const label = node.querySelector("strong[data-effect-state]")?.textContent?.trim() || ""
    captions.push({ questId: node.dataset.quest, moment: node.dataset.moment, label, text: node.innerText, at: performance.now() })
  }
  const seenStatus = new WeakMap()
  new MutationObserver(records => {
    for (const r of records) {
      if (r.type === "attributes" && r.target.matches("[data-god-caption]")) recordCard(r.target)
      if (r.target.closest?.(".effect-live-status")) {
        const host = r.target.closest(".effect-live-status")
        const text = (host.textContent || "").trim()
        if (text && text !== seenStatus.get(host)) {
          seenStatus.set(host, text)
          announcements.push({ text, at: performance.now(), source: "live-status" })
        }
      }
      for (const node of r.addedNodes) {
        if (node.className === "back-lights") lights++
        // Impact canvases mount on the document, then move inside the host
        // during their first frame. Count the canvas once, even if detached.
        if (r.target === document.documentElement && node.matches?.(".impact-overlay,.quest-reaction-overlay") &&
            !transferred.has(node)) mounted.push(node)
        if (node.matches?.("#effect,.effect-scene") && !node.dataset.impact) mounted.push(node.querySelector("canvas"))
        // God chat reuses its visible card. Only the shared log announces its full text.
        if (node instanceof HTMLElement && node.matches(".effect-captions > .effect-live-status")) {
          announcements.push({ text: node.textContent.trim(), at: performance.now(), source: "chat-log" })
        }
        if (node instanceof HTMLElement && node.matches("[data-effect-caption]") && !node.hasAttribute("aria-hidden")) {
          if (node.hasAttribute("data-god-caption")) { recordCard(node); continue }
          const label = node.querySelector("strong[data-effect-state]")?.textContent?.trim() || ""
          const text = (node.innerText || node.textContent || "").trim()
          captions.push({ questId: node.dataset.quest || "", moment: node.dataset.moment || "", label, text, at: performance.now() })
          announcements.push({ text, at: performance.now(), source: "caption" })
        }
      }
    }
  }).observe(document, {childList:true, subtree:true, characterData:true, attributeFilter:["data-quest"]})
`

type Start = { id: string; name: string; questId: string; at: number; mountedAt?: number; immediate: boolean; eligible: boolean; still: boolean; notice: boolean; insideNotice: boolean; words?: string }
type CaptionLog = { questId: string; moment: string; label: string; text: string; at: number }
type AnnouncementLog = { text: string; at: number; source: string }
type EditorState = {
  value: string; focused: boolean; selectionStart: number | null; selectionEnd: number | null; scrollTop: number
}
const idle = `!document.querySelector(".effect-scene,#effect,.quest-reaction-overlay,.back-lights") &&
  !__ichorEffects.status().playing && !__ichorEffects.status().queued && !__ichorEffects.status().audio.active`
const notify = `document.dispatchEvent(new Event("visibilitychange")); dispatchEvent(new Event("focus"))`

/** Full Chromium switches tabs/windows. Some headless shells have no window manager. */
async function prepareSwitch(page: Page, focusOnly: boolean) {
  // Creating a target on a busy host can outlast the 700 ms between draws.
  // Probe support once before the replay and keep native targets ready.
  let targetId: string | undefined
  try {
    const other = await page.cdp("Target.createTarget", { url: "about:blank", newWindow: focusOnly })
    targetId = other.targetId
    await page.cdp("Target.activateTarget", { targetId })
  } catch (error) {
    if (!focusOnly) throw error
    console.log("Separate window unavailable", String(error))
  }
  await Bun.sleep(150)
  const gate = focusOnly ? "!document.hidden && !document.hasFocus()" : "document.hidden"
  const native = await page.eval<boolean>(gate)
  await page.cdp("Page.bringToFront")
  if (targetId && !native) await page.cdp("Target.closeTarget", { targetId })
  await page.waitFor("!document.hidden && document.hasFocus()")
  console.log(focusOnly ? "window blur" : "tab switch", native ? "native" : "emulated gate after unsupported switch")
  return async () => {
    if (native) {
      await page.cdp("Target.activateTarget", { targetId })
      await page.waitFor(gate)
    } else {
      await page.eval(focusOnly
        ? `Object.defineProperty(document,"hasFocus",{configurable:true,value:()=>false}); dispatchEvent(new Event("blur"))`
        : `Object.defineProperty(document,"hidden",{configurable:true,value:true}); document.dispatchEvent(new Event("visibilitychange"))`)
    }
    assert.ok(await page.eval(gate))
    await page.eval(notify)
    return async () => {
      if (native) await page.cdp("Page.bringToFront")
      else await page.eval(`delete document.hidden; delete document.hasFocus; ${notify}`)
      await page.waitFor("!document.hidden && document.hasFocus()")
      await page.eval(notify)
    }
  }
}

class LateBrowserTimer extends Error {}

async function run(page: Page, width: number, chat: boolean) {
  const baseAt = Date.now() - 60_000
  const openDecision: Question = {
    id: "dec-q1-open", n: 1, thread: "thread-q1", server: "local", who: "leader" as const,
    about: "other", kind: "asked" as const, state: "open" as const, at: baseAt,
    parts: [{ text: "Keep this question open?", choices: ["Yes", "No"] }],
  }
  const initialEvents: Happened[] = [{ at: baseAt, what: "posted" as const }, { at: baseAt + 1000, what: "taken" as const }]
  const live = await fakeLive({
    project: [god("Lantern")], leader: [leader("Sable", "Lantern")],
    quest: [
      quest(1, "Lantern", "working", { hero: "Sable", round: 2, events: [...initialEvents], questions: [openDecision] }),
      quest(2, "Lantern", "working", { hero: "Sable", round: 2, events: [...initialEvents] }),
      quest(3, "Lantern", "working", { hero: "Sable", round: 2 }),
      quest(4, "Lantern", "working", { hero: "Sable", round: 2 }),
      quest(5, "Lantern", "working", { hero: "Sable", round: 2 }),
    ],
  })
  const surface = chat ? "chat" : "board"
  const label = width + " " + surface
  const check = (ok: unknown, msg: string) => {
    if (!capture && !ok) assert.ok(ok, msg)
  }
  const q1Events = [...initialEvents]
  const q2Events = [...initialEvents]
  const change = (n: number, state: Quest["state"], extra: Partial<Quest> = {}) =>
    live.change("quest", "q" + n, { state, ...extra })
  // Keep CDP polling out of the measured 700 ms intervals.
  const count = (n: number) => page.eval(`starts.length >= ${n} || new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Missing draw ${n}: " + JSON.stringify(starts))), 10000)
    function drawn() {
      if (starts.length < ${n}) return
      removeEventListener("replay-draw", drawn)
      clearTimeout(timer)
      resolve(true)
    }
    addEventListener("replay-draw", drawn)
  })`)
  // A replay draws only on a visible target. The narrow board puts delivery
  // tiles below running rows, and can regroup the rows while we are away.
  const showBoardQuest = (n: number) => page.eval(`
    document.querySelector('.gb-deck [data-quest="q${n}"]').scrollIntoView({block:"nearest",behavior:"instant"})
  `)
  const quiet = async (n: number) => {
    await Bun.sleep(850)
    check(await page.eval<number>("starts.length") === n, label + " played while away")
    check(await page.eval<number>("mounted.length") === n, label + " mounted while away")
    check(await page.eval('!document.querySelector(".effect-scene,#effect,.quest-reaction-overlay,.back-lights")'), label + " effect visible while away")
  }
  const readEditor = () => page.eval<EditorState | null>(`(() => {
    const ed = document.querySelector(".gchat .write textarea")
    const sc = document.querySelector(".gchat .gchat-log, .gb-panel, main") || document.scrollingElement
    if (!ed) return { value: "", focused: false, selectionStart: null, selectionEnd: null, scrollTop: sc ? sc.scrollTop : 0 }
    return { value: ed.value, focused: document.activeElement === ed, selectionStart: ed.selectionStart, selectionEnd: ed.selectionEnd, scrollTop: sc ? sc.scrollTop : 0 }
  })()`)
  const snap = async (name: string) => {
    if (!saveArtifacts) return
    const file = resolve(shotsDir, `${capture ?? "run"}-${width}-${surface}-${name}.png`)
    await page.shot(file)
  }
  const resume = async (back: () => Promise<void>, n: number) => {
    const index = await page.eval<number>("returns.length")
    await back()
    const limit = 350
    const { start, returned } = await page.waitFor<{ start?: Start; returned: number }>(`
      returns.length > ${index} && (starts.length >= ${n} || performance.now() - returns[${index}] >= ${limit}) &&
      ({ start: starts[${n - 1}], returned: returns[${index}] })
    `, { interval: 15, label: label + " return " + index })
    check(!!start, `${label} missing replay draw ${n} within ${limit} ms of return`)
    if (start) {
      const latency = start.at - returned
      console.log(label, "first draw after return (ms)", latency, start.id,
        "return to mount", start.mountedAt === undefined ? "synchronous draw" : start.mountedAt - returned,
        "mount to draw", start.mountedAt === undefined ? "unobserved" : start.at - start.mountedAt)
      check(latency >= 0 && latency < limit, label + " first eligible draw " + latency)
    }
  }
  try {
    await page.setViewport({ width, height: 844, mobile: width < 500, touch: width < 500, scale: 1 })
    const firstRow = chat ? ".gchat [data-quest=q1]" : ".gb-row"
    await page.cdp("Page.addScriptToEvaluateOnNewDocument", { source: instrument(firstRow) })
    const motion = (reduce: boolean) => page.cdp("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value: reduce ? "reduce" : "no-preference" }],
    })
    await motion(false)
    await page.goto(live.url + "/#w/Lantern" + (chat ? "" : "/board"))
    await page.waitFor(`window.firstScripts && !!document.querySelector(${JSON.stringify(firstRow)})`)
    if (chat) await page.waitFor('!!document.querySelector(".gchat .write textarea")')
    await page.waitFor("document.hasFocus() && !document.hidden")
    const scripts = await page.eval<string[]>("window.firstScripts")
    assert.ok(scripts.length, label + " missing first-page script measurements")
    const sources = await Promise.all(scripts.map(url => fetch(url).then(r => r.text())))
    const stageLoaded = sources.some(s => s.includes("Quest effect failed"))
    if (stageLoaded && await page.eval("firstRenderMs >= 4000")) {
      throw new LateBrowserTimer(label + " first render overlapped stage warmup")
    }
    assert.ok(!stageLoaded, label + " stage loaded on first page")

    const switchTab = await prepareSwitch(page, false)
    const blurWindow = await prepareSwitch(page, true)
    // Measure return to first draw on a ready page. The normal four-second
    // warmup can otherwise race the first return and include a cold import.
    await page.waitFor("__ichorEffects.stageReady", { timeout: 15_000, label: label + " stage warmup" })
    if (chat) {
      await page.eval(`(() => {
        window.editor = document.querySelector(".gchat .write textarea")
        editor.focus()
      })()`)
      await page.keys("keep this draft")
      await page.eval("editor.setSelectionRange(5, 9)")
    }
    const editorBefore = await readEditor()
    const historyBeforeQ1 = ((live.get("quest", "q1") as Quest).events ?? []).length
    const decisionsBeforeQ1 = ((live.get("quest", "q1") as Quest).questions ?? []).map(q => q.id)

    // --- First absence: five hidden transitions on q1 (ending in Working) and q2 (ending in Delivered),
    // plus q3 (Delivered), q4 (judging -> working), and q5 (waiting caption-only state where supported). ---
    const tab = await switchTab()
    const now = Date.now()
    // q1: 5 hidden transitions ending in Working
    const q1States: Quest["state"][] = ["judging", "working", "stuck", "judging", "working"]
    for (let i = 0; i < q1States.length; i++) {
      q1Events.push({ at: now + i, what: q1States[i] === "judging" ? "judge" : q1States[i] === "stuck" ? "stuck" : "back" })
      change(1, q1States[i]!, { events: [...q1Events], ...(i === q1States.length - 1 ? { title: "Already updated" } : {}) })
    }
    // q2: 5 hidden transitions ending in Delivered
    const ended = now + 14
    const q2States: Quest["state"][] = ["judging", "working", "judging", "pushing", "delivered"]
    for (let i = 0; i < q2States.length; i++) {
      q2Events.push({ at: now + 10 + i, what: q2States[i] === "judging" ? "judge" : q2States[i] === "delivered" ? "delivered" : q2States[i] === "pushing" ? "pushing" : "back" })
      change(2, q2States[i]!, { events: [...q2Events], ...(q2States[i] === "delivered" ? { ended } : {}) })
    }
    change(3, "delivered", { ended: ended + 1 })
    change(4, "judging")
    change(4, "working")
    change(5, "working", { wait: { n: 1, key: "room", cause: "room", at: now + 20 } })
    if (!chat) {
      await page.waitFor(`document.querySelector('[data-quest="q1"][data-state="working"]')?.textContent.includes("Already updated") &&
        !!document.querySelector('[data-quest="q2"][data-state="delivered"]')`, { timeout: 2500, label: "board updates before replay" })
      await showBoardQuest(1)
    }
    await quiet(0)
    // A hidden native tab has no rendered frame for Chrome to capture.
    if (!await page.eval("document.visibilityState === 'hidden'")) await snap("away")

    // Return: q1 starts first (only ONE result for q1 despite 5 transitions)
    await resume(tab, 1)
    await snap("return-1")

    // Repeated blur/hide/show during drain
    if (!chat) await showBoardQuest(2)
    await count(2)
    const windowBack = await blurWindow()
    change(1, "judging")
    await quiet(2)
    if (!chat) {
      // A live patch is asynchronous. Scroll only after q1 has moved groups,
      // and verify the actual visible tile before starting the return clock.
      await page.waitFor('!!document.querySelector(".gb-deck [data-quest=q1][data-state=judging]")',
        { label: label + " regrouped q1 while blurred" })
      const tile = await page.eval<{ top: number; bottom: number; visible: boolean }>(`(() => {
        const el = document.querySelector(".gb-deck .gb-win-item[data-quest=q3]")
        el.scrollIntoView({block:"center",behavior:"instant"})
        const r = el.getBoundingClientRect()
        const pane = el.closest(".gb-panel").getBoundingClientRect()
        const bottom = Math.min(pane.bottom, innerHeight, document.querySelector(".tabbar")?.getBoundingClientRect().top || Infinity)
        return {top:r.top,bottom:r.bottom,visible:r.width>0 && r.height>0 && r.top>=Math.max(0,pane.top) && r.bottom<=bottom}
      })()`)
      console.log(label, "q3 before return", tile)
      assert.ok(tile.visible, label + " q3 outside board before return")
    }
    await resume(windowBack, 3)
    await snap("return-2")

    const tabAgain = await switchTab()
    if (!chat) await showBoardQuest(4)
    await quiet(3)
    await resume(tabAgain, 4)
    if (!chat) await showBoardQuest(5)
    await count(5)
    if (!chat) await showBoardQuest(1)
    await count(6)
    await page.waitFor(idle, { timeout: 12_000 })

    // Unlike replay, a live review needs a visible card. On phones the row
    // can be below the fold or move when the board regroups it.
    const centerReview = () => page.eval(`document.querySelector('.gb-row[data-quest="q4"]').scrollIntoView({block:"center",behavior:"instant"})`)
    if (!chat) await centerReview()
    change(4, "judging")
    if (!chat) {
      await page.waitFor(`!!document.querySelector('.gb-row[data-quest="q4"][data-state="judging"]')`, { interval: 15, label: label + " live review row" })
      await centerReview()
    }
    await page.waitFor(`starts.some(s => s.questId === "q4" && s.name === "judge")`, { timeout: 5000, label: "live arrival" })
    await page.waitFor(idle, { timeout: 6000 })

    // Compare the first two notices even when stale results push delivery far down the queue.
    if (!capture) await page.waitFor("captions.length >= 2", { timeout: 15000, label: label + " first two replay captions" })
    const starts = await page.eval<Start[]>("starts")
    const transfers = await page.eval<Start[]>("transfers")
    const captions = await page.eval<CaptionLog[]>("captions")
    const announcements = await page.eval<AnnouncementLog[]>("announcements")
    const editorAfter = await readEditor()
    const historyAfterQ1 = ((live.get("quest", "q1") as Quest).events ?? []).length
    const decisionsAfterQ1 = ((live.get("quest", "q1") as Quest).questions ?? []).map(q => q.id)

    // Exclude both pauses. The waiting reaction on q5 occupies its own slot.
    const intervals = [1, 4, 5].filter(i => starts[i])
    const drawGaps = intervals.map(i => starts[i]!.at - starts[i - 1]!.at)
    const mountGaps = intervals.map(i => starts[i]!.mountedAt! - starts[i - 1]!.mountedAt!)
    const controlGaps = await page.eval<number[]>("controlGaps")
    const mountTurnMs = await page.eval<number[]>("mountTurnMs")

    const summary = {
      width, surface, mode: capture ?? "assert",
      sceneIds: starts.map(s => s.id),
      labels: captions.map(c => ({ questId: c.questId, label: c.label })),
      announcements: announcements.map(a => a.text),
      counts: { starts: starts.length, captions: captions.length, announcements: announcements.length },
      starts, transfers, mountTurnMs, mountGapsMs: mountGaps.map(Math.round), controlGapsMs: controlGaps.map(Math.round),
      distinctGapsMs: drawGaps.map(Math.round),
      editorBefore, editorAfter,
      historyBeforeQ1, historyAfterQ1,
      decisionsBeforeQ1, decisionsAfterQ1,
    }
    console.log(label, JSON.stringify(summary))
    if (saveArtifacts) {
      writeFileSync(resolve(shotsDir, `${capture ?? "run"}-${width}-${surface}.json`), JSON.stringify(summary, null, 2) + "\n")
    }

    if (!capture) {
      // Exactly one latest result for q1 (5 hidden transitions ending in Working -> second return Judging)
      // and one latest result for q2 (5 hidden transitions ending in Delivered).
      const q2Starts = starts.filter(s => s.questId === "q2")
      assert.equal(q2Starts.length, 1, `${label} expected 1 scene for q2 after 5 transitions, got ${JSON.stringify(q2Starts)}`)
      assert.equal(q2Starts[0]?.name, "delivered", `${label} q2 final scene must be delivered`)
      const q3Starts = starts.filter(s => s.questId === "q3")
      assert.equal(q3Starts.length, 1, `${label} expected 1 scene for q3`)
      assert.equal(q3Starts[0]?.name, "delivered")
      assert.deepEqual(starts.map(s => s.id), ["back/q1", "delivered/q2", "delivered/q3", "back/q4", "stuck/q5", "judge/q1", "judge/q4"])
      for (const s of starts.slice(0, 6)) assert.ok(s.immediate, label + " replay waited for a refresh: " + s.id)
      // Chat has a numbered headline. Its accessible announcement keeps the full state.
      const states = ["Working", "Delivered"]
      assert.deepEqual(captions.slice(0, 2).map(c => [c.questId, c.label]), chat
        ? [["q1", "Sable is fixing #1"], ["q2", "#2 delivered"]]
        : [["q1", "Working"], ["q2", "Delivered"]])
      for (const [index, c] of captions.slice(0, 2).entries()) {
        const text = chat ? announcements.find(a => a.source === "chat-log" &&
          a.text.startsWith(states[index] + ": ") && a.text.includes("#" + c.questId.slice(1)))?.text : c.text
        assert.ok(text, label + " missing announcement " + c.questId)
        assert.equal(announcements.filter(a => a.text === text).length, 1, label + " duplicate announcement " + text)
      }
      assert.ok(starts.every(s => s.eligible && !s.still && !s.notice))
      // A handoff must stay inside the original named caption. No second
      // quest result, duplicate handoff or unpainted mount is allowed.
      assert.equal(await page.eval("transferred.size"), transfers.length)
      assert.equal(new Set(transfers.map(t => t.id)).size, transfers.length)
      for (const t of transfers) {
        assert.ok(t.eligible && t.insideNotice && !t.still && t.notice)
        assert.ok(captions.some(c => c.questId === t.questId && c.moment === t.name))
      }
      assert.equal(await page.eval("lights"), 0, "return lights duplicated a scene")
      // History and open decision identities preserved
      assert.equal(historyAfterQ1, historyBeforeQ1 + q1States.length, `${label} history lost events`)
      assert.deepEqual(live.get("quest", "q1").events, q1Events)
      assert.deepEqual(live.get("quest", "q2").events, q2Events)
      assert.deepEqual(decisionsAfterQ1, decisionsBeforeQ1, `${label} open decision identities changed`)
      // Editor state preserved in chat
      if (chat) {
        assert.deepEqual(editorAfter, editorBefore, `${label} draft, focus, selection or scroll changed`)
      }
      for (const s of starts) {
        assert.ok(s.mountedAt !== undefined && s.at >= s.mountedAt && s.at - s.mountedAt < 350,
          label + " missing or late first frame " + JSON.stringify(s))
      }
      let lateTimer: LateBrowserTimer | undefined
      for (const gaps of [mountGaps, drawGaps]) for (const [i, ms] of gaps.entries()) {
        const control = controlGaps[intervals[i]! - 1] ?? 0
        const turn = mountTurnMs[intervals[i]! - 1] ?? 0
        const mount = mountGaps[i]!
        const message = `${label} inter-quest cadence out of range: ${ms}ms, control ${control}ms, mount ${mount}ms, first turn ${turn}ms`
        // Replay schedules from launch. A stalled first draw can compress the
        // draw interval even when launches are a full 700 ms apart. Require
        // the independent zero-delay timer to corroborate the entire deficit.
        const stalledDraw = gaps === drawGaps && ms < 620 &&
          mount >= 700 && mount <= 820 && turn >= 700 - ms
        if (stalledDraw || (ms > 820 && control > 820 && Math.abs(ms - control) <= 120)) {
          lateTimer = new LateBrowserTimer(message)
        } else assert.ok(ms >= 620 && ms <= 820, message)
      }
      if (lateTimer) throw lateTimer
    }

    // Reduced-motion still mode check
    const beforeStill = starts.length
    await motion(true)
    const reducedBack = await blurWindow()
    change(1, "working")
    await quiet(beforeStill)
    if (!chat) {
      await page.waitFor('!!document.querySelector(".gb-deck [data-quest=q1][data-state=working]")', { label: label + " reduced motion regroup" })
      await showBoardQuest(1)
    }
    await resume(reducedBack, beforeStill + 1)
    const still = await page.eval<Start>(`starts[${beforeStill}]`)
    check(still.still && still.eligible && still.id === "back/q1" && !!still.words, `${label} reduced motion still failed`)
    await snap("reduced-still")
    await page.waitFor(idle)

    // Strength "none": no canvas mounted, single status announcement
    await page.eval(`dispatchEvent(new StorageEvent("storage",{key:"effects",newValue:JSON.stringify({strength:"none",offered:true})}))`)
    const disabledBack = await switchTab()
    change(1, "stuck")
    await quiet(beforeStill + 1)
    await disabledBack()
    await page.waitFor(`document.querySelector(".effect-live-status")?.textContent.includes("stuck")`)
    await page.eval(notify)
    await Bun.sleep(850)
    check(await page.eval(`mounted.length === ${beforeStill + 1} && [...mounted,...transferred].every(c => !c.isConnected && !c.width && !c.height)`), `${label} stale canvas mounted`)
    check(await page.eval(`starts.length === ${beforeStill + 1} && lights === 0 && ${idle} && __ichorEffects.status().audio.played === 0`), `${label} audio or scene ran with strength none`)

    if (!chat && !capture) {
      // Interrupt the foreground lookup before its one-second deadline. Keep the
      // destination absent to require an immediate fallback on return.
      await motion(false)
      await page.eval(`
        dispatchEvent(new StorageEvent("storage",{key:"effects",newValue:JSON.stringify({strength:"strong",offered:true})}))
        const mask = document.createElement("style")
        mask.textContent = '[data-quest="q4"]:not([data-effect-caption]), [data-news-quest="q4"] { display:none !important }'
        document.head.append(mask)
      `)
      change(4, "working")
      await page.waitFor("__ichorEffects.status().queued === 1", { interval: 10, label: "foreground lookup" })
      await page.eval('Object.defineProperty(document,"hasFocus",{configurable:true,value:()=>false}); dispatchEvent(new Event("blur"))')
      await quiet(beforeStill + 1)
      // A missing card gets a named notice, never a burst over unrelated work.
      const index = await page.eval<number>("captions.length")
      const returned = await page.eval<number>('delete document.hasFocus; dispatchEvent(new Event("focus")); returns.at(-1)')
      const notice = await page.waitFor<CaptionLog>(`captions[${index}]`, { label: label + " missing-target notice" })
      const latency = notice.at - returned
      console.log(label, "missing-target notice (ms)", latency, notice)
      assert.ok(latency >= 0 && latency < 350)
      assert.deepEqual([notice.questId, notice.moment, notice.label], ["q4", "back", "Working"])
      assert.ok(notice.text.includes("#4") && notice.text.includes("Quest 4"))
      assert.ok(await page.eval('document.querySelector("[data-effect-caption][data-quest=q4]")?.checkVisibility()'))
      const afterNotice = beforeStill + 2
      await count(afterNotice)
      await page.waitFor(idle)
      assert.ok(await page.eval(`starts.length === ${afterNotice} && mounted.length === ${afterNotice}`), label + " offscreen burst")
      const fallback = await page.eval<Start>("starts.at(-1)")
      assert.ok(fallback.id === "back/q4" && fallback.eligible && fallback.notice && fallback.insideNotice,
        label + " reaction must stay on the named notice")
      assert.equal(await page.eval("captions.length"), index + 1)
      assert.ok(await page.eval("!__ichorEffects.met().moments.back.hidden && __ichorEffects.met().moments.back.away === 1"))

      // Restore the target and require a real first frame on the next return.
      const back = await blurWindow()
      await page.eval("mask.remove()")
      change(4, "judging")
      change(4, "working")
      await centerReview()
      await quiet(afterNotice)
      await resume(back, afterNotice + 1)
      await page.waitFor(idle)
      assert.deepEqual(await page.eval(`starts.slice(${afterNotice}).map(s => [s.id, s.notice])`), [["back/q4", false]])
      assert.ok(await page.eval("!__ichorEffects.met().moments.back.hidden && __ichorEffects.met().moments.back.away === 1"))
    }
  } finally { live.close() }
}

for (const width of [1440, 360, 390]) {
  for (const chat of [false, true]) {
    const measure = () => withPage(page => run(page, width, chat))
    try {
      await measure()
    } catch (error) {
      // A late control cannot establish cadence. Require a fresh run to
      // pass the original wall-clock bounds, with no further retry.
      if (!(error instanceof LateBrowserTimer)) throw error
      console.warn(error.message, "Repeating this surface once in fresh Chromium")
      await measure()
    }
  }
}
