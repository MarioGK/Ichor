/**
 * Generates visual inspection PNGs for the pre-"Go live" gold card:
 * - Three quests (harmless, payments, stored data) at 360x640 and 390x664, dark and light
 * - One combined proof sheet (`golive-sheet.png`)
 * - One Before -> After tap comparison on the same card (`golive-before-after.png`)
 * - One wide desktop screenshot of the card on the quest page at 1440x900 (`golive-1440.png`)
 *
 * Usage: bun deploy/golive-shots.ts [folder]
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { defaults as rentDefaults } from "../src/elastic.ts"
import { goLiveProject, makeGoLiveData } from "./golive-data.ts"
import { findChromium, startBrowser, startIchor, type BrowserPage, type SeedDoc } from "./page.ts"

const outDir = resolve(process.argv[2] || join(process.env.HOME || homedir(), "ichor", "shots"))
mkdirSync(outDir, { recursive: true })

const chromeBin = findChromium()
if (!chromeBin) {
  console.error("Chromium not installed; cannot generate golive-shots.")
  process.exit(1)
}

const now = Date.now()
const data = makeGoLiveData({ projectId: goLiveProject.id, now })
const docs: SeedDoc[] = [
  { kind: "user", doc: { id: "owner", name: "Nora", email: "nora@example.invalid", role: "owner", at: now - 10_000 } },
  { kind: "project", doc: goLiveProject },
  ...data.quests.map(q => ({ kind: "quest", doc: q })),
  ...data.tasks.map(t => ({ kind: "task", doc: t })),
  ...data.media.map(m => ({ kind: "media", doc: m })),
  ...data.messages.map(m => ({ kind: "message", doc: m })),
  { kind: "server", doc: { id: "north", ssh: null, on: true, load: { at: now, online: true, cores: 4, load1: 0.2, freeGb: 8, totalGb: 16, diskGb: 50 } } },
  { kind: "settings", doc: { id: "main", rent: { ...rentDefaults } } },
]

const ichor = await startIchor({ docs, media: data.mediaBytes, ownerEmail: "nora@example.invalid" })
const browser = await startBrowser({ chromeBin })
const tmp = mkdtempSync(join(tmpdir(), "ichor-golive-shots-"))
const written: string[] = []

async function composeGrid(
  page: BrowserPage,
  title: string,
  panels: { label: string; file: string }[],
  opts: { cols: number; tileW: number; tileH: number; outPath: string },
) {
  const gap = 14
  const pad = 20
  const headH = 38
  const labelH = 22
  const rows = Math.ceil(panels.length / opts.cols)
  const totalW = pad * 2 + opts.cols * opts.tileW + (opts.cols - 1) * gap
  const totalH = pad * 2 + headH + rows * (opts.tileH + labelH) + (rows - 1) * gap
  const esc = (s: string) => s.replace(/[&<>"]/g, c => `&#${c.charCodeAt(0)};`)

  const html = `<!doctype html><meta charset="utf-8"><style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    html, body { background: #101217; color: #eceef3; font: 12px/1.3 system-ui, sans-serif; overflow: hidden; }
    body { width: ${totalW}px; height: ${totalH}px; padding: ${pad}px; display: grid; gap: 10px; align-content: start; }
    h1 { font-size: 16px; font-weight: 650; height: 28px; display: flex; align-items: center; }
    .grid { display: grid; grid-template-columns: repeat(${opts.cols}, ${opts.tileW}px); gap: ${gap}px; }
    figure { display: grid; gap: 4px; }
    figcaption { font-size: 11.5px; color: #c4cad6; font-weight: 600; height: 18px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    img { width: ${opts.tileW}px; height: ${opts.tileH}px; object-fit: contain; object-position: top; border-radius: 8px; border: 1px solid #2b2f3a; display: block; background: #000; }
  </style><body><h1>${esc(title)}</h1><div class="grid">${
    panels.map(p => `<figure><figcaption>${esc(p.label)}</figcaption><img src="${pathToFileURL(p.file).href}"></figure>`).join("")
  }</div></body>`

  const htmlFile = join(tmp, `grid-${Date.now()}-${Math.random().toString(36).slice(2)}.html`)
  writeFileSync(htmlFile, html)
  await page.setViewport({ width: totalW, height: totalH, mobile: false, theme: "dark", deviceScaleFactor: 1 })
  await page.goto(pathToFileURL(htmlFile).href)
  await page.waitFor(`Array.from(document.images).every(i => i.complete && i.naturalWidth > 0)`, "grid images loaded")
  await page.eval(`Promise.all(Array.from(document.images).map(i => i.decode().catch(() => {}))).then(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))))`)
  await page.screenshot(opts.outPath)
  written.push(opts.outPath)
}

try {
  const page = await browser.newPage({ width: 390, height: 664, mobile: true, theme: "dark" })
  await page.goto(`${ichor.url}/open/${encodeURIComponent(ichor.key)}`)
  await page.waitFor(`document.querySelector(".app")`, "app ready")

  const targets = [
    { key: "harmless", label: "Harmless", q: data.byKey.harmless },
    { key: "payments", label: "Payments", q: data.byKey.payments },
    { key: "data", label: "Stored data", q: data.byKey.data },
  ] as const

  const sheetPanels: { label: string; file: string }[] = []

  // 1. Three quests at 360x640 and 390x664, dark and light
  for (const vp of [{ width: 360, height: 640 }, { width: 390, height: 664 }] as const) {
    for (const theme of ["dark", "light"] as const) {
      await page.setViewport({ width: vp.width, height: vp.height, mobile: true, theme, deviceScaleFactor: 1 })
      for (const t of targets) {
        await page.eval(`location.hash = ${JSON.stringify(`#w/${goLiveProject.id}/quest/${t.q.id}`)}`)
        await page.waitFor(
          `document.querySelector(".gq-page")?.getAttribute("data-quest") === ${JSON.stringify(t.q.id)} && Boolean(document.querySelector('[data-golive-card="true"] [data-main-button=""]'))`,
          `${t.key} ${vp.width} ${theme}`,
        )
        if (t.key === "harmless") {
          await page.waitFor(`document.querySelector(".gl-pair-img")?.complete && document.querySelector(".gl-pair-img")?.naturalWidth > 0`, "harmless img loaded")
        }
        await page.eval(`(() => { const s = document.querySelector(".gq-scroll"); if (s) s.scrollTop = 0; return new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))); })()`)
        const file = join(outDir, `golive-${t.key}-${vp.width}-${theme}.png`)
        await page.screenshot(file)
        written.push(file)
        sheetPanels.push({ label: `${t.label} · ${vp.width}px · ${theme}`, file })
      }
    }
  }

  // 2. Harmless quest with Before and then After chosen on the same card (390x844 so picture + tabs are cleanly framed)
  await page.setViewport({ width: 390, height: 844, mobile: true, theme: "dark", deviceScaleFactor: 1 })
  await page.eval(`location.hash = ${JSON.stringify(`#w/${goLiveProject.id}/quest/${data.byKey.harmless.id}`)}`)
  await page.waitFor(`document.querySelector(".gl-pair")?.getAttribute("data-side") === "before" && document.querySelector(".gl-pair-img")?.complete && document.querySelector(".gl-pair-img")?.naturalWidth > 0`, "before ready")
  await page.eval(`(() => { const s = document.querySelector(".gq-scroll"); if (s) s.scrollTop = 0; return new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))); })()`)
  const beforeFile = join(tmp, "pair-before.png")
  await page.screenshot(beforeFile)

  const tap = await page.eval<{ x: number; y: number }>(`(() => {
    const r = document.querySelector(".gl-pair-stage").getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
  })()`)
  await page.touchTap(tap.x, tap.y)
  await page.waitFor(`document.querySelector(".gl-pair")?.getAttribute("data-side") === "after" && document.querySelector(".gl-pair-img")?.complete && document.querySelector(".gl-pair-img")?.naturalWidth > 0`, "after ready")
  await Bun.sleep(60)
  const afterFile = join(tmp, "pair-after.png")
  await page.screenshot(afterFile)

  // 3. Wide desktop 1440x900 (reset back to Before so desktop shows the initial card cleanly)
  await page.eval(`document.querySelectorAll('.gl-pair [role="tab"]')[0]?.click()`)
  await page.waitFor(`document.querySelector(".gl-pair")?.getAttribute("data-side") === "before"`, "reset to before for 1440")
  await page.setViewport({ width: 1440, height: 900, mobile: false, theme: "dark", deviceScaleFactor: 1 })
  await page.eval(`location.hash = ${JSON.stringify(`#w/${goLiveProject.id}/quest/${data.byKey.harmless.id}`)}`)
  await page.waitFor(`document.querySelector(".gl-pair-img")?.complete && document.querySelector(".gl-pair-img")?.naturalWidth > 0`, "desktop ready")
  await page.eval(`(() => { const s = document.querySelector(".gq-scroll"); if (s) s.scrollTop = 0; return new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))); })()`)
  const wideFile = join(outDir, "golive-1440.png")
  await page.screenshot(wideFile)
  written.push(wideFile)

  // 4. Combined sheet (12 tiles: 3 quests x 2 widths x 2 themes) + Before/After pair sheet
  const sheetPage = await browser.newPage({ width: 1200, height: 900, mobile: false, theme: "dark" })
  await composeGrid(
    sheetPage,
    "Pre-Go live card: Harmless, Payments, Stored data (360 & 390 px, dark & light)",
    sheetPanels,
    { cols: 6, tileW: 240, tileH: 416, outPath: join(outDir, "golive-sheet.png") },
  )
  await composeGrid(
    sheetPage,
    "Harmless quest on the same card: Before (initial) and After (one tap on picture)",
    [
      { label: "1. Before (initial)", file: beforeFile },
      { label: "2. After (one tap on picture)", file: afterFile },
    ],
    { cols: 2, tileW: 390, tileH: 844, outPath: join(outDir, "golive-before-after.png") },
  )

  await sheetPage.close()
  await page.close()
  for (const f of written) console.log(f)
} finally {
  rmSync(tmp, { recursive: true, force: true })
  await browser.close()
  await ichor.close()
}
