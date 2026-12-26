/**
 * `bun run phone -- --page NAME` looks at one page only: the route is found by its name, an unknown name
 * ends before anything is started, and with a browser just that page is checked and pictured at both
 * phone widths. Without a browser the last part is skipped.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

const { findChromium, MAX_SHEET_BYTES, pageRoute, REPO, runPhoneCheck } = await import("../phone.ts")

// This comes first, so that code without the one-page check fails at once.
need(typeof pageRoute === "function", "deploy/phone.ts must export pageRoute")
need(pageRoute("workspace-history")?.name === "workspace-history", "pageRoute must find workspace-history")
need(pageRoute("nope") === undefined, "pageRoute must not find a page named nope")

const bad = Bun.spawnSync([process.execPath, "deploy/phone.ts", "--page", "nope"], {
  cwd: REPO, stdout: "pipe", stderr: "pipe", timeout: 30_000,
})
const said = bad.stdout.toString() + bad.stderr.toString()
need(bad.exitCode === 2, `--page nope must end with exit code 2, got ${bad.exitCode}: ${said}`)
need(said.includes("No page is named nope. Pages: ") && said.includes("workspace-history"), `--page nope must name the pages, got: ${said}`)

if (!findChromium()) {
  console.log("phone-page: no browser here, the one-page check itself is skipped.")
  process.exit(0)
}

function near(actual: number, expected: number, what: string) {
  need(Math.abs(actual - expected) <= 1, `${what}: expected ${expected} ± 1 px, got ${actual}`)
}

const tmp = mkdtempSync(join(tmpdir(), "ichor-phone-page-"))
try {
  const sheet = join(tmp, "sheet.png")
  const res = await runPhoneCheck({ page: "workspace-history", sheetPath: sheet })
  const found = JSON.stringify(res.faults)
  need(res.pagesChecked === 2, `one page at two widths is 2 checks, got ${res.pagesChecked}: ${found}`)
  need(res.webkitRan === false, "the one-page check must not run WebKit")
  need(res.sheetPath === sheet && existsSync(sheet), `the sheet must be written to ${sheet}`)
  const tiles = res.sheetTiles ?? []
  const expected = [
    "owner: workspace-history (dark) · 360 px",
    "owner: workspace-history (dark) · 390 px",
  ]
  need(tiles.length === 2 && expected.every(label => tiles.includes(label)), `wrong tiles: ${JSON.stringify(tiles)}`)
  const layout = res.sheetLayout
  need(layout && layout.tiles.length === 2, "expected two rendered figures")
  const png = readFileSync(sheet)
  need(png.length === res.sheetBytes && png.length <= MAX_SHEET_BYTES, `sheet size: ${png.length} bytes`)
  need(png.toString("hex", 0, 8) === "89504e470d0a1a0a" && png.toString("ascii", 12, 16) === "IHDR", "expected a PNG")
  const width = png.readUInt32BE(16)
  const height = png.readUInt32BE(20)
  const { header, grid, scale, pixelRatio } = layout
  need(scale === 1 && pixelRatio === 1, `unexpected visual scale ${scale} or pixel ratio ${pixelRatio}`)
  near(layout.visualWidth, layout.width, "visual viewport width")
  near(layout.visualHeight, layout.height, "visual viewport height")
  near(width, layout.visualWidth * scale * pixelRatio, "PNG width")
  near(height, layout.visualHeight * scale * pixelRatio, "PNG height")

  function fits(box: typeof header, name: string) {
    need(box.visible && box.width > 0 && box.height > 0 && box.left >= 0 && box.top >= 0 &&
      box.right <= width + 1 && box.bottom <= height + 1 && box.overflowX <= 1 && box.overflowY <= 1,
      `${name} hidden, clipped or overflowing: ${JSON.stringify(box)}`)
  }
  fits(layout.document, "document")
  fits(header, "header")
  fits(grid, "grid")
  near(header.top, 20, "top padding")
  near(header.height, 32, "header height")
  near(grid.top - header.bottom, 10, "header gap")
  for (const [i, tile] of layout.tiles.entries()) {
    const { image, caption, figure, naturalWidth, naturalHeight, text } = tile
    need(text === tiles[i] && tile.fontSize >= 14, `wrong or small caption: ${JSON.stringify(tile)}`)
    need((naturalWidth === 360 && naturalHeight === 640) || (naturalWidth === 390 && naturalHeight === 664),
      `unexpected source: ${naturalWidth}x${naturalHeight}`)
    need(text.endsWith(` · ${naturalWidth} px`), `${text} labels a ${naturalWidth}px source`)
    fits(figure, text)
    fits(caption, text)
    fits(image, text)
    near(caption.top, grid.top, "caption row")
    near(caption.height, 21, "caption height")
    near(image.top - caption.bottom, 4, "caption gap")
    near(image.left, figure.left, "image start")
    near(caption.left, figure.left, "caption start")
    near(caption.width, figure.width, "caption width")
    near(image.width, figure.width, "image fills column")
    near(image.width, naturalWidth, "full phone width")
    near(image.height, image.width * naturalHeight / naturalWidth, "proportional height")
  }
  const left = layout.tiles[0]!.image
  const right = layout.tiles[1]!.image
  near(left.top, right.top, "same picture row")
  near(left.left, 20, "left padding")
  near(right.left - left.right, 12, "picture gap")
  near(width - right.right, 20, "right padding")
  near(height - Math.max(left.bottom, right.bottom), 20, "bottom padding")
  console.log(`phone-page: ${tiles.join(", ")} in ${width}x${height} PNG, ${png.length} bytes`)
  console.log(`phone-page: all checks passed (${(res.elapsedMs / 1000).toFixed(1)}s, ${res.faults.length} faults).`)
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
