/** Verifies quest sigil engine, 512 combinations, performance (< 2ms for 60), piece budgets, and catalogue validation. */
import {
  ACT_IDS,
  GROUND_IDS,
  STATE_IDS,
  SUBJECT_IDS,
  SUBJECTS,
  questSigil,
  subjectSvg,
} from "../../src/web/game/sigil/quest.ts"
import {
  ACT_CATALOGUE,
  AVOIDED_PAIRS,
  GROUND_CATALOGUE,
  LEADER_CATALOGUE,
  STATE_CATALOGUE,
  SUBJECT_CATALOGUE,
  isAct,
  isGround,
  isState,
  isSubject,
  validateSigilChoice,
} from "../../src/web/game/sigil/catalogue.ts"
import { within } from "../pace.ts"

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`quest-sigils test failed: ${msg}`)
}

// 1. Counts & craft budgets for every solo subject
assert(SUBJECT_IDS.length === 16, `expected 16 subjects, got ${SUBJECT_IDS.length}`)
assert(ACT_IDS.length === 8, `expected 8 acts, got ${ACT_IDS.length}`)
assert(GROUND_IDS.length === 4, `expected 4 grounds, got ${GROUND_IDS.length}`)
assert(STATE_IDS.length === 4, `expected 4 states, got ${STATE_IDS.length}`)

for (const s of SUBJECT_IDS) {
  const piece = SUBJECTS[s]
  assert(piece.facets.length >= 2 && piece.facets.length <= 8, `${s}: shape count ${piece.facets.length} outside 2..8`)
  const svg = subjectSvg(s)
  assert(svg.length <= 1228, `${s}: solo SVG ${svg.length} bytes > 1.2 KB`)
  assert(!svg.includes("NaN") && !svg.includes("undefined"), `${s}: invalid SVG numbers`)
  assert(!svg.includes("#f2b632"), `${s}: forbidden gold inside picture`)
  assert(!svg.includes("Gradient") && !svg.includes("filter") && !svg.includes("<text"), `${s}: forbidden gradient/filter/text`)
}

// 2. All 512 combinations render cleanly across all states & themes with unique deterministic mask IDs
const maskIds = new Set<string>()
let comboCount = 0
for (const g of GROUND_IDS) {
  for (const s of SUBJECT_IDS) {
    for (const a of ACT_IDS) {
      comboCount++
      const svg = questSigil(s, a, g, "building")
      assert(svg.startsWith("<svg ") && svg.endsWith("</svg>"), `${s}+${a}+${g}: malformed SVG`)
      assert(!svg.includes("NaN") && !svg.includes("undefined"), `${s}+${a}+${g}: NaN/undefined in SVG`)
      assert(!svg.includes("#f2b632"), `${s}+${a}+${g}: forbidden gold`)
      const m = svg.match(/id="([^"]+)"/)
      if (m?.[1]) {
        assert(!maskIds.has(m[1]), `duplicate mask id ${m[1]}`)
        maskIds.add(m[1])
      }
      // Verify all states & light/silhouette themes on a spread of combos
      if (comboCount % 17 === 0) {
        for (const st of STATE_IDS) {
          for (const theme of ["dark", "light", "silhouette"] as const) {
            const out = questSigil(s, a, g, st, { theme, size: 20 })
            assert(out.startsWith("<svg ") && !out.includes("NaN"), `${s}+${a}+${g}+${st}+${theme}: broken`)
          }
        }
      }
    }
  }
}
assert(comboCount === 512, `expected 512 combos, got ${comboCount}`)

// 3. Performance gate: 60 sigils on a page under 2 ms
for (let w = 0; w < 5; w++) {
  for (let i = 0; i < 60; i++) {
    questSigil(SUBJECT_IDS[i % 16]!, ACT_IDS[i % 8]!, GROUND_IDS[i % 4]!, STATE_IDS[i % 4]!)
  }
}
const medianMs = await within("60 quest sigils", 2, () => {
  const samples: number[] = []
  for (let r = 0; r < 25; r++) {
    const t0 = performance.now()
    for (let i = 0; i < 60; i++) {
      questSigil(SUBJECT_IDS[i % 16]!, ACT_IDS[i % 8]!, GROUND_IDS[i % 4]!, STATE_IDS[i % 4]!)
    }
    samples.push(performance.now() - t0)
  }
  samples.sort((a, b) => a - b)
  return samples[Math.floor(samples.length / 2)]!
})

// 4. Catalogue completeness, Leader prompt length, and validation
assert(LEADER_CATALOGUE.length < 3000, `LEADER_CATALOGUE is ${LEADER_CATALOGUE.length} chars (must be < 3000)`)
for (const s of SUBJECT_IDS) {
  assert(isSubject(s) && SUBJECT_CATALOGUE[s].meaning && SUBJECT_CATALOGUE[s].near.length > 0, `catalogue missing ${s}`)
}
for (const a of ACT_IDS) {
  assert(isAct(a) && ACT_CATALOGUE[a].meaning && ACT_CATALOGUE[a].near.length > 0, `catalogue missing ${a}`)
}
for (const g of GROUND_IDS) {
  assert(isGround(g) && GROUND_CATALOGUE[g].meaning && GROUND_CATALOGUE[g].near.length > 0, `catalogue missing ${g}`)
}
for (const st of STATE_IDS) {
  assert(isState(st) && STATE_CATALOGUE[st].meaning, `catalogue missing ${st}`)
}
assert(AVOIDED_PAIRS.length >= 4, "expected honest avoided pairs list")

const ok = validateSigilChoice({ subject: "map", act: "shift", ground: "crest" })
assert(ok.ok && !ok.warning, "valid choice failed")

const warned = validateSigilChoice({ subject: "lens", act: "seek", ground: "hex" })
assert(warned.ok && warned.warning?.kind === "semantic-double", "expected warning for lens+seek")

const bad = validateSigilChoice({ subject: "phone", act: "delete", ground: "small" })
assert(!bad.ok && bad.errors.length === 3, "expected 3 validation errors")
assert(bad.suggestions.subject === "slate", `expected suggestion slate, got ${bad.suggestions.subject}`)
assert(bad.suggestions.act === "sever", `expected suggestion sever, got ${bad.suggestions.act}`)
assert(bad.suggestions.ground === "tile", `expected suggestion tile, got ${bad.suggestions.ground}`)

console.log(`quest-sigils passed: 512 combos, 60 sigils in ${medianMs.toFixed(3)} ms, leader prompt ${LEADER_CATALOGUE.length} chars.`)
