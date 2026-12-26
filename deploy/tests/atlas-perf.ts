/**
 * Live headless Chromium verification for the Blood Atlas world map:
 * 1. 0, 1, 7, 8 and 20 cities x 3 and 150 quests at 360x414, 390x440, 788x720 and 1440x900:
 *    every city in sight, zero card overlaps, none under controls, no cut names, full name present,
 *    rendered text >= 12px on screen, every button >= 44x44, zero horizontal scroll.
 * 2. Touch (1-finger pan without opening, tap opens exact city, 2-finger pinch zoom, Whole world),
 *    mouse drag & click, wheel zoom, control buttons, and keyboard (arrows, +/-, 0, Home).
 * 3. 20 cities and 150 quests at 390x640 and 4x CPU throttle measured WHILE panning and zooming:
 *    >= 55 fps with ICHOR_PERF, >= 30 fps without.
 * 4. prefers-reduced-motion: city glow stands still and Whole world arrives by the very next frame.
 * 5. City buttons keep their world coordinates when quests are added.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { atlasFit } from "../atlas-fit.ts"
import { findChromium } from "../logo-shots.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

const chromeBin = findChromium()
if (!chromeBin) {
  console.log("atlas-perf: skipped (no headless Chromium found).")
  process.exit(0)
}

const repo = resolve(import.meta.dir, "../..")
const cacheRoot = join(repo, "node_modules/.cache")
mkdirSync(cacheRoot, { recursive: true })
const tmpDir = mkdtempSync(join(cacheRoot, "atlas-perf-"))
const harnessEntry = join(tmpDir, "harness.tsx")

const harnessSrc = `
import { createRoot } from "react-dom/client"
import { useEffect, useMemo, useState } from "react"
import { WorldMap } from ${JSON.stringify(join(repo, "src/web/atlas/world-map.tsx"))}
import { worldModel } from ${JSON.stringify(join(repo, "src/web/atlas/cities.ts"))}
import { counts } from ${JSON.stringify(join(repo, "src/web/counts.ts"))}
import { atlasModel } from ${JSON.stringify(join(repo, "src/web/atlas/model.ts"))}
import { madeUpWorld } from ${JSON.stringify(join(repo, "deploy/made-up-worlds.ts"))}
import { NOW } from ${JSON.stringify(join(repo, "deploy/made-up.ts"))}

type Scenario = { cities: number; quests: number; w: number; h: number; seq: number; name?: string }

declare global {
  interface Window {
    __selectLog: Array<{ kind: "city" | "citadel" | "clear"; id: string | null }>
    __clearLog: () => void
    __addQuests: (count: number) => void
    __setScenario: (s: Scenario) => void
    __rename: (name: string) => void
    __renderedSeq: number
    __worldMeta: {
      cities: Array<{ id: string; name: string }>
      leaderFields: string[]
    }
  }
}

window.__selectLog = []
window.__renderedSeq = -1

function App() {
  const [scenario, setScenario] = useState<Scenario>({ cities: 0, quests: 3, w: 360, h: 414, seq: 0 })
  const [extraQuests, setExtraQuests] = useState<ReturnType<typeof madeUpWorld>["quests"]>([])
  const [selectedId, setSelectedId] = useState<string | null>(null)

  const base = useMemo(
    () => {
      const data = madeUpWorld({ cities: scenario.cities, quests: scenario.quests })
      if (scenario.name) data.project.name = scenario.name
      return data
    },
    [scenario.cities, scenario.quests, scenario.name],
  )
  const mapProject = useMemo(
    () => ({ ...base.project, id: base.project.id + "-s" + scenario.seq }),
    [base.project, scenario.seq],
  )

  const quests = useMemo(() => (extraQuests.length ? [...base.quests, ...extraQuests] : base.quests), [base.quests, extraQuests])

  const scope = useMemo(
    () => counts({ projects: [base.project], quests, tasks: base.tasks, leaders: base.leaders, now: NOW }).forProject(base.project.id),
    [base.project, base.tasks, base.leaders, quests],
  )

  const model = useMemo(
    () => atlasModel({ project: base.project, quests, tasks: base.tasks, messages: [], sending: [], leaders: base.leaders, now: NOW }),
    [base.project, base.tasks, base.leaders, quests],
  )

  const world = useMemo(
    () => {
      const world = worldModel({ project: base.project, quests, leaders: base.leaders, scope, model, now: NOW })
      // Keep the generated cities, but exercise every citadel number together, independent of ETA history.
      if (scenario.cities === 7 && scenario.quests === 150) {
        Object.assign(world.citadel, { tone: "you", needs: 2, running: 10, waiting: 3, eta: "~45 min", stuck: 2 })
      }
      return world
    },
    [base.project, quests, base.leaders, scope, model, scenario.cities, scenario.quests],
  )

  useEffect(() => {
    window.__rename = name => setScenario(prev => ({ ...prev, name }))
    window.__setScenario = (next: Scenario) => {
      window.__selectLog = []
      setSelectedId(null)
      setExtraQuests([])
      setScenario(next)
    }
  }, [])

  useEffect(() => {
    const rawCities = Array.isArray((world as { cities?: unknown }).cities)
      ? ((world as { cities: Array<{ id?: string; name?: string }> }).cities)
      : []
    window.__worldMeta = {
      cities: rawCities
        .filter(c => typeof c.id === "string" && typeof c.name === "string")
        .map(c => ({ id: c.id!, name: c.name! })),
      leaderFields: [...new Set(base.leaders.map(l => l.field).filter(Boolean))],
    }
    window.__clearLog = () => {
      window.__selectLog = []
      setSelectedId(null)
    }
    window.__addQuests = (count: number) => {
      const states = ["working", "asking", "posted", "delivered"] as const
      setExtraQuests(prev => {
        const startN = base.quests.length + prev.length + 100
        const added = Array.from({ length: count }, (_, i) => {
          const leader = base.leaders.length ? base.leaders[i % base.leaders.length] : undefined
          const st = states[i % states.length]!
          const n = startN + i
          return {
            id: "q-added-" + n,
            n,
            project: base.project.id,
            title: "Added quest #" + n,
            goal: "Verify city stays at the same world position.",
            state: st,
            round: 1,
            at: NOW - (i + 1) * 60_000,
            ...(leader ? { hero: leader.id } : {}),
            ...(st === "delivered" ? { ended: NOW - i * 30_000 } : {}),
            events: [{ at: NOW - (i + 1) * 60_000, what: "posted" as const }],
          }
        })
        return [...prev, ...added]
      })
    }
    window.__renderedSeq = scenario.seq
  }, [base.leaders, base.project.id, base.quests.length, scenario.seq, world])

  return (
    <main
      className="atlas"
      style={{
        width: scenario.w + "px",
        height: scenario.h + "px",
        position: "relative",
        display: "flex",
        flexDirection: "column",
        overflow: "hidden",
        background: "var(--ground)",
      }}
    >
      <WorldMap
        key={scenario.seq}
        project={mapProject}
        world={world}
        selectedId={selectedId}
        announcement=""
        onSelectCity={(c: string | { id: string }) => {
          const id = typeof c === "string" ? c : c.id
          window.__selectLog.push({ kind: "city", id })
          setSelectedId(id)
        }}
        onSelectCitadel={() => {
          window.__selectLog.push({ kind: "citadel", id: "citadel" })
          setSelectedId("citadel")
        }}
        onClearSelection={() => {
          window.__selectLog.push({ kind: "clear", id: null })
          setSelectedId(null)
        }}
      />
    </main>
  )
}

createRoot(document.getElementById("root")!).render(<App />)
`
await Bun.write(harnessEntry, harnessSrc)

const built = await Bun.build({
  entrypoints: [harnessEntry],
  outdir: tmpDir,
  target: "browser",
  splitting: true,
  define: { "process.env.NODE_ENV": '"production"' },
})
need(built.success, `atlas-perf build failed: ${built.logs.map(l => l.message).join("; ")}`)

const tokensCss = readFileSync(join(repo, "src/web/design/tokens.css"), "utf8")
const styleCss = readFileSync(join(repo, "src/web/style.css"), "utf8")
const kitCss = readFileSync(join(repo, "src/web/game/kit.css"), "utf8")
const mainJs = built.outputs.find(o => o.path.endsWith("harness.js"))
need(mainJs, "atlas-perf build did not emit harness.js")
const assetMap = new Map<string, Blob>()
for (const o of built.outputs) {
  assetMap.set("/" + o.path.slice(tmpDir.length + 1), o)
}

const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch(req) {
    const u = new URL(req.url)
    if (u.pathname === "/") {
      const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${tokensCss}\n${styleCss}\n${kitCss}</style></head><body style="margin:0;background:var(--ground)"><div id="root"></div><script type="module" src="/${mainJs.path.slice(tmpDir.length + 1)}"></script></body></html>`
      return new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } })
    }
    const f = assetMap.get(u.pathname)
    if (f) return new Response(f)
    return new Response("not found", { status: 404 })
  },
})

const userDir = mkdtempSync(join(tmpdir(), "atlas-chrome-"))
const proc = Bun.spawn(
  [chromeBin, "--headless", "--remote-debugging-port=0", "--no-sandbox", "--disable-gpu", `--user-data-dir=${userDir}`],
  { stderr: "pipe", stdout: "ignore" },
)

let wsUrl = ""
{
  const dec = new TextDecoder()
  let buf = ""
  for await (const chunk of proc.stderr as unknown as AsyncIterable<Uint8Array>) {
    buf += dec.decode(chunk)
    const m = buf.match(/ws:\/\/\S+/)
    if (m) {
      wsUrl = m[0]
      break
    }
  }
}
need(wsUrl, "Chromium did not expose CDP websocket")

const ws = new WebSocket(wsUrl)
await new Promise<void>(r => {
  ws.onopen = () => r()
})
let seq = 0
const pending = new Map<number, (v: any) => void>()
ws.onmessage = e => {
  const msg = JSON.parse(String(e.data))
  if (msg.id && pending.has(msg.id)) {
    const fn = pending.get(msg.id)!
    pending.delete(msg.id)
    fn(msg.result ?? msg.error)
  }
}
const send = (method: string, params: object = {}, sessionId?: string) =>
  new Promise<any>(r => {
    const id = ++seq
    pending.set(id, r)
    ws.send(JSON.stringify({ id, method, params, sessionId }))
  })

type CamSnapshot = { x: number; y: number; z: number }
type SelectEntry = { kind: "city" | "citadel" | "clear"; id: string | null }

try {
  const { targetId } = await send("Target.createTarget", { url: "about:blank" })
  const { sessionId: sid } = await send("Target.attachToTarget", { targetId, flatten: true })
  await send("Page.enable", {}, sid)
  await send("Runtime.enable", {}, sid)

  const evalJs = async <T = any>(expr: string): Promise<T> => {
    const res = await send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true }, sid)
    if (res?.exceptionDetails) {
      throw new Error(`Page error: ${res.exceptionDetails.exception?.description ?? res.exceptionDetails.text ?? "unknown"}`)
    }
    return res?.result?.value as T
  }

  const waitFrames = () => evalJs(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`)

  let pageBooted = false
  let scenarioSeq = 0

  const bootPage = async () => {
    if (pageBooted) return
    await send(
      "Emulation.setDeviceMetricsOverride",
      { width: 360, height: 414, deviceScaleFactor: 2, mobile: true },
      sid,
    )
    await send("Page.navigate", { url: `http://127.0.0.1:${server.port}/` }, sid)
    let booted = false
    for (let i = 0; i < 400; i++) {
      if (await evalJs<boolean>(`typeof window.__setScenario === "function"`)) {
        booted = true
        break
      }
      await Bun.sleep(50)
    }
    need(booted, "atlas-perf harness did not boot within 20s")
    pageBooted = true
  }

  const openWorld = async (opts: { cities: number; quests: number; w: number; h: number; mobile: boolean; dpr: number }) => {
    await bootPage()
    await send(
      "Emulation.setDeviceMetricsOverride",
      { width: opts.w, height: opts.h, deviceScaleFactor: opts.dpr, mobile: opts.mobile },
      sid,
    )
    await send("Emulation.setTouchEmulationEnabled", { enabled: opts.mobile, maxTouchPoints: opts.mobile ? 5 : 1 }, sid)
    const nextSeq = ++scenarioSeq
    await evalJs(`window.__setScenario(${JSON.stringify({ cities: opts.cities, quests: opts.quests, w: opts.w, h: opts.h, seq: nextSeq })})`)
    const readyExpr = `Boolean(
      window.__renderedSeq === ${nextSeq} &&
      document.querySelector(".atlas-stage") &&
      document.querySelector(".atlas-world") &&
      document.querySelector("button.atlas-citadel") &&
      document.querySelector(".atlas-controls") &&
      document.querySelectorAll("button.atlas-city[data-place]").length === ${opts.cities}
    )`
    let ready = false
    for (let i = 0; i < 400; i++) {
      if (await evalJs<boolean>(readyExpr)) {
        ready = true
        break
      }
      await Bun.sleep(50)
    }
    need(ready, `WorldMap did not render cleanly for cities=${opts.cities}, quests=${opts.quests} at ${opts.w}x${opts.h}`)
    await evalJs("document.fonts.ready.then(() => true)")
    await waitFrames()
    await Bun.sleep(40)
  }

  const readCam = () =>
    evalJs<CamSnapshot>(`(() => {
      const el = document.querySelector(".atlas-world")
      const m = new DOMMatrix(getComputedStyle(el).transform)
      return { x: m.e, y: m.f, z: Math.hypot(m.a, m.b) }
    })()`)

  const readLog = () => evalJs<SelectEntry[]>(`window.__selectLog`)
  const clearLog = () => evalJs(`window.__clearLog()`)

  const findControlCenter = (name: string) =>
    evalJs<{ x: number; y: number } | null>(`(() => {
      const want = ${JSON.stringify(name.toLowerCase())}
      const btns = [...document.querySelectorAll(".atlas-controls button")]
      const match = btns.find(b => {
        const label = (b.getAttribute("aria-label") || b.textContent || "").trim().toLowerCase()
        return label === want || label.includes(want)
      })
      if (!match) return null
      const r = match.getBoundingClientRect()
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
    })()`)

  const findVisibleCity = () =>
    evalJs<{ id: string; x: number; y: number } | null>(`(() => {
      const st = document.querySelector(".atlas-stage").getBoundingClientRect()
      const ctrlBtns = [...document.querySelectorAll(".atlas-controls button")].map(b => b.getBoundingClientRect())
      const cities = [...document.querySelectorAll("button.atlas-city[data-place]")]
      for (const c of cities) {
        const r = c.getBoundingClientRect()
        const cx = r.left + r.width / 2
        const cy = r.top + r.height / 2
        if (cx < st.left + 8 || cx > st.right - 8 || cy < st.top + 8 || cy > st.bottom - 8) continue
        const hitCtrl = ctrlBtns.some(cr => cx >= cr.left && cx <= cr.right && cy >= cr.top && cy <= cr.bottom)
        if (hitCtrl) continue
        return { id: c.getAttribute("data-place"), x: cx, y: cy }
      }
      return null
    })()`)

  const camClose = (a: CamSnapshot, b: CamSnapshot) =>
    Math.abs(a.x - b.x) < 2 && Math.abs(a.y - b.y) < 2 && Math.abs(a.z - b.z) < 0.02

  // -------------------------------------------------------------------------
  // 1. Layout & visibility checks across 0, 1, 7, 8, 20 cities x 3, 150 quests x 3 viewports
  // -------------------------------------------------------------------------
  const cityCounts = [0, 1, 7, 8, 20]
  const questCounts = [3, 150]
  const viewports = [
    { w: 360, h: 414, mobile: true, dpr: 2 },
    { w: 390, h: 440, mobile: true, dpr: 2 },
    { w: 788, h: 720, mobile: false, dpr: 1 },
    { w: 1440, h: 900, mobile: false, dpr: 1 },
  ]

  const fitExpression = `(${atlasFit.toString()})()`
  const requireFit = async (label: string) => {
    const issues = await evalJs<string[]>(fitExpression)
    need(!issues.length, issues.map(issue => `${label}: ${issue}`).join("\n"))
  }

  const checkFullCitadel = async (label: string, name: string) => {
    const rendered = await evalJs<Record<string, string>>(`(() => {
      const card = document.querySelector("button.atlas-citadel")
      const visible = el => el?.checkVisibility({ opacityProperty: true, visibilityProperty: true }) ? el.innerText.trim() : ""
      const values = {
        name: visible(card.querySelector(".atlas-citadel-name")),
        aria: card.getAttribute("aria-label"),
        caption: visible(card.querySelector(".atlas-citadel-caption")),
      }
      for (const el of card.querySelectorAll(".atlas-num[data-kind]")) {
        values[el.dataset.kind] = visible(el)
      }
      return values
    })()`)
    const heading = `${name} Citadel`
    need(rendered.name?.replace(/\s+/g, "") === heading.replace(/ /g, "") && rendered.aria?.startsWith(heading + "."),
      `${label}: expected visible and accessible "${heading}", got ${JSON.stringify(rendered)}`)
    const expected = {
      needs: ["2", "2 need you"],
      running: ["10", "10 running"],
      waiting: ["3", "3 waiting"],
      eta: ["~45m", "Next live ~45 min"],
      caption: ["2 stuck"],
    }
    for (const [kind, choices] of Object.entries(expected)) {
      const value = rendered[kind]?.replace(/\s+/g, " ")
      need(value && choices.includes(value), `${label}: expected citadel ${kind} ${choices.join(" or ")}, got ${JSON.stringify(rendered)}`)
    }
  }

  const checkSpill = async (label: string) => {
    const issues = await evalJs<string[]>(`(() => {
      const caption = document.querySelector(".atlas-citadel-caption")
      const original = caption.style.cssText
      try {
        caption.style.transform = "translateY(200px)"
        return ${fitExpression}
      } finally {
        caption.style.cssText = original
      }
    })()`)
    await requireFit(label + " after restoring caption")
    need(issues.some(issue => /citadel/i.test(issue) && /outside/i.test(issue)),
      `${label}: missed displaced citadel caption, got ${JSON.stringify(issues)}`)
  }

  let layoutChecks = 0
  let spillChecks = 0
  let minCardPx = Infinity
  let minTextPx = Infinity
  let minBtnPx = Infinity

  for (const vp of viewports) {
    for (const cCount of cityCounts) {
      const cases = questCounts.map(quests => ({ quests, rename: "" }))
      if (cCount === 7) {
        for (const rename of ["Ichor", "North Atlantic Observatory and Coastal Research Station"]) {
          cases.push({ quests: 150, rename })
        }
      }
      for (const { quests: qCount, rename } of cases) {
        if (rename) {
          // Keep the same map mounted so only the workspace name invalidates the layout.
          await evalJs(`window.__rename(${JSON.stringify(rename)})`)
          await waitFrames()
        } else {
          await openWorld({ cities: cCount, quests: qCount, ...vp })
        }
        const label = `${rename || "Lantern"} ${cCount}c/${qCount}q @ ${vp.w}x${vp.h}`

        const fullCitadel = cCount === 7 && qCount === 150
        if (fullCitadel) await checkFullCitadel(label, rename || "Lantern")
        await requireFit(label)

        const audit = await evalJs<{
          overflow: number
          cityCount: number
          outOfSight: string[]
          overlaps: string[]
          underControls: string[]
          cutNames: string[]
          missingNames: string[]
          smallText: string[]
          minText: number
          smallButtons: string[]
          minBtn: number
          minCard: number
          missingControls: string[]
        }>(`(() => {
          const st = document.querySelector(".atlas-stage").getBoundingClientRect()
          const cities = [...document.querySelectorAll("button.atlas-city[data-place]")]
          const citadel = document.querySelector("button.atlas-citadel")
          const controls = document.querySelector(".atlas-controls")
          const ctrlButtons = [...document.querySelectorAll(".atlas-controls button")]
          const ctrlLabels = ctrlButtons.map(b => (b.getAttribute("aria-label") || b.textContent || "").trim().toLowerCase())
          const missingControls = ["zoom out", "whole world", "zoom in"].filter(
            want => !ctrlLabels.some(l => l === want || l.includes(want))
          )

          const ctrlBoxes = []
          if (controls) {
            const pe = getComputedStyle(controls).pointerEvents
            if (pe !== "none") {
              const cr = controls.getBoundingClientRect()
              if (cr.width > 0 && cr.height > 0) ctrlBoxes.push(cr)
            }
          }
          for (const b of ctrlButtons) {
            const br = b.getBoundingClientRect()
            if (br.width > 0 && br.height > 0) ctrlBoxes.push(br)
          }

          const rectsOverlap = (a, b, tol = 0.5) =>
            a.left < b.right - tol && b.left < a.right - tol && a.top < b.bottom - tol && b.top < a.bottom - tol

          const cards = [
            ...cities.map(el => ({ id: el.getAttribute("data-place") || "city", el, r: el.getBoundingClientRect() })),
            ...(citadel ? [{ id: "citadel", el: citadel, r: citadel.getBoundingClientRect() }] : []),
          ]

          const outOfSight = []
          const underControls = []
          for (const card of cards) {
            const r = card.r
            if (r.left < st.left - 1.5 || r.top < st.top - 1.5 || r.right > st.right + 1.5 || r.bottom > st.bottom + 1.5) {
              outOfSight.push(card.id + "(" + Math.round(r.left) + "," + Math.round(r.top) + "," + Math.round(r.right) + "," + Math.round(r.bottom) + " vs " + Math.round(st.width) + "x" + Math.round(st.height) + ")")
            }
            for (const cr of ctrlBoxes) {
              if (rectsOverlap(r, cr, 0.5)) {
                underControls.push(card.id)
                break
              }
            }
          }

          const overlaps = []
          for (let i = 0; i < cards.length; i++) {
            for (let j = i + 1; j < cards.length; j++) {
              if (rectsOverlap(cards[i].r, cards[j].r, 0.5)) {
                overlaps.push(cards[i].id + "<->" + cards[j].id)
              }
            }
          }

          const metaNameById = new Map((window.__worldMeta?.cities || []).map(c => [c.id, c.name]))
          const cutNames = []
          const missingNames = []
          const cityNamesOnPage = []

          const nameMatches = (visible, lines, expected) => {
            const want = expected.replace(/\\s+/g, " ").trim()
            const wantTight = want.replace(/\\s+/g, "")
            if (visible.includes("…") || visible.includes("...")) return false
            if (visible.includes(want)) return true
            if (lines.length) {
              const joinedSpace = lines.join(" ").replace(/\\s+/g, " ").trim()
              const joinedTight = lines.join("").replace(/\\s+/g, "").trim()
              if (joinedSpace === want || joinedTight === wantTight) return true
            }
            return false
          }

          for (const btn of cities) {
            const pid = btn.getAttribute("data-place") || ""
            const lineEls = [...btn.querySelectorAll(".atlas-city-line")]
            const lines = lineEls.map(el => (el.textContent || "").trim()).filter(Boolean)
            const fullText = (btn.innerText || btn.textContent || "").replace(/\\s+/g, " ").trim()
            cityNamesOnPage.push({ visible: fullText, lines })
            const expectedName = metaNameById.get(pid)
            if (expectedName && !nameMatches(fullText, lines, expectedName)) {
              missingNames.push(pid + ": expected '" + expectedName + "' in '" + (lines.join(" ") || fullText) + "'")
            }
            const els = [btn, ...btn.querySelectorAll("*")]
            for (const el of els) {
              if (el.closest(".atlas-sr-only") || el.closest("[aria-hidden='true']") || el.classList.contains("atlas-city-glow")) continue
              const cs = getComputedStyle(el)
              const clipsX = cs.overflowX !== "visible"
              const clipsY = cs.overflowY !== "visible"
              const hasText = [...el.childNodes].some(n => n.nodeType === 3 && (n.textContent || "").trim().length > 0)
              if (!hasText && !clipsX && !clipsY) continue
              if ((hasText || clipsX) && el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 1) {
                cutNames.push(pid + ": scrollWidth " + el.scrollWidth + " > clientWidth " + el.clientWidth)
              }
              if ((hasText || clipsY) && el.clientHeight > 0 && el.scrollHeight > el.clientHeight + 1) {
                cutNames.push(pid + ": scrollHeight " + el.scrollHeight + " > clientHeight " + el.clientHeight)
              }
            }
          }
          for (const field of window.__worldMeta?.leaderFields || []) {
            if (!cityNamesOnPage.some(c => nameMatches(c.visible, c.lines, field))) {
              missingNames.push("field '" + field + "' missing from city cards")
            }
          }

          const effectiveScale = (el) => {
            let s = 1
            for (let cur = el; cur && cur !== document.body; cur = cur.parentElement) {
              const tr = getComputedStyle(cur).transform
              if (tr && tr !== "none") {
                const m = new DOMMatrix(tr)
                const sc = Math.hypot(m.a, m.b)
                if (sc > 0) s *= sc
              }
            }
            return s
          }

          let minText = Infinity
          const smallText = []
          const walker = document.createTreeWalker(document.querySelector("main.atlas"), NodeFilter.SHOW_TEXT)
          let node
          while ((node = walker.nextNode())) {
            if (!(node.textContent || "").trim()) continue
            const el = node.parentElement
            if (!el || el.tagName === "STYLE" || el.tagName === "SCRIPT") continue
            if (el.closest(".atlas-sr-only") || el.closest("[aria-hidden='true']")) continue
            const cs = getComputedStyle(el)
            if (cs.display === "none" || cs.visibility === "hidden" || parseFloat(cs.opacity) === 0) continue
            const r = el.getBoundingClientRect()
            if (r.width === 0 || r.height === 0) continue
            const px = parseFloat(cs.fontSize) * effectiveScale(el)
            if (px < minText) minText = px
            if (px < 11.9) {
              smallText.push((el.textContent || "").trim().slice(0, 24) + "=" + px.toFixed(1) + "px")
            }
          }

          let minBtn = Infinity
          const smallButtons = []
          for (const btn of document.querySelectorAll("main.atlas button")) {
            if (btn.closest(".atlas-sr-only")) continue
            const cs = getComputedStyle(btn)
            if (cs.display === "none" || cs.visibility === "hidden") continue
            const { width: w, height: h } = btn.getBoundingClientRect()
            const dim = Math.min(w, h)
            if (dim < minBtn) minBtn = dim
            if (w < 44 || h < 44) {
              smallButtons.push((btn.getAttribute("aria-label") || btn.getAttribute("data-place") || btn.textContent || "btn").trim().slice(0, 24) + "=" + w + "x" + h)
            }
          }

          return {
            overflow: document.documentElement.scrollWidth - innerWidth,
            cityCount: cities.length,
            outOfSight,
            overlaps,
            underControls,
            cutNames,
            missingNames,
            smallText,
            minText: Number.isFinite(minText) ? minText : 12,
            smallButtons,
            minBtn,
            minCard: Math.min(...cards.map(({ r }) => Math.min(r.width, r.height))),
            missingControls,
          }
        })()`)

        need(audit.missingControls.length === 0, `${label}: missing controls ${audit.missingControls.join(", ")}`)
        need(audit.overflow <= 0, `${label}: horizontal overflow ${audit.overflow}px`)
        need(audit.outOfSight.length === 0, `${label}: cards out of sight: ${audit.outOfSight.join(", ")}`)
        need(audit.overlaps.length === 0, `${label}: overlapping cards: ${audit.overlaps.join(", ")}`)
        need(audit.underControls.length === 0, `${label}: cards under controls: ${audit.underControls.join(", ")}`)
        need(audit.cutNames.length === 0, `${label}: cut names: ${audit.cutNames.slice(0, 5).join("; ")}`)
        need(audit.missingNames.length === 0, `${label}: missing full names: ${audit.missingNames.slice(0, 5).join("; ")}`)
        need(audit.smallText.length === 0, `${label}: text < 12px on screen: ${audit.smallText.slice(0, 5).join(", ")}`)
        need(audit.smallButtons.length === 0, `${label}: buttons < 44x44: ${audit.smallButtons.slice(0, 5).join(", ")}`)

        if (audit.minText < minTextPx) minTextPx = audit.minText
        if (audit.minBtn < minBtnPx) minBtnPx = audit.minBtn
        minCardPx = Math.min(minCardPx, audit.minCard)
        if (fullCitadel) {
          await checkSpill(label)
          spillChecks++
        }
        layoutChecks++
      }
    }
  }

  need(layoutChecks === 12 * viewports.length && spillChecks === 3 * viewports.length,
    `Incomplete atlas matrix: ${layoutChecks} layouts, ${spillChecks} caption spill checks`)

  // -------------------------------------------------------------------------
  // 2A. Touch interactions (1-finger pan, tap opens city, 2-finger pinch zoom, Whole world)
  // -------------------------------------------------------------------------
  let touchPassed = false
  let mousePassed = false
  let wheelPassed = false
  let buttonsPassed = false
  let keyboardPassed = false

  await openWorld({ cities: 8, quests: 150, w: 390, h: 440, mobile: true, dpr: 2 })
  {
    const initial = await readCam()
    const dragCity = await findVisibleCity()
    need(dragCity, "No visible city found for touch drag test")
    await clearLog()

    // One-finger drag starting right on a city moves the world and opens nothing
    const stepX = dragCity.x > 195 ? -10 : 10
    const stepY = dragCity.y > 220 ? -6 : 6
    await send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x: Math.round(dragCity.x), y: Math.round(dragCity.y), id: 1 }],
    }, sid)
    for (let step = 1; step <= 6; step++) {
      await send("Input.dispatchTouchEvent", {
        type: "touchMove",
        touchPoints: [{ x: Math.round(dragCity.x + step * stepX), y: Math.round(dragCity.y + step * stepY), id: 1 }],
      }, sid)
      await Bun.sleep(16)
    }
    await send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }, sid)
    // Let the drag's 300 ms click-suppression window expire before a separate tap.
    // Keep logging throughout so a delayed drag click still fails this assertion.
    await Bun.sleep(350)

    const afterDrag = await readCam()
    const dragLog = await readLog()
    need(Math.hypot(afterDrag.x - initial.x, afterDrag.y - initial.y) > 20,
      `Touch 1-finger drag did not move world: ${JSON.stringify(initial)} -> ${JSON.stringify(afterDrag)}`)
    need(dragLog.filter(e => e.kind === "city" || e.kind === "citadel").length === 0,
      `Touch drag should open nothing, got ${JSON.stringify(dragLog)}`)

    // Tap opens exactly the tapped city
    const tapCity = await findVisibleCity()
    need(tapCity, "No visible city found for touch tap test")
    await clearLog()
    await send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x: Math.round(tapCity.x), y: Math.round(tapCity.y), id: 2 }],
    }, sid)
    await Bun.sleep(20)
    await send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }, sid)
    // Chromium may defer the synthetic click while checking for a double tap.
    const deadline = Date.now() + 2000
    while (!(await readLog()).some(e => e.kind === "city") && Date.now() < deadline) await Bun.sleep(20)
    await Bun.sleep(120)

    const tapLog = (await readLog()).filter(e => e.kind === "city")
    need(tapLog.length === 1 && tapLog[0]?.id === tapCity.id,
      `Touch tap expected city '${tapCity.id}', got ${JSON.stringify(tapLog)}`)

    // Two-finger pinch zooms
    const beforePinch = await readCam()
    const midX = 195
    const midY = 200
    await send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [
        { x: midX - 35, y: midY, id: 10 },
        { x: midX + 35, y: midY, id: 11 },
      ],
    }, sid)
    for (let step = 1; step <= 6; step++) {
      const spread = 35 + step * 14
      await send("Input.dispatchTouchEvent", {
        type: "touchMove",
        touchPoints: [
          { x: midX - spread, y: midY, id: 10 },
          { x: midX + spread, y: midY, id: 11 },
        ],
      }, sid)
      await Bun.sleep(16)
    }
    await send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }, sid)
    await Bun.sleep(100)

    const afterPinch = await readCam()
    need(afterPinch.z > beforePinch.z * 1.15,
      `Two-finger pinch did not zoom in: ${beforePinch.z.toFixed(3)} -> ${afterPinch.z.toFixed(3)}`)

    // Tap 'Whole world' button brings it back to where it opened
    const wholeBtn = await findControlCenter("Whole world")
    need(wholeBtn, "Whole world button not found")
    await send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x: Math.round(wholeBtn.x), y: Math.round(wholeBtn.y), id: 20 }],
    }, sid)
    await Bun.sleep(20)
    await send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }, sid)
    await Bun.sleep(360)

    const afterWhole = await readCam()
    need(camClose(afterWhole, initial),
      `Touch 'Whole world' did not return to initial fit: ${JSON.stringify(initial)} vs ${JSON.stringify(afterWhole)}`)
    touchPassed = true
  }

  // -------------------------------------------------------------------------
  // 2B. Mouse, wheel, control buttons, and keyboard at 788x720
  // -------------------------------------------------------------------------
  await openWorld({ cities: 8, quests: 150, w: 788, h: 720, mobile: false, dpr: 1 })
  {
    const initial = await readCam()

    // Mouse drag starting on a city moves the world and opens nothing
    const dragCity = await findVisibleCity()
    need(dragCity, "No visible city for mouse drag test")
    await clearLog()
    const mStepX = dragCity.x > 394 ? -12 : 12
    const mStepY = dragCity.y > 360 ? -8 : 8
    await send("Input.dispatchMouseEvent", { type: "mousePressed", x: dragCity.x, y: dragCity.y, button: "left", buttons: 1, clickCount: 1 }, sid)
    for (let step = 1; step <= 6; step++) {
      await send("Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x: dragCity.x + step * mStepX,
        y: dragCity.y + step * mStepY,
        button: "left",
        buttons: 1,
      }, sid)
      await Bun.sleep(16)
    }
    await send("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x: dragCity.x + 6 * mStepX,
      y: dragCity.y + 6 * mStepY,
      button: "left",
      buttons: 0,
      clickCount: 1,
    }, sid)
    await Bun.sleep(100)

    const afterMouseDrag = await readCam()
    const mouseDragLog = await readLog()
    need(Math.hypot(afterMouseDrag.x - initial.x, afterMouseDrag.y - initial.y) > 20,
      `Mouse drag did not move world: ${JSON.stringify(initial)} -> ${JSON.stringify(afterMouseDrag)}`)
    need(mouseDragLog.filter(e => e.kind === "city" || e.kind === "citadel").length === 0,
      `Mouse drag should open nothing, got ${JSON.stringify(mouseDragLog)}`)

    // Mouse click opens exact city
    const clickCity = await findVisibleCity()
    need(clickCity, "No visible city for mouse click test")
    await clearLog()
    await send("Input.dispatchMouseEvent", { type: "mousePressed", x: clickCity.x, y: clickCity.y, button: "left", buttons: 1, clickCount: 1 }, sid)
    await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: clickCity.x, y: clickCity.y, button: "left", buttons: 0, clickCount: 1 }, sid)
    await Bun.sleep(100)
    const clickLog = (await readLog()).filter(e => e.kind === "city")
    need(clickLog.length === 1 && clickLog[0]?.id === clickCity.id,
      `Mouse click expected city '${clickCity.id}', got ${JSON.stringify(clickLog)}`)
    mousePassed = true

    // Wheel zooms at pointer
    const beforeWheel = await readCam()
    await send("Input.dispatchMouseEvent", { type: "mouseWheel", x: 394, y: 360, deltaX: 0, deltaY: -240 }, sid)
    await Bun.sleep(100)
    const afterWheel = await readCam()
    need(afterWheel.z > beforeWheel.z * 1.1,
      `Mouse wheel did not zoom in: ${beforeWheel.z.toFixed(3)} -> ${afterWheel.z.toFixed(3)}`)
    wheelPassed = true

    // Control buttons: Whole world, Zoom in, Zoom out, Whole world
    const clickCtrl = async (name: string) => {
      const pt = await findControlCenter(name)
      need(pt, `Control button '${name}' not found`)
      await send("Input.dispatchMouseEvent", { type: "mousePressed", x: pt.x, y: pt.y, button: "left", buttons: 1, clickCount: 1 }, sid)
      await send("Input.dispatchMouseEvent", { type: "mouseReleased", x: pt.x, y: pt.y, button: "left", buttons: 0, clickCount: 1 }, sid)
      await Bun.sleep(360)
    }

    await clickCtrl("Whole world")
    need(camClose(await readCam(), initial), "Button 'Whole world' did not return to initial fit")

    await clickCtrl("Zoom in")
    const afterBtnIn = await readCam()
    need(afterBtnIn.z > initial.z * 1.2, `Button 'Zoom in' failed: ${initial.z} -> ${afterBtnIn.z}`)

    await clickCtrl("Zoom out")
    const afterBtnOut = await readCam()
    need(afterBtnOut.z < afterBtnIn.z * 0.9, `Button 'Zoom out' failed: ${afterBtnIn.z} -> ${afterBtnOut.z}`)

    await clickCtrl("Whole world")
    need(camClose(await readCam(), initial), "Button 'Whole world' after zoom did not return to fit")
    buttonsPassed = true

    // Keyboard: focus inside stage (city button), ArrowRight, +, -, 0, ArrowLeft, Home
    await evalJs(`(() => {
      const target = document.querySelector("button.atlas-city[data-place]") || document.querySelector(".atlas-stage")
      if (target instanceof HTMLElement) target.focus()
    })()`)

    const pressKey = async (key: string, code: string, vk: number, text?: string) => {
      await send("Input.dispatchKeyEvent", { type: "keyDown", key, code, windowsVirtualKeyCode: vk, ...(text ? { text } : {}) }, sid)
      await send("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode: vk }, sid)
      await Bun.sleep(360)
    }

    await pressKey("ArrowRight", "ArrowRight", 39)
    const afterArrow = await readCam()
    need(Math.abs(afterArrow.x - initial.x) > 40,
      `Keyboard ArrowRight did not pan: ${initial.x.toFixed(1)} -> ${afterArrow.x.toFixed(1)}`)

    await pressKey("+", "Equal", 187, "+")
    const afterPlus = await readCam()
    need(afterPlus.z > afterArrow.z * 1.2,
      `Keyboard '+' did not zoom in: ${afterArrow.z.toFixed(3)} -> ${afterPlus.z.toFixed(3)}`)

    await pressKey("-", "Minus", 189, "-")
    const afterMinus = await readCam()
    need(afterMinus.z < afterPlus.z * 0.9,
      `Keyboard '-' did not zoom out: ${afterPlus.z.toFixed(3)} -> ${afterMinus.z.toFixed(3)}`)

    await pressKey("0", "Digit0", 48, "0")
    need(camClose(await readCam(), initial), "Keyboard '0' did not restore Whole world")

    await pressKey("ArrowLeft", "ArrowLeft", 37)
    need(Math.abs((await readCam()).x - initial.x) > 40, "Keyboard ArrowLeft did not pan")
    await pressKey("Home", "Home", 36)
    need(camClose(await readCam(), initial), "Keyboard 'Home' did not restore Whole world")
    keyboardPassed = true
  }

  // -------------------------------------------------------------------------
  // 3. 20 cities & 150 quests at 390x640 and 4x CPU measured WHILE moving and zooming
  // -------------------------------------------------------------------------
  await openWorld({ cities: 20, quests: 150, w: 390, h: 640, mobile: true, dpr: 2 })
  await send("Emulation.setCPUThrottlingRate", { rate: 4 }, sid)
  await Bun.sleep(200)

  await evalJs(`(() => {
    window.__perfDone = false
    const times = []
    const xs = []
    const zs = []
    let prev = 0
    window.__perfPromise = new Promise(resolve => {
      function step(now) {
        if (prev > 0) times.push(now - prev)
        prev = now
        const el = document.querySelector(".atlas-world")
        const m = new DOMMatrix(getComputedStyle(el).transform)
        xs.push(m.e)
        zs.push(Math.hypot(m.a, m.b))
        if (window.__perfDone && times.length >= 30) {
          const avg = times.reduce((a, b) => a + b, 0) / times.length
          const minZ = Math.min(...zs)
          const maxZ = Math.max(...zs)
          resolve({
            avg,
            fps: 1000 / avg,
            max: Math.max(...times),
            frames: times.length,
            movedDist: Math.max(...xs) - Math.min(...xs),
            zoomRatio: minZ > 0 ? maxZ / minZ : 1,
            overflow: document.documentElement.scrollWidth - innerWidth,
          })
        } else {
          requestAnimationFrame(step)
        }
      }
      requestAnimationFrame(step)
    })
  })()`)

  // Actively pan with one finger
  await send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: 260, y: 300, id: 50 }] }, sid)
  for (let i = 1; i <= 24; i++) {
    await send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [{ x: Math.round(260 - i * 6), y: Math.round(300 - i * 3), id: 50 }],
    }, sid)
    await Bun.sleep(16)
  }
  await send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }, sid)

  // Actively zoom in and out with two fingers
  await send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [{ x: 155, y: 300, id: 60 }, { x: 235, y: 300, id: 61 }],
  }, sid)
  for (let i = 1; i <= 18; i++) {
    const spread = i <= 10 ? 40 + i * 10 : 140 - (i - 10) * 10
    await send("Input.dispatchTouchEvent", {
      type: "touchMove",
      touchPoints: [{ x: 195 - spread, y: 300, id: 60 }, { x: 195 + spread, y: 300, id: 61 }],
    }, sid)
    await Bun.sleep(16)
  }
  await send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }, sid)

  const perf = await evalJs<{
    avg: number
    fps: number
    max: number
    frames: number
    movedDist: number
    zoomRatio: number
    overflow: number
  }>(`(() => { window.__perfDone = true; return window.__perfPromise })()`)

  await send("Emulation.setCPUThrottlingRate", { rate: 1 }, sid)

  need(perf.overflow <= 0, `20c/150q @ 390x640 overflow: ${perf.overflow}`)
  need(perf.movedDist > 20 && perf.zoomRatio > 1.15,
    `Perf measurement did not move & zoom the world (moved=${perf.movedDist.toFixed(1)}px, zoomRatio=${perf.zoomRatio.toFixed(3)})`)
  const minFps = process.env.ICHOR_PERF ? 55 : 30
  need(perf.fps >= minFps,
    `20c/150q @ 4x CPU while moving/zooming is not smooth: ${perf.fps.toFixed(1)} fps < ${minFps} (avg=${perf.avg.toFixed(1)}ms, max=${perf.max.toFixed(1)}ms)`)

  // -------------------------------------------------------------------------
  // 4. prefers-reduced-motion: glow stands still & Whole world arrives by next frame
  // -------------------------------------------------------------------------
  await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] }, sid)
  await openWorld({ cities: 8, quests: 150, w: 390, h: 440, mobile: true, dpr: 2 })
  {
    const glowCheck = await evalJs<{ count: number; moving: string[] }>(`(() => {
      const glows = [...document.querySelectorAll(".atlas-city-glow")]
      const moving = []
      for (const g of glows) {
        const cs = getComputedStyle(g)
        const cssRunning = cs.animationName !== "none" && cs.animationPlayState !== "paused" && cs.animationDuration !== "0s"
        const webRunning = g.getAnimations().some(a => a.playState === "running")
        if (cssRunning || webRunning) moving.push(cs.animationName)
      }
      return { count: glows.length, moving }
    })()`)
    need(glowCheck.moving.length === 0,
      `prefers-reduced-motion must stop .atlas-city-glow animations, still running: ${JSON.stringify(glowCheck.moving)}`)

    const initial = await readCam()
    // Move away using Zoom in button (instant under reduced motion)
    await evalJs(`(() => {
      const btn = [...document.querySelectorAll(".atlas-controls button")].find(b =>
        /zoom in/i.test((b.getAttribute("aria-label") || b.textContent || "").trim())
      )
      btn?.click()
    })()`)
    await waitFrames()
    const zoomed = await readCam()
    need(zoomed.z > initial.z * 1.2, `Reduced-motion Zoom in did not jump: ${initial.z} -> ${zoomed.z}`)

    // Click Whole world and check on the VERY NEXT animation frame
    const nextFrame = await evalJs<CamSnapshot>(`new Promise(resolve => {
      const btn = [...document.querySelectorAll(".atlas-controls button")].find(b =>
        /whole world/i.test((b.getAttribute("aria-label") || b.textContent || "").trim())
      )
      btn.click()
      requestAnimationFrame(() => {
        const el = document.querySelector(".atlas-world")
        const m = new DOMMatrix(getComputedStyle(el).transform)
        resolve({ x: m.e, y: m.f, z: Math.hypot(m.a, m.b) })
      })
    })`)
    need(camClose(nextFrame, initial),
      `Reduced-motion 'Whole world' must finish by next frame: expected ${JSON.stringify(initial)}, got ${JSON.stringify(nextFrame)}`)
  }
  await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "no-preference" }] }, sid)

  // -------------------------------------------------------------------------
  // 5. City buttons keep their places in the world when quests are added
  // -------------------------------------------------------------------------
  await openWorld({ cities: 8, quests: 3, w: 788, h: 720, mobile: false, dpr: 1 })
  let maxCityDrift = 0
  {
    const readWorldSpots = () =>
      evalJs<Record<string, { cx: number; cy: number; lx: number; ly: number }>>(`(() => {
        const worldEl = document.querySelector(".atlas-world")
        const wr = worldEl.getBoundingClientRect()
        const m = new DOMMatrix(getComputedStyle(worldEl).transform)
        const z = Math.hypot(m.a, m.b) || 1
        const out = {}
        for (const btn of document.querySelectorAll("button.atlas-city[data-place]")) {
          const r = btn.getBoundingClientRect()
          out[btn.getAttribute("data-place")] = {
            cx: (r.left + r.width / 2 - wr.left) / z,
            cy: (r.top + r.height / 2 - wr.top) / z,
            lx: (r.left - wr.left) / z,
            ly: (r.top - wr.top) / z,
          }
        }
        return out
      })()`)

    const before = await readWorldSpots()
    const beforeIds = Object.keys(before).sort()
    need(beforeIds.length === 8, `Expected 8 cities before adding quests, got ${beforeIds.length}`)

    await evalJs(`window.__addQuests(24)`)
    await waitFrames()
    await Bun.sleep(100)

    const after = await readWorldSpots()
    const afterIds = Object.keys(after).sort()
    need(JSON.stringify(beforeIds) === JSON.stringify(afterIds),
      `City set changed when quests were added: ${JSON.stringify(beforeIds)} -> ${JSON.stringify(afterIds)}`)

    for (const id of beforeIds) {
      const a = before[id]!
      const b = after[id]!
      const drift = Math.min(Math.hypot(b.cx - a.cx, b.cy - a.cy), Math.hypot(b.lx - a.lx, b.ly - a.ly))
      if (drift > maxCityDrift) maxCityDrift = drift
      need(drift <= 2, `City '${id}' jumped by ${drift.toFixed(1)}px in world space when quests were added`)
    }
  }

  const interactions = `touch=${touchPassed ? "ok" : "fail"}, mouse=${mousePassed ? "ok" : "fail"}, wheel=${wheelPassed ? "ok" : "fail"}, buttons=${buttonsPassed ? "ok" : "fail"}, keyboard=${keyboardPassed ? "ok" : "fail"}`
  need(
    touchPassed && mousePassed && wheelPassed && buttonsPassed && keyboardPassed,
    `Incomplete interaction checks: ${interactions}`,
  )

  console.log(
    `All atlas-perf checks passed (layouts=${layoutChecks}, minText=${minTextPx.toFixed(1)}px, minBtn=${minBtnPx}px, minCard=${minCardPx}px, citadel spill counter-test=PASS (${spillChecks}), interactions=[${interactions}], 20c/150q@4xCPU=${perf.fps.toFixed(1)}fps avg=${perf.avg.toFixed(1)}ms max=${perf.max.toFixed(1)}ms, reduced-motion=ok, maxCityDrift=${maxCityDrift.toFixed(2)}px).`,
  )
} finally {
  ws.close()
  proc.kill()
  await proc.exited
  server.stop(true)
  rmSync(tmpDir, { recursive: true, force: true })
  rmSync(userDir, { recursive: true, force: true })
}
