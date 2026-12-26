/**
 * `bun run phone -- --page NAME` looks at one page only: the route is found by its name, an unknown name
 * ends before anything is started, and with a browser just that page is checked and pictured at both
 * phone widths. Without a browser the last part is skipped.
 */
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

const { findChromium, pageRoute, REPO, runPhoneCheck } = await import("../phone.ts")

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

const tmp = mkdtempSync(join(tmpdir(), "ichor-phone-page-"))
try {
  const sheet = join(tmp, "sheet.png")
  const res = await runPhoneCheck({ page: "workspace-history", sheetPath: sheet })
  const found = JSON.stringify(res.faults)
  need(res.pagesChecked === 2, `one page at two widths is 2 checks, got ${res.pagesChecked}: ${found}`)
  need(res.webkitRan === false, "the one-page check must not run WebKit")
  need(res.sheetPath === sheet && existsSync(sheet), `the sheet must be written to ${sheet}`)
  const tiles = res.sheetTiles ?? []
  need(tiles.length > 0 && tiles.every(t => t.includes("workspace-history")), `only workspace-history may be pictured, got ${JSON.stringify(tiles)}`)
  console.log(`phone-page: all checks passed (${(res.elapsedMs / 1000).toFixed(1)}s, ${res.faults.length} faults).`)
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
