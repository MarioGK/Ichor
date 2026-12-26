/**
 * Verifies all 20 city building silhouettes × 5 growing stages × 3 lights (calm, run, you)
 * and their lit-window glow overlays from src/web/game/sigil/city.ts.
 */
import * as cityMod from "../../src/web/game/sigil/city.ts"
import {
  CITY_KINDS,
  CITY_STAGES,
  cityBuilding,
  cityGlow,
  type CityLight,
  type CityStage,
} from "../../src/web/game/sigil/city.ts"

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`city-art test failed: ${msg}`)
}

const LIGHTS: readonly CityLight[] = ["calm", "run", "you"]
const RED_RE = /#f0203a|#b3122a|#5c0a16/i
const GOLD_RE = /#f2b632|#b88922/i
const FORBIDDEN_RE = /<(?:filter|animate|animateTransform|animateMotion|set|linearGradient|radialGradient|text|fe[A-Z]\w*)\b|\bfilter\s*=/i

function countPaths(svg: string): number {
  return (svg.match(/<path\b/g) ?? []).length
}

function checkWellFormed(svg: string, label: string, allowEmpty = false): void {
  assert(svg.startsWith("<svg ") && svg.endsWith("</svg>"), `${label}: not a well-formed <svg>`)
  assert(svg.includes('xmlns="http://www.w3.org/2000/svg"'), `${label}: missing xmlns`)
  assert(svg.includes('viewBox="0 0 96 72"'), `${label}: missing viewBox 0 0 96 72`)
  assert(svg.includes('aria-hidden="true"'), `${label}: missing aria-hidden="true" when label omitted`)
  assert(!svg.includes("NaN") && !svg.includes("undefined"), `${label}: contains NaN or undefined`)
  assert(!FORBIDDEN_RE.test(svg), `${label}: contains forbidden filter/animate/gradient/text element`)
  const bytes = Buffer.byteLength(svg, "utf8")
  assert(bytes < 6144, `${label}: ${bytes} bytes exceeds 6 KB budget`)
  const paths = countPaths(svg)
  if (allowEmpty) assert(paths === 0, `${label}: expected empty SVG without <path>, got ${paths}`)
  else assert(paths > 0, `${label}: expected at least one <path>`)
}

// 1. Exact runtime exports & constants
const exportKeys = Object.keys(cityMod).sort()
assert(
  JSON.stringify(exportKeys) === JSON.stringify(["CITY_KINDS", "CITY_STAGES", "cityBuilding", "cityGlow"]),
  `unexpected runtime exports: ${exportKeys.join(", ")}`,
)
assert(CITY_KINDS === 20, `expected CITY_KINDS === 20, got ${CITY_KINDS}`)
const STAGES: readonly CityStage[] = CITY_STAGES
assert(
  STAGES.length === 5 && STAGES.every((s, i) => s === i + 1),
  `expected CITY_STAGES [1,2,3,4,5], got ${JSON.stringify(STAGES)}`,
)

// 2. All 20 kinds × 5 stages × 3 lights: well-formed, colour rules, glow rules, growth, determinism, < 6 KB
let maxBytes = 0
let checked = 0

for (let kind = 0; kind < CITY_KINDS; kind++) {
  for (const light of LIGHTS) {
    let prevShapes = 0
    let prevGlowShapes = 0
    for (const stage of CITY_STAGES) {
      const label = `kind=${kind} stage=${stage} light=${light}`
      const svg = cityBuilding(kind, stage, light)
      checkWellFormed(svg, `cityBuilding(${label})`)
      checked++

      // Determinism
      assert(svg === cityBuilding(kind, stage, light), `cityBuilding(${label}): non-deterministic output`)

      // Byte budget tracking
      const bytes = Buffer.byteLength(svg, "utf8")
      if (bytes > maxBytes) maxBytes = bytes

      // Strictly growing stage shape count
      const shapes = countPaths(svg)
      assert(shapes > prevShapes, `cityBuilding(${label}): stage ${stage} has ${shapes} shapes <= previous ${prevShapes}`)
      prevShapes = shapes

      // Light colour rules
      if (light === "calm") {
        assert(!RED_RE.test(svg), `cityBuilding(${label}): calm must hold no red`)
        assert(!GOLD_RE.test(svg), `cityBuilding(${label}): calm must hold no gold`)
      } else if (light === "run") {
        assert(svg.includes("#f0203a") && svg.includes("#b3122a"), `cityBuilding(${label}): run must hold r1 and r2 red`)
        assert(!GOLD_RE.test(svg), `cityBuilding(${label}): run must hold no gold`)
      } else {
        assert(svg.includes("#f2b632") && svg.includes("#b88922"), `cityBuilding(${label}): you must hold bright and darker gold`)
        assert(!RED_RE.test(svg), `cityBuilding(${label}): you must hold no red`)
      }

      // Glow overlay checks
      const glow = cityGlow(kind, stage, light)
      checkWellFormed(glow, `cityGlow(${label})`, light === "calm")
      assert(glow === cityGlow(kind, stage, light), `cityGlow(${label}): non-deterministic output`)
      const glowShapes = countPaths(glow)
      if (light === "run") {
        assert(RED_RE.test(glow) && !GOLD_RE.test(glow), `cityGlow(${label}): run glow must hold red and no gold`)
        assert(glowShapes > prevGlowShapes && glowShapes < shapes, `cityGlow(${label}): glow must grow with stage and contain only windows`)
        prevGlowShapes = glowShapes
      } else if (light === "you") {
        assert(GOLD_RE.test(glow) && !RED_RE.test(glow), `cityGlow(${label}): you glow must hold gold and no red`)
        assert(glowShapes > prevGlowShapes && glowShapes < shapes, `cityGlow(${label}): glow must grow with stage and contain only windows`)
        prevGlowShapes = glowShapes
      }
    }
  }
}

// 3. All 20 kinds differ from each other at every (stage, light), including one-colour mono silhouettes
for (const stage of CITY_STAGES) {
  for (const light of LIGHTS) {
    const seen = new Set<string>()
    for (let kind = 0; kind < CITY_KINDS; kind++) {
      seen.add(cityBuilding(kind, stage, light))
    }
    assert(seen.size === CITY_KINDS, `stage=${stage} light=${light}: expected 20 distinct kinds, got ${seen.size}`)
  }
  const monoSeen = new Set<string>()
  for (let kind = 0; kind < CITY_KINDS; kind++) {
    monoSeen.add(cityBuilding(kind, stage, "calm", { tone: "mono" }))
  }
  assert(monoSeen.size === CITY_KINDS, `stage=${stage} mono: expected 20 distinct one-colour outlines, got ${monoSeen.size}`)
}

// 4. Modulo wrapping: kind 20 equals kind 0 (and kind 21 equals kind 1, etc.)
for (const stage of CITY_STAGES) {
  for (const light of LIGHTS) {
    assert(cityBuilding(20, stage, light) === cityBuilding(0, stage, light), `kind 20 !== kind 0 (stage=${stage}, light=${light})`)
    assert(cityGlow(20, stage, light) === cityGlow(0, stage, light), `glow kind 20 !== kind 0 (stage=${stage}, light=${light})`)
    assert(cityBuilding(27, stage, light) === cityBuilding(7, stage, light), `kind 27 !== kind 7 (stage=${stage}, light=${light})`)
  }
}

// 5. Accessible label option suppresses aria-hidden and adds role="img" + aria-label
const labeled = cityBuilding(0, 3, "you", { label: "Interface city" })
assert(labeled.includes('role="img"') && labeled.includes('aria-label="Interface city"'), "opts.label missing role/aria-label")
assert(!labeled.includes('aria-hidden="true"'), "opts.label must omit aria-hidden")
const labeledGlow = cityGlow(0, 3, "run", { label: "Interface windows" })
assert(labeledGlow.includes('role="img"') && labeledGlow.includes('aria-label="Interface windows"'), "cityGlow opts.label missing role/aria-label")
assert(!labeledGlow.includes('aria-hidden="true"'), "cityGlow opts.label must omit aria-hidden")

console.log(`city-art passed: ${checked} buildings (${CITY_KINDS} kinds × ${CITY_STAGES.length} stages × ${LIGHTS.length} lights), glow overlays, modulo wrap, max ${maxBytes} bytes (< 6144).`)
