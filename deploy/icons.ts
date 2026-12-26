/**
 * Renders one visual comparison sheet of Ichor's icons in headless Chromium:
 *  1. Model voice icon (`mic` at commit b54bbaed) at 14, 16, 18, 24, and 44 px on dark (#000) and light (#fff).
 *  2. Every icon used across the pages — before (read live from git history at b54bbaed & 492fb5bc, zero old
 *     paths kept in the repository) vs after (rendered via src/web/icons.tsx + src/web/icons.css), at 14, 16,
 *     18, 24, and 36 px on dark (#000) and light (#fff), plus 14/24 px greyscale, with the voice model beside.
 *  3. All core and extended UI icons plus the quest emblems, class crests and Angel signs.
 *  4. Every command subject paired with every action mark.
 *
 * Usage: bun deploy/icons.ts [--out <path-or-dir>]
 * Default output: $HOME/ichor/shots/icons-sheet.png
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { QuestState, Role } from "../src/types.ts"
import { commandIcon, commandMarks, commandSubjects } from "../src/web/game/sigil/icon-parts.ts"
import { EXTENDED_UI_ICON_NAMES } from "../src/web/game/sigil/icons-more.ts"
import { ANGEL_STATES, angelSign, CLASS_CREST_SHAPES, QUEST_STATE_SHAPES, STEP_SHAPES, UI_ICON_NAMES, type Shape } from "../src/web/game/sigil/icons.ts"
import { Icon, IconShapes, RoleIcon, StateIcon, type IconName } from "../src/web/icons.tsx"
import { findChromium } from "./logo-shots.ts"

const REPO = resolve(import.meta.dir, "..")
const COMMIT_BASE = "b54bbaed"
const COMMIT_QUOTA = "492fb5bc"

// --- CLI args ---

let outArg: string | undefined
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i]!
  if (a === "--out") {
    const v = process.argv[++i]
    if (!v) { console.error("Missing value for --out"); process.exit(1) }
    outArg = v
  } else if (a.startsWith("--out=")) {
    outArg = a.slice("--out=".length)
  } else if (a === "-h" || a === "--help") {
    console.log("Usage: bun deploy/icons.ts [--out <path-or-dir>]")
    process.exit(0)
  } else {
    console.error(`Unknown option: ${a}`)
    process.exit(1)
  }
}

const outPath = outArg
  ? (outArg.toLowerCase().endsWith(".png") ? resolve(outArg) : resolve(outArg, "icons-sheet.png"))
  : join(process.env.HOME || homedir(), "ichor", "shots", "icons-sheet.png")

// --- Read old paths directly from git commits (no old paths stored in the repo) ---

function gitShow(revPath: string): string {
  const r = Bun.spawnSync(["git", "show", revPath], { cwd: REPO, stdout: "pipe", stderr: "pipe" })
  if (r.exitCode !== 0) throw new Error(`git show ${revPath} failed: ${r.stderr.toString().trim()}`)
  return r.stdout.toString()
}

function extractObjLiteral(src: string, constName: string): Record<string, string> {
  const m = src.match(new RegExp(`const\\s+${constName}(?:\\s*:[^=]+)?\\s*=\\s*(\\{[\\s\\S]*?\\n\\})`))
  if (!m) throw new Error(`Could not find const ${constName}`)
  return new Function(`return (${m[1]})`)() as Record<string, string>
}

function extractMatch(src: string, re: RegExp, label: string): string {
  const m = src.match(re)
  if (!m?.[1]) throw new Error(`Could not extract ${label}`)
  return m[1]
}

const oldUiSrc = gitShow(`${COMMIT_BASE}:src/web/ui.tsx`)
const oldWaySrc = gitShow(`${COMMIT_BASE}:src/web/way.tsx`)
const oldNowSrc = gitShow(`${COMMIT_BASE}:src/web/now.tsx`)
const oldTasksSrc = gitShow(`${COMMIT_BASE}:src/web/tasks.tsx`)
const oldSearchSrc = gitShow(`${COMMIT_BASE}:src/web/search.tsx`)
const oldHistorySrc = gitShow(`${COMMIT_BASE}:src/web/history.tsx`)
const oldQuestSrc = gitShow(`${COMMIT_BASE}:src/web/quest.tsx`)
const oldQuotaSrc = gitShow(`${COMMIT_QUOTA}:src/web/quota.tsx`)
const oldQuotaEntrySrc = gitShow(`${COMMIT_QUOTA}:src/web/quota-entry.tsx`)

const oldUiPaths = extractObjLiteral(oldUiSrc, "paths")
const oldStateShapes = extractObjLiteral(oldUiSrc, "stateShapes")
const oldRolePaths = extractObjLiteral(oldWaySrc, "rolePaths")
const oldSearchKindPaths = extractObjLiteral(oldSearchSrc, "KIND_PATHS")
const oldSearchLensD = extractMatch(oldSearchSrc, /SearchGlyph[\s\S]*?<path d="([^"]+)"/, "search lens")
const oldQuotaRefreshD = extractMatch(oldQuotaSrc, /RefreshIcon[\s\S]*?<path d="([^"]+)"/, "quota refresh")
const oldQuotaChevUpD = extractMatch(oldQuotaSrc, /open\s*\?\s*"([^"]+)"\s*:\s*"[^"]+"/, "quota chevron up")
const oldQuotaGaugeD = extractMatch(oldQuotaEntrySrc, /QuotaGaugeIcon[\s\S]*?<path d="([^"]+)"/, "quota gauge")
const oldHistoryBackD = extractMatch(oldHistorySrc, /width=\{18\}[\s\S]*?<path d="([^"]+)"/, "history back")
const oldNowDoneD = [...oldNowSrc.matchAll(/state === "done"[\s\S]*?<path[^>]+d="([^"]+)"[\s\S]*?<path[^>]+d="([^"]+)"/g)][0]
const oldTasksCheckedD = [...oldTasksSrc.matchAll(/state === "checking"[\s\S]*?<path[^>]+d="([^"]+)"[\s\S]*?<path[^>]+d="([^"]+)"/g)][0]
const oldQuestPassedD = extractMatch(oldQuestSrc, /verdict === "passed"\s*\?\s*<path d="([^"]+)"/, "quest verdict passed")
const oldQuestBackD = extractMatch(oldQuestSrc, /verdict === "back"\s*\?\s*<path d="([^"]+)"/, "quest verdict back")

const modelMicD = oldUiPaths.mic!

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")

function oldSvg(d: string | string[], viewBox: string, size: number, strokeWidth = 1.8): string {
  const list = Array.isArray(d) ? d : [d]
  return `<svg class="old-icon" width="${size}" height="${size}" viewBox="${viewBox}" fill="none" stroke="currentColor" stroke-width="${strokeWidth}" stroke-linecap="square" stroke-linejoin="miter" aria-hidden="true">${list.map(p => `<path d="${p}"/>`).join("")}</svg>`
}

function renderAfterUi(name: IconName, size: number): string {
  return renderToStaticMarkup(createElement(Icon, { name, size }))
}
function renderAfterState(state: QuestState, size: number): string {
  return renderToStaticMarkup(createElement(StateIcon, { state, size }))
}
function renderAfterRole(role: Role, size: number): string {
  return renderToStaticMarkup(createElement(RoleIcon, { role, size }))
}
function renderRawShapes(shapes: readonly Shape[], grid: 36, size: number): string {
  return renderToStaticMarkup(createElement(IconShapes, { shapes, grid, size, className: "icon" }))
}

type CompareRow = {
  label: string
  source: string
  before: (size: number) => string
  after: (size: number) => string
}

const compareRows: CompareRow[] = [
  // All 19 ui.tsx icons
  ...(Object.keys(oldUiPaths) as (keyof typeof oldUiPaths)[]).map(name => ({
    label: name,
    source: "ui.tsx",
    before: (sz: number) => oldSvg(oldUiPaths[name]!, "0 0 24 24", sz, 1.8),
    after: (sz: number) => renderAfterUi(name as IconName, sz),
  })),
  // Extra page icons from quota, search, history, now, tasks, quest
  {
    label: "gauge",
    source: "quota-entry",
    before: sz => oldSvg(oldQuotaGaugeD, "0 0 24 24", sz, 1.8),
    after: sz => renderAfterUi("gauge", sz),
  },
  {
    label: "refresh (quota)",
    source: "quota.tsx",
    before: sz => oldSvg(oldQuotaRefreshD, "0 0 24 24", sz, 1.8),
    after: sz => renderAfterUi("refresh", sz),
  },
  {
    label: "up (quota)",
    source: "quota.tsx",
    before: sz => oldSvg(oldQuotaChevUpD, "0 0 24 24", sz, 1.8),
    after: sz => renderAfterUi("up", sz),
  },
  {
    label: "search",
    source: "search.tsx",
    before: sz => oldSvg(oldSearchLensD, "0 0 24 24", sz, 1.8),
    after: sz => renderAfterUi("search", sz),
  },
  {
    label: "search:task",
    source: "search.tsx",
    before: sz => oldSvg(oldSearchKindPaths.task!, "0 0 24 24", sz, 1.8),
    after: sz => renderAfterUi("list", sz),
  },
  {
    label: "search:result",
    source: "search.tsx",
    before: sz => oldSvg(oldSearchKindPaths.result!, "0 0 24 24", sz, 1.8),
    after: sz => renderAfterUi("check", sz),
  },
  {
    label: "search:tavern",
    source: "search.tsx",
    before: sz => oldSvg(oldSearchKindPaths.tavern!, "0 0 24 24", sz, 1.8),
    after: sz => renderAfterUi("room", sz),
  },
  {
    label: "search:memory",
    source: "search.tsx",
    before: sz => oldSvg(oldSearchKindPaths.memory!, "0 0 24 24", sz, 1.8),
    after: sz => renderAfterUi("note", sz),
  },
  {
    label: "history:back",
    source: "history.tsx",
    before: sz => oldSvg(oldHistoryBackD, "0 0 24 24", sz, 1.8),
    after: sz => renderAfterUi("back", sz),
  },
  {
    label: "now:done",
    source: "now.tsx",
    before: sz => oldSvg([oldNowDoneD![1]!, oldNowDoneD![2]!], "0 0 18 18", sz, 1.6),
    after: sz => renderAfterUi("check", sz),
  },
  {
    label: "tasks:checked",
    source: "tasks.tsx",
    before: sz => oldSvg([oldTasksCheckedD![1]!, oldTasksCheckedD![2]!], "0 0 18 18", sz, 1.6),
    after: sz => renderAfterUi("shield", sz),
  },
  {
    label: "quest:passed",
    source: "quest.tsx",
    before: sz => oldSvg(oldQuestPassedD, "0 0 12 12", sz, 1.8),
    after: sz => renderAfterUi("check", sz),
  },
  {
    label: "quest:back",
    source: "quest.tsx",
    before: sz => oldSvg(oldQuestBackD, "0 0 12 12", sz, 1.8),
    after: sz => renderAfterUi("retry", sz),
  },
  // All 12 Quest states
  ...(Object.keys(oldStateShapes) as QuestState[]).map(st => ({
    label: `state:${st}`,
    source: "StateIcon",
    before: (sz: number) => oldSvg(oldStateShapes[st]!, "0 0 16 16", sz, 1.75),
    after: (sz: number) => renderAfterState(st, sz),
  })),
  // All 4 Task roles
  ...(Object.keys(oldRolePaths) as Role[]).map(role => ({
    label: `role:${role}`,
    source: "RoleIcon",
    before: (sz: number) => oldSvg(oldRolePaths[role]!, "0 0 16 16", sz, 1.65),
    after: (sz: number) => renderAfterRole(role, sz),
  })),
]

const SIZES = [14, 16, 18, 24, 34] as const

function sizeRow(render: (sz: number) => string): string {
  return `<div class="sizes">${SIZES.map(sz => `<span class="sz" title="${sz}px">${render(sz)}</span>`).join("")}</div>`
}

const compareHtml = compareRows.map(r => `
  <div class="cmp-row">
    <div class="cmp-name"><b>${esc(r.label.replace("judge", "Angel").replace("judging", "Angel"))}</b><small>${esc(r.source)}</small></div>
    <div class="cell dark">${sizeRow(r.before)}</div>
    <div class="cell dark">${sizeRow(r.after)}</div>
    <div class="cell light">${sizeRow(r.after)}</div>
    <div class="cell grey"><span class="sz">${r.after(14)}</span><span class="sz">${r.after(24)}</span></div>
    <div class="cell dark model-col">${oldSvg(modelMicD, "0 0 24 24", 18, 1.8)}</div>
  </div>
`).join("")

// Include every distinct emblem. The Angel and Live steps reuse quest states.
type SetCard = { name: string; render: (sz: number) => string }
const allSetCards: SetCard[] = [
  ...UI_ICON_NAMES.map(name => ({ name, render: (sz: number) => renderAfterUi(name, sz) })),
  ...EXTENDED_UI_ICON_NAMES.map(name => ({ name, render: (sz: number) => renderAfterUi(name, sz) })),
  ...(["planned", "building", "waiting", "judging", "live", "stuck"] as const).map(k => ({
    name: `emblem:${k}`,
    render: (sz: number) => renderRawShapes(QUEST_STATE_SHAPES[k], 36, sz),
  })),
  ...(["plan", "build", "check"] as const).map(k => ({
    name: `step:${k}`,
    render: (sz: number) => renderRawShapes(STEP_SHAPES[k], 36, sz),
  })),
  ...Object.entries(CLASS_CREST_SHAPES).map(([name, shapes]) => ({
    name: `crest:${name}`, render: (sz: number) => renderRawShapes(shapes, 36, sz),
  })),
  ...ANGEL_STATES.map(name => ({
    name: `Angel:${name}`, render: (size: number) => angelSign(name, { size, tone: "mono" }),
  })),
]

const setGridHtml = allSetCards.map(c => `
  <div class="set-card">
    <div class="set-head">${esc(c.name.replace("judge", "Angel").replace("judging", "Angel"))}</div>
    <div class="set-pair">
      <div class="set-strip dark">${c.render(14)}${c.render(16)}${c.render(18)}${c.render(24)}${c.render(32)}</div>
      <div class="set-strip light">${c.render(14)}${c.render(18)}${c.render(24)}</div>
    </div>
  </div>
`).join("")

const subjects = Object.keys(commandSubjects) as (keyof typeof commandSubjects)[]
const marks = Object.keys(commandMarks) as (keyof typeof commandMarks)[]
const half = Math.ceil(subjects.length / 2)
const matrix = [subjects.slice(0, half), subjects.slice(half)].map(rows => `
  <table>
    <tr><th></th>${marks.map(mark => `<th>${esc(mark)}</th>`).join("")}</tr>
    ${rows.map(subject => `<tr><th>${esc(subject)}</th>${marks.map(mark => {
      const icon = commandIcon(subject, mark)
      return `<td>${renderRawShapes(icon, 36, 14)}${renderRawShapes(icon, 36, 28)}</td>`
    }).join("")}</tr>`).join("")}
  </table>
`).join("")

const iconsCss = readFileSync(join(REPO, "src/web/icons.css"), "utf8")

const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<style>
  * { box-sizing: border-box; margin: 0; padding: 0 }
  body {
    background: #0c0d11;
    color: #eceef3;
    font: 12px/1.35 system-ui, -apple-system, "Segoe UI", sans-serif;
    padding: 18px 20px 26px;
    width: 1640px;
  }
  ${iconsCss}
  h1 { font-size: 18px; font-weight: 700; margin-bottom: 4px }
  h2 { font-size: 14px; font-weight: 700; margin: 18px 0 8px; letter-spacing: .03em; text-transform: uppercase; color: #b5bccb }
  .sub { color: #969cab; margin-bottom: 12px; font-size: 12px }
  .model-bar {
    display: flex; align-items: center; gap: 14px;
    padding: 10px 14px; border: 1px solid #2b2f3a; border-radius: 8px; background: #000;
    margin-bottom: 14px;
  }
  .model-bar .tag { font-weight: 700; color: #f4f5f8; white-space: nowrap }
  .model-bar .note { color: #969cab; font-size: 11.5px }
  .model-box { display: inline-flex; align-items: center; gap: 10px; padding: 6px 10px; border-radius: 6px; border: 1px solid #23262f }
  .dark { background: #000000; color: #f4f5f8 }
  .light { background: #ffffff; color: #15171d }
  .grey { background: #2a2d35; color: #b0b4be; filter: grayscale(1) }

  .cmp-grid {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 6px 14px;
  }
  .cmp-head, .cmp-row {
    display: grid;
    grid-template-columns: 118px 176px 176px 176px 66px 34px;
    align-items: center;
    gap: 4px;
  }
  .cmp-head {
    font-size: 10.5px; font-weight: 700; text-transform: uppercase; letter-spacing: .04em;
    color: #969cab; padding: 0 2px 4px; border-bottom: 1px solid #23262f;
  }
  .cmp-row {
    border-bottom: 1px solid #1b1e26;
    padding: 3px 0;
  }
  .cmp-name { display: grid; gap: 1px; min-width: 0 }
  .cmp-name b { font-size: 11.5px; font-weight: 650; color: #eceef3; overflow: hidden; text-overflow: ellipsis; white-space: nowrap }
  .cmp-name small { font-size: 10px; color: #7e8596 }
  .cell {
    display: flex; align-items: center; justify-content: center; gap: 6px;
    min-height: 40px; padding: 3px 6px; border-radius: 4px; border: 1px solid #20232c;
  }
  .cell.light { border-color: #d6dae3 }
  .cell.model-col { border-color: #2b2f3a; padding: 3px 4px }
  .sizes { display: flex; align-items: center; gap: 7px }
  .sz { display: inline-flex; align-items: center; justify-content: center }
  .old-icon { flex: none; display: inline-block }

  .set-grid {
    display: grid;
    grid-template-columns: repeat(6, 1fr);
    gap: 6px;
  }
  .set-card {
    border: 1px solid #20232c; border-radius: 6px; overflow: hidden; background: #0a0b0e;
  }
  .set-head {
    padding: 4px 7px; font-size: 11px; font-weight: 650; color: #cfd4df;
    border-bottom: 1px solid #1b1e26; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  }
  .set-pair { display: grid; grid-template-columns: 1fr auto }
  .set-strip { display: flex; align-items: center; justify-content: center; gap: 6px; padding: 6px 6px; min-height: 42px }
  .set-strip.light { border-left: 1px solid #23262f; padding: 6px 6px }
  .matrix { display: grid; grid-template-columns: 1fr 1fr; gap: 20px }
  .matrix table { border-collapse: collapse; table-layout: fixed; width: 100% }
  .matrix th { color: #b5bccb }
  .matrix tr { height: 46px; border-bottom: 1px solid #23262f }
  .matrix td { background: #08090c; text-align: center }
  .matrix svg { vertical-align: middle; margin-inline: 4px }
</style>
</head>
<body>
  <h1>Ichor pixel icons</h1>
  <div class="sub">Hand-drawn on a 36 × 36 grid. Compare at 14, 16, 18, 24 and 34 px.</div>

  <div class="model-bar">
    <span class="tag">Model: voice (mic @ ${COMMIT_BASE})</span>
    <div class="model-box dark">${sizeRow(sz => oldSvg(modelMicD, "0 0 24 24", sz, 1.8))}</div>
    <div class="model-box light">${sizeRow(sz => oldSvg(modelMicD, "0 0 24 24", sz, 1.8))}</div>
    <div class="model-box grey">${oldSvg(modelMicD, "0 0 24 24", 14, 1.8)}${oldSvg(modelMicD, "0 0 24 24", 24, 1.8)}</div>
    <span class="note">24-grid, pointed corners, 45°/90° straight edges, 1.8u weight, one colour</span>
  </div>

  <h2>1. Page Icons — Before vs After (${compareRows.length} icons)</h2>
  <div class="cmp-grid">
    <div class="cmp-head"><span>Name</span><span>Before (14–34)</span><span>After Dark #000</span><span>After Light #fff</span><span>Grey</span><span>Mic</span></div>
    <div class="cmp-head"><span>Name</span><span>Before (14–34)</span><span>After Dark #000</span><span>After Light #fff</span><span>Grey</span><span>Mic</span></div>
    ${compareHtml}
  </div>

  <h2>2. Pixel set · ${UI_ICON_NAMES.length} core + ${EXTENDED_UI_ICON_NAMES.length} extended + 18 emblems</h2>
  <div class="set-grid">${setGridHtml}</div>
  <h2>3. Command parts · ${subjects.length} subjects × ${marks.length} actions · 14 and 28 px</h2>
  <div class="matrix">${matrix}</div>
</body>
</html>`

const cmpPairs = Math.ceil(compareRows.length / 2)
const setRows = Math.ceil(allSetCards.length / 6)
const width = 1640
const height = 270 + cmpPairs * 52 + 80 + setRows * 76 + 80 + (half + 1) * 46 + 50

mkdirSync(dirname(outPath), { recursive: true })
const tmpDir = mkdtempSync(join(tmpdir(), "ichor-icons-sheet-"))
const htmlPath = join(tmpDir, "sheet.html")
writeFileSync(htmlPath, html)

const chromium = findChromium()
if (!chromium) {
  rmSync(tmpDir, { recursive: true, force: true })
  console.error("No Chromium binary found.")
  process.exit(1)
}

const proc = Bun.spawnSync([
  chromium,
  "--headless=new",
  "--no-sandbox",
  "--disable-gpu",
  "--allow-file-access-from-files",
  "--force-device-scale-factor=1",
  `--window-size=${width},${height}`,
  `--screenshot=${outPath}`,
  pathToFileURL(htmlPath).href,
], { stdout: "pipe", stderr: "pipe" })

rmSync(tmpDir, { recursive: true, force: true })

if (proc.exitCode !== 0) {
  console.error(proc.stderr.toString())
  process.exit(proc.exitCode ?? 1)
}

console.log(`Saved ${outPath} (${compareRows.length} before/after + ${allSetCards.length} set icons, ${width}x${height}).`)
