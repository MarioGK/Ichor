/** Run unchanged on the previous checkout too. No application imports or build required. */
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"

const root = resolve(import.meta.dir, "../..")
for (const path of ["src/web/atlas/index.tsx", "src/web/atlas"]) {
  if (existsSync(join(root, path))) throw new Error(`Retired Atlas renderer still present: ${path}`)
}

// Match implementation names, not Map collections, array.map, the "map" quest
// sigil, quest/journey.tsx (timeline), or quest/parts-map.tsx (dependencies).
const assets = /\b(?:realm|weather)(?:-v\d+)?\.webp\b|\b(?:party(?:-journey)?|companions)(?:-v\d+)?\.png\b/i
const tooling = /\b(?:atlas-[\w-]+|eta-atlas-seen|map-priorities|city-art|city-life)\.[cm]?[jt]sx?\b/
const retired = [
  /\b(?:citadelStage|citadelHealth|CitadelState|CITADEL_WHOLE|CITADEL_CRACKED|CITADEL_NIGHT_WINDOWS)\b|\bcitadel:\s*pixelIcon|kind="citadel"/,
  assets,
  /\b(?:realm|party|companions|weather)-v(?:\d+|\$\{)/,
  /\bsigil\/(?:city|stronghold)\.ts\b/,
  tooling,
  /(?:^|\/)atlas\/(?:[\w-]+\.(?:tsx?|jsx?|css)|index\b)|\bweb\/atlas\b/,
  /(?:import\s*\(|require\s*\(|from\s*)\s*["'`][^"'`]*\/atlas(?:\/|["'`])/,
  /\b(?:AtlasHost|AtlasLoader|AtlasSheetView|AtlasPlaceholder|AtlasFallback|loadAtlas|showAtlas|atlasModel|buildAtlasOverview|WorldMap|PixelTerrain|pixelFort|worldRoadNetwork|CityView|PartyJourney)\b/,
  /\bexport\s+(?:default\s+)?(?:function\s+|const\s+|class\s+|\{\s*)?Atlas\b/,
  /\.atlas\b|\[data-view=["']?atlas\b|\bfx-map\b|\bfx-atlas[A-Z]|\bclassName=["']atlas\b/,
  /\bichor\.atlas\.style\.|atlas-cities:|\b(?:Expand map|Whole world|Back to the map|Map appearance)\b/,
  /\b(?:map-stage|map-place|pixel-terrain|pixel-fort|party-journey|world-map)\.(?:tsx?|css)\b/,
]

// Incoming /atlas, /map, /city and /citadel bookmarks and parser comparisons
// are valid. Check registrations, outgoing controls and defaults specifically.
// Fixture IDs such as #w/atlas/quest/q97 are ordinary workspace identifiers.
const navigation = [
  /\b(?:label|title|aria-label)\s*[:=]\s*["'](?:Map|Blood Atlas|Expand map)["']/,
  /\bname\s*:\s*["']workspace-(?:atlas|city|citadel|map)["']/,
  /\b(?:view|defaultView|activeRoute|to)\s*:\s*["'](?:workspace-atlas|atlas|map|city|citadel)["']/,
  /(?:\|\||\?\?|lastViews\.set\([^,]+,)\s*["'](?:atlas|map|workspace-atlas)["']/,
  /\b(?:go\(|href=|navigate\()\s*\{?["'`][^"'`]*\/(?:atlas|map|city|citadel)(?:\/|["'`])/,
]

function source(path: string) {
  let text = readFileSync(join(root, path), "utf8")
  // Recorded filenames in queue replay and simulated check output, never executed.
  if (path === "deploy/line-replay.ts") text = text.replace(/const RAW_PATHS = `[^`]*`/, "")
  if (path === "deploy/tests/repairs.ts") text = text.replaceAll('text("deploy/tests/atlas-perf.ts",', 'text("",')
  // Migration notes cite the old filenames. Only the provenance comments are exempt.
  if (path === "deploy/tests/workspace-priorities.ts" || path === "deploy/tests/workspace-reviews.ts") {
    text = text.replace(/^( *(?:\*|\/\/)[^\n]*?)\(ported from [^()\n]+\)/gm, "$1")
  }
  // These negative assertions explicitly reject the retired renderer and selectors.
  if (path === "deploy/tests/gods-directory.ts") {
    text = text.replace("without GodFort, PixelTerrain or canvas", "")
      .replace('assert(!html.includes("pixelFort"), `${where}: must not leak pixelFort`)', "")
  }
  if (path === "deploy/tests/retained-effects.ts") {
    text = text.replace(String.raw`/mapOpen|onMap\b|mapBox|map-stage|map-place|\.atlas-|data-(city|place|holds)|citadel|journey|fx-map/i`, "")
  }
  return text
}

const failures: string[] = []
let checked = 0
function inspect(path: string) {
  if (path === "deploy/tests/map-retirement.ts") return
  if (retired.some(rule => rule.test(path))) failures.push(path)
  if (!/\.(?:[cm]?[jt]sx?|css|html|json|sh|svg)$/.test(path)) return
  checked++
  const text = source(path)
  const rules = path.startsWith("src/") ? [...retired, ...navigation] : retired
  for (const rule of rules) {
    const match = rule.exec(text)
    if (match) failures.push(`${path}:${text.slice(0, match.index).split("\n").length} — ${match[0]}`)
  }
}

function walk(dir: string) {
  for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) walk(path)
    else inspect(path)
  }
}
walk("src")
walk("deploy")
inspect("package.json")
if (failures.length) throw new Error("Retired map references:\n" + failures.join("\n"))
console.log(`Checked ${checked} files. No Atlas renderer, map assets, controls or proof tools remain.`)
