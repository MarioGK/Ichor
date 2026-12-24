/** Builds a contact sheet of every blood sigil and every frame size, then renders docs/sigils/sheet.png with headless Chromium. */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { frames, frameStyle, type FrameKind } from "../src/web/frames.ts"

const root = resolve(import.meta.dir, "..")
const sigilDir = join(root, "src/web/sigils")
const brandIcon = pathToFileURL(join(root, "src/web/brand/icon.svg")).href
const outPath = join(root, "docs/sigils/sheet.png")

function findChromium(): string {
  const base = join(homedir(), ".cache/ms-playwright")
  if (existsSync(base)) {
    const dirs = readdirSync(base).filter(d => d.startsWith("chromium_headless_shell-")).sort().reverse()
    for (const d of dirs) {
      const bin = join(base, d, "chrome-headless-shell-linux64/chrome-headless-shell")
      if (existsSync(bin)) return bin
    }
  }
  throw new Error("Headless Chromium not found under ~/.cache/ms-playwright. Install with: bunx playwright install chromium-headless-shell")
}

function svg(kind: FrameKind, href: string, size: number, dashed = false) {
  const f = frames[kind]
  const dash = dashed ? ` stroke-dasharray="${frameStyle.dash}"` : ""
  return `<svg width="${size}" height="${size}" viewBox="0 0 64 64" aria-hidden="true"><path d="${f.d}" fill="${frameStyle.fill}" stroke="${frameStyle.stroke}" stroke-width="${frameStyle.strokeWidth}" stroke-linejoin="${frameStyle.strokeLinejoin}"${dash}/><image href="${href}" x="${f.x}" y="${f.y}" width="${f.s}" height="${f.s}"/></svg>`
}

const files = readdirSync(sigilDir).filter(f => f.endsWith(".svg")).sort()
const entries = files.map(file => {
  const stem = file.replace(/\.svg$/, "")
  const [num = "", ...rest] = stem.split("-")
  return { file, num, name: rest.join(" "), href: pathToFileURL(join(sigilDir, file)).href, vacant: num === "00" }
})

const byNum = (n: string) => entries.find(e => e.num === n)!.href
const frameSamples: { label: string; kind: FrameKind; href: string; dashed?: boolean }[] = [
  { label: "Leader (shield)", kind: "leader", href: byNum("01") },
  { label: "Workspace (hexagon)", kind: "workspace", href: byNum("07") },
  { label: "Room (arch)", kind: "room", href: byNum("04") },
  { label: "Person (circle)", kind: "person", href: byNum("15") },
  { label: "Vacant (dashed shield)", kind: "leader", href: byNum("00"), dashed: true },
]
const sizes = [30, 34, 44, 56]

const frameSection = (mode: "dark" | "light") => `
  <div class="strip ${mode}">
    <div class="strip-label">${mode === "dark" ? "Frames on dark (#0a0b0e)" : "Frames on light (#f5f6f8)"} — 30, 34, 44, 56 px</div>
    <div class="strip-row">
      ${frameSamples.map(s => `
        <div class="frame-group">
          <div class="frame-icons">
            ${sizes.map(sz => `<div class="sized">${svg(s.kind, s.href, sz, s.dashed)}<span>${sz}</span></div>`).join("")}
          </div>
          <div class="frame-name">${s.label}</div>
        </div>
      `).join("")}
    </div>
  </div>
`

const cards = entries.map(e => {
  const kind: FrameKind = "leader"
  return `
    <div class="card">
      <div class="card-head"><b>${e.num}</b><span>${e.name}</span></div>
      <div class="swatches">
        <div class="swatch dark" title="Dark">
          ${svg(kind, e.href, 56, e.vacant)}
          ${svg(kind, e.href, 30, e.vacant)}
        </div>
        <div class="swatch light" title="Light">
          ${svg(kind, e.href, 56, e.vacant)}
          ${svg(kind, e.href, 30, e.vacant)}
        </div>
        <div class="swatch dark grey" title="Greyscale">
          ${svg(kind, e.href, 56, e.vacant)}
          ${svg(kind, e.href, 30, e.vacant)}
        </div>
      </div>
    </div>
  `
}).join("")

const html = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<title>Ichor Blood Sigils Contact Sheet</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body { overflow: hidden; background: #000; }
  body { color: #eceef3; font: 12px/1.35 system-ui, -apple-system, "Segoe UI", sans-serif; padding: 20px 24px 24px; width: 1520px; }
  header { display: flex; align-items: center; gap: 14px; margin-bottom: 14px; border-bottom: 1px solid #23262f; padding-bottom: 12px; }
  header img { display: block; flex: none; }
  header h1 { font-size: 20px; font-weight: 700; letter-spacing: -0.01em; }
  header p { color: #969cab; font-size: 12.5px; margin-top: 2px; }
  .strips { display: grid; gap: 10px; margin-bottom: 16px; }
  .strip { border-radius: 12px; padding: 10px 16px 12px; border: 1px solid #23262f; }
  .strip.dark { background: #0a0b0e; color: #eceef3; }
  .strip.light { background: #f5f6f8; color: #15171d; border-color: #dee1e8; }
  .strip-label { font-size: 11.5px; font-weight: 650; margin-bottom: 8px; opacity: 0.8; }
  .strip-row { display: flex; justify-content: space-between; gap: 12px; }
  .frame-group { display: grid; gap: 5px; justify-items: center; }
  .frame-icons { display: flex; align-items: flex-end; gap: 8px; }
  .sized { display: grid; justify-items: center; gap: 2px; }
  .sized span { font-size: 10px; opacity: 0.65; font-variant-numeric: tabular-nums; }
  .frame-name { font-size: 11px; opacity: 0.85; white-space: nowrap; }
  .grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 10px; }
  .card { background: #0a0b0e; border: 1px solid #23262f; border-radius: 10px; padding: 8px 10px 10px; display: grid; gap: 6px; }
  .card-head { display: flex; gap: 6px; align-items: baseline; font-size: 12px; }
  .card-head b { color: #ff5565; font-variant-numeric: tabular-nums; }
  .card-head span { color: #eceef3; font-weight: 550; }
  .swatches { display: grid; grid-template-columns: repeat(3, 1fr); gap: 6px; }
  .swatch { border-radius: 8px; padding: 6px 5px; display: flex; align-items: flex-end; justify-content: center; gap: 6px; }
  .swatch.dark { background: #000; border: 1px solid #1b1e26; }
  .swatch.light { background: #f5f6f8; border: 1px solid #dee1e8; }
  .swatch.grey svg { filter: grayscale(1); }
  svg { display: block; flex: none; }
</style>
<body>
  <header>
    <img src="${brandIcon}" width="44" height="44" alt="">
    <div>
      <h1>Ichor Blood Sigils (${entries.length - 1} + vacant)</h1>
      <p>Each cell: Dark (56 px, 30 px) · Light (56 px, 30 px) · Greyscale (56 px, 30 px). Brand mark at left for family comparison.</p>
    </div>
  </header>
  <div class="strips">
    ${frameSection("dark")}
    ${frameSection("light")}
  </div>
  <div class="grid">
    ${cards}
  </div>
</body>
</html>
`

const rows = Math.ceil(entries.length / 4)
const width = 1520
const height = 400 + rows * 124

mkdirSync(join(root, "docs/sigils"), { recursive: true })
const dir = mkdtempSync(join(tmpdir(), "ichor-sigils-"))
const htmlFile = join(dir, "sheet.html")
writeFileSync(htmlFile, html)

const chromium = findChromium()
const proc = Bun.spawnSync([
  chromium,
  "--no-sandbox",
  "--allow-file-access-from-files",
  "--force-device-scale-factor=2",
  `--window-size=${width},${height}`,
  `--screenshot=${outPath}`,
  pathToFileURL(htmlFile).href,
], { stderr: "pipe", stdout: "pipe" })

rmSync(dir, { recursive: true, force: true })

if (proc.exitCode !== 0) {
  console.error(proc.stderr.toString())
  process.exit(proc.exitCode ?? 1)
}
console.log(`Saved ${outPath} (${entries.length} sigils, ${width}x${height} @2x)`)
