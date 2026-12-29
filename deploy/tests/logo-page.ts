/**
 * Checks for workspace logos in the web UI:
 * - pure plate contrast decisions across black, white, coloured, half-transparent, empty,
 *   opaque-with-white-edge, opaque-with-dark-edge, opaque-coloured, wide wordmark and two-tone logos
 *   on dark and light grounds (including the chosen rail row `--raise`)
 * - static safety audit: no code under src/web/ puts a logo's content into the DOM
 * - History receives its picture from the caller
 * - SSR rendering of WorkspaceLogo, quest page crumb, and HistoryPage picture prop
 */
import { readdirSync, readFileSync, statSync } from "node:fs"
import { join, resolve } from "node:path"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { Project, Quest } from "../../src/types.ts"
import { HistoryPage } from "../../src/web/game/history.tsx"
import { GROUNDS, needsPlate, plateFor, resolveGround, type RGB } from "../../src/web/plate.ts"
import { QuestPageView } from "../../src/web/game/quest.tsx"
import { WorkspaceLogo } from "../../src/web/ui.tsx"
import { findChromium, verifyLogosInBrowser } from "../logo-shots.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

const W = 32
const H = 32

function makePixels(paint: (x: number, y: number) => [number, number, number, number]): Uint8ClampedArray {
  const out = new Uint8ClampedArray(W * H * 4)
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const [r, g, b, a] = paint(x, y)
      const i = (y * W + x) * 4
      out[i] = r
      out[i + 1] = g
      out[i + 2] = b
      out[i + 3] = a
    }
  }
  return out
}

/** Centered mark (16×16) on a transparent 32×32 canvas. */
const centeredMark = (r: number, g: number, b: number, a = 255) =>
  makePixels((x, y) => (x >= 8 && x < 24 && y >= 8 && y < 24 ? [r, g, b, a] : [0, 0, 0, 0]))

const darkGrounds: [string, RGB][] = [
  ["dark ground", GROUNDS.dark.ground],
  ["dark plate", GROUNDS.dark.plate],
  ["dark raise (chosen rail row)", GROUNDS.dark.raise],
]
const lightGrounds: [string, RGB][] = [
  ["light ground", GROUNDS.light.ground],
  ["light plate", GROUNDS.light.plate],
  ["light raise (chosen rail row)", GROUNDS.light.raise],
]

// --- 1. Pure plate decision checks on both grounds ---

// On the selected workspace, a charcoal logo needs a light backing. The same
// file can stand on its own against the black background of unselected rows.
{
  const charcoal = centeredMark(76, 76, 76)
  need(needsPlate(charcoal, W, H, GROUNDS.dark.ground) === "none", "Charcoal logo on OLED black needs no plate")
  need(needsPlate(charcoal, W, H, GROUNDS.dark.raise) === "light", "Charcoal logo vanishes on the selected workspace")
  const tokens = readFileSync(resolve(import.meta.dir, "../../src/web/design/tokens.css"), "utf8")
  for (const [name, rgb] of Object.entries(GROUNDS.dark)) {
    const hex = "#" + rgb.map(c => c.toString(16).padStart(2, "0")).join("")
    need(tokens.includes(`--${name}: ${hex};`), `Logo measurement drifted from --${name}`)
  }
}

// 1a. Black on transparent: needs light plate on dark, none on light.
{
  const black = centeredMark(0, 0, 0, 255)
  for (const [name, g] of darkGrounds) {
    need(needsPlate(black, W, H, g) === "light", `black on ${name} must get light plate`)
  }
  for (const [name, g] of lightGrounds) {
    need(needsPlate(black, W, H, g) === "none", `black on ${name} must need no plate`)
  }
}

// 1b. White on transparent: none on dark, needs dark plate on light.
{
  const white = centeredMark(255, 255, 255, 255)
  for (const [name, g] of darkGrounds) {
    need(needsPlate(white, W, H, g) === "none", `white on ${name} must need no plate`)
  }
  for (const [name, g] of lightGrounds) {
    need(needsPlate(white, W, H, g) === "dark", `white on ${name} must get dark plate`)
  }
}

// 1c. Coloured on transparent: readable on both grounds -> no plate.
{
  const colours: [string, [number, number, number]][] = [
    ["crimson", [212, 19, 40]],
    ["blue", [37, 99, 235]],
    ["green", [22, 163, 74]],
    ["orange", [249, 115, 22]],
  ]
  for (const [label, [r, g, b]] of colours) {
    const px = centeredMark(r, g, b, 255)
    for (const [gName, ground] of [...darkGrounds, ...lightGrounds]) {
      need(needsPlate(px, W, H, ground) === "none", `${label} on ${gName} must need no plate`)
    }
  }
}

// 1d. Half transparent (50% black and 50% white).
{
  const halfBlack = centeredMark(0, 0, 0, 128)
  for (const [name, g] of darkGrounds) {
    need(needsPlate(halfBlack, W, H, g) === "light", `half-transparent black on ${name} must get light plate`)
  }
  for (const [name, g] of lightGrounds) {
    need(needsPlate(halfBlack, W, H, g) === "none", `half-transparent black on ${name} must need no plate`)
  }

  const halfWhite = centeredMark(255, 255, 255, 128)
  for (const [name, g] of darkGrounds) {
    need(needsPlate(halfWhite, W, H, g) === "none", `half-transparent white on ${name} must need no plate`)
  }
  for (const [name, g] of lightGrounds) {
    need(needsPlate(halfWhite, W, H, g) === "dark", `half-transparent white on ${name} must get dark plate`)
  }
}

// 1e. Empty / unmeasurable: falls back to contrasting plate on both grounds without crashing.
{
  const empty = new Uint8ClampedArray(W * H * 4)
  for (const [name, g] of darkGrounds) {
    need(needsPlate(empty, W, H, g) === "light", `empty on ${name} must fall back to light plate`)
    need(needsPlate(new Uint8ClampedArray(0), 0, 0, g) === "light", `zero-size on ${name} must fall back to light plate`)
  }
  for (const [name, g] of lightGrounds) {
    need(needsPlate(empty, W, H, g) === "dark", `empty on ${name} must fall back to dark plate`)
    need(needsPlate(new Uint8ClampedArray(0), 0, 0, g) === "dark", `zero-size on ${name} must fall back to dark plate`)
  }
}

// 1f. Opaque square with a white edge (e.g. JPEG/PNG logo on solid white square):
//     edge stands out on dark -> none; edge vanishes on light -> dark plate.
{
  const opaqueWhiteEdge = makePixels((x, y) => {
    const inside = x >= 6 && x < 26 && y >= 6 && y < 26
    return inside ? [212, 19, 40, 255] : [255, 255, 255, 255]
  })
  for (const [name, g] of darkGrounds) {
    need(needsPlate(opaqueWhiteEdge, W, H, g) === "none", `opaque with white edge on ${name} must need no plate`)
  }
  for (const [name, g] of lightGrounds) {
    need(needsPlate(opaqueWhiteEdge, W, H, g) === "dark", `opaque with white edge on ${name} must get dark plate`)
  }
}

// 1g. Opaque square with a dark edge and opaque square with a coloured edge.
{
  const opaqueBlackEdge = makePixels((x, y) => {
    const inside = x >= 8 && x < 24 && y >= 8 && y < 24
    return inside ? [255, 255, 255, 255] : [8, 9, 12, 255]
  })
  for (const [name, g] of darkGrounds) {
    need(needsPlate(opaqueBlackEdge, W, H, g) === "light", `opaque with dark edge on ${name} must get light plate`)
  }
  for (const [name, g] of lightGrounds) {
    need(needsPlate(opaqueBlackEdge, W, H, g) === "none", `opaque with dark edge on ${name} must need no plate`)
  }

  const opaqueColoured = makePixels(() => [37, 99, 235, 255])
  for (const [name, g] of [...darkGrounds, ...lightGrounds]) {
    need(needsPlate(opaqueColoured, W, H, g) === "none", `opaque coloured square on ${name} must need no plate`)
  }
}

// 1h. Wide wordmark (4:1 letterboxed in 32×32) and two-tone logo (mostly dark + small colour dot).
{
  const darkWordmark = makePixels((_, y) => (y >= 12 && y < 20 ? [12, 14, 18, 255] : [0, 0, 0, 0]))
  need(needsPlate(darkWordmark, W, H, GROUNDS.dark.ground) === "light", "dark wordmark on dark needs light plate")
  need(needsPlate(darkWordmark, W, H, GROUNDS.light.ground) === "none", "dark wordmark on light needs no plate")

  const whiteWordmark = makePixels((_, y) => (y >= 12 && y < 20 ? [252, 252, 254, 255] : [0, 0, 0, 0]))
  need(needsPlate(whiteWordmark, W, H, GROUNDS.dark.ground) === "none", "white wordmark on dark needs no plate")
  need(needsPlate(whiteWordmark, W, H, GROUNDS.light.ground) === "dark", "white wordmark on light needs dark plate")

  const twoTone = makePixels((x, y) => {
    if (y < 12 || y >= 20) return [0, 0, 0, 0]
    if (x < 6) return [212, 19, 40, 255] // small crimson mark
    return [10, 12, 15, 255] // dominant dark text
  })
  need(needsPlate(twoTone, W, H, GROUNDS.dark.ground) === "light", "mostly-dark two-tone logo on dark needs light plate")
  need(needsPlate(twoTone, W, H, GROUNDS.light.ground) === "none", "mostly-dark two-tone logo on light needs no plate")

  // Explicit surface resolution checks
  need(plateFor(resolveGround("dark", "light")) === "dark", "explicit light preview surface must resolve to light ground")
  need(plateFor(resolveGround("light", "dark")) === "light", "explicit dark preview surface must resolve to dark ground")
}

// --- 2. Static DOM safety audit across src/web/ ---

function walkFiles(dir: string): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    if (statSync(full).isDirectory()) out.push(...walkFiles(full))
    else if (/\.(ts|tsx|js)$/.test(name)) out.push(full)
  }
  return out
}

{
  const webDir = resolve(import.meta.dir, "../../src/web")
  const files = walkFiles(webDir)
  need(files.length > 10, "expected src/web source files")

  for (const file of files) {
    const src = readFileSync(file, "utf8")
    const rel = file.slice(webDir.length + 1)

    // Never inject raw HTML or SVG text into the DOM.
    need(!src.includes("dangerouslySetInnerHTML"), `${rel}: must not use dangerouslySetInnerHTML`)
    // A board departure reads the departing SVG. Reading outerHTML does not
    // insert HTML. Static previews parse only in a detached, inert template.
    const markup = rel === "game/rich-document.ts"
      ? src.replace(/const template = document\.implementation\.createHTMLDocument\(""\)\.createElement\("template"\)\s+template\.innerHTML = source\s*$/m, "")
      : src
    need(!/\.\s*(?:innerHTML|insertAdjacentHTML)\b|\.\s*outerHTML\s*(?:[+\-*/%&|^?]*=)(?!=)/.test(markup), `${rel}: must not write raw HTML into DOM`)
    need(!/\bDOMParser\b/.test(src), `${rel}: must not parse SVG/HTML with DOMParser`)
    // Only the sandboxed static report gets a frame. No source URL or
    // permissions can ride along. rich-output.ts also exercises the sandbox.
    const embeds = rel === "game/rich-output.tsx"
      ? src.replace(/<iframe sandbox="" referrerPolicy="no-referrer" title="Static HTML preview" srcDoc=\{text\}\s+onLoad=\{\(\) => setLoaded\(text\)\} \/>/, "")
      : src
    need(!/<(?:object|embed|iframe)\b/i.test(embeds), `${rel}: must not embed an object or frame`)

    // Any fetch of /logo/ must strictly be a POST upload, never fetching logo bytes to inspect or inline.
    for (const m of src.matchAll(/fetch\s*\(/g)) {
      let depth = 1
      let i = m.index! + m[0].length
      while (i < src.length && depth > 0) {
        if (src[i] === "(") depth++
        else if (src[i] === ")") depth--
        i++
      }
      const call = src.slice(m.index! + m[0].length, i - 1)
      if (/\/logo\/|\blogoUrl\b/.test(call)) {
        need(/method\s*:\s*["']POST["']/.test(call), `${rel}: fetch to /logo/ must only be POST upload, saw: ${call}`)
      }
    }

    // Never put a workspace logo inside an element with class="face" (places.ts reads Leader sigil from .face).
    need(!/className="face"[^>]*>[^<]*<(?:WorkspaceLogo|Tile)\b/.test(src), `${rel}: must not place logo inside .face`)
  }

  // History paginates through live.ts. Its logo still comes from the caller.
  const historySrc = readFileSync(join(webDir, "game/history.tsx"), "utf8")
    .replace('import { loadOlderQuests, useMoreQuests } from "../live.ts"', "")
  need(!/from\s+["']\.\.\/(?:live|ui)\.tsx?["']/.test(historySrc), "History may only import pagination from live.ts and must receive its picture as a prop")

  // ui.tsx renders workspace logos strictly via <img>.
  const uiSrc = readFileSync(join(webDir, "ui.tsx"), "utf8")
  need(uiSrc.includes("logoUrl") && uiSrc.includes("<img") && uiSrc.includes('alt=""'), "src/web/ui.tsx must render logos with <img alt=\"\">")
}

// --- 3. SSR component rendering checks ---

{
  const logoId = "a".repeat(64)
  const projWithLogo: Project = {
    id: "p-logo",
    name: "Amber",
    url: "https://example.invalid/amber.git",
    branch: "main",
    rule: "any",
    servers: [],
    push: "ask",
    models: { god: "c/m", leader: "c/m", party: "c/m", judge: "c/m", helper: "c/m" },
    logo: {
      pick: "auto",
      show: { id: logoId, type: "image/svg+xml", size: 240, w: 64, h: 64, path: "logo.svg" },
      found: { id: logoId, type: "image/svg+xml", size: 240, w: 64, h: 64, path: "logo.svg" },
    },
  }
  const projNoLogo: Project = { ...projWithLogo, id: "p-sigil", name: "SigilOnly", logo: undefined }
  const q: Quest = { id: "q1", n: 1, project: "p-logo", title: "Ship feature", goal: "Ship it", state: "working", round: 1, at: 1000 }

  // WorkspaceLogo: img when logoId present, sigil when absent
  const imgHtml = renderToStaticMarkup(createElement(WorkspaceLogo, { projectId: "p-logo", logoId, size: 40 }))
  need(imgHtml.includes(`<img src="/logo/p-logo/${logoId}" alt=""`), "WorkspaceLogo with logoId must render <img src=/logo/... alt=\"\">")
  need(!imgHtml.includes("<svg"), "WorkspaceLogo with logoId must not render an inline <svg>")

  const sigilHtml = renderToStaticMarkup(createElement(WorkspaceLogo, { projectId: "p-sigil", size: 40 }))
  need(sigilHtml.includes('<svg class="sigil"'), "WorkspaceLogo without logoId must render the sigil")
  need(!sigilHtml.includes("<img"), "WorkspaceLogo without logoId must not render an <img>")

  // QuestPageView shows workspace logo in crumb.
  const qpHtml = renderToStaticMarkup(createElement(QuestPageView, {
    q, tasks: [], project: projWithLogo, leaders: [], users: [], media: [],
    backTo: "w/p-logo/board", backLabel: "Back", backShort: "Board", tell: () => true, now: 2000,
  }))
  need(qpHtml.includes('class="gq-crumb"') && qpHtml.includes(`/logo/p-logo/${logoId}`), "QuestPageView crumb must include the quest workspace's logo")

  // HistoryPage renders optional picture prop beside the name in the head.
  const histHtml = renderToStaticMarkup(createElement(HistoryPage, {
    project: projWithLogo,
    quests: [],
    tasks: [],
    now: 2000,
    picture: createElement(WorkspaceLogo, { projectId: projWithLogo.id, logoId, size: 36 }),
  }))
  need(histHtml.includes(`/logo/p-logo/${logoId}`) && histHtml.includes("Amber"), "HistoryPage must render passed picture prop in head")
}

// --- 4. Real headless Chromium verification when Playwright Chromium is available ---

if (findChromium()) {
  await verifyLogosInBrowser({ writeShots: false })
  console.log("All logo-page checks passed (plate contrast decisions, DOM safety audit, History picture prop, SSR logo placement, and live Chromium verification across all views & reload).")
} else {
  console.log("All logo-page checks passed (plate contrast decisions, DOM safety audit, History picture prop, SSR logo placement; Chromium not installed so browser step skipped).")
}
