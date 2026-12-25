/** Verifies 48x12x6 quest sigils, micro vs full 2-tier sizing, <2ms/60 speed, piece budgets, catalogue, and EN/PT/DE chooseFor. */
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
  chooseFor,
  isAct,
  isGround,
  isState,
  isSubject,
  validateSigilChoice,
} from "../../src/web/game/sigil/catalogue.ts"

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`quest-sigils test failed: ${msg}`)
}

// 1. Counts & craft budgets for every solo subject
assert(SUBJECT_IDS.length >= 78, `expected >= 78 subjects (48 base + 30 Artist B), got ${SUBJECT_IDS.length}`)
assert(ACT_IDS.length >= 14, `expected >= 14 acts (12 base + weigh, seal), got ${ACT_IDS.length}`)
assert(GROUND_IDS.length === 6, `expected 6 grounds, got ${GROUND_IDS.length}`)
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

// 2. All 3,456 combinations render cleanly in both full (48 px) and micro (20 px) tiers with unique mask IDs
const maskIds = new Set<string>()
let comboCount = 0
for (const g of GROUND_IDS) {
  for (const s of SUBJECT_IDS) {
    for (const a of ACT_IDS) {
      comboCount++
      const full = questSigil(s, a, g, "building", { size: 48 })
      assert(full.startsWith("<svg ") && full.endsWith("</svg>"), `${s}+${a}+${g}: malformed full SVG`)
      assert(!full.includes("NaN") && !full.includes("undefined"), `${s}+${a}+${g}: NaN/undefined`)
      assert(!full.includes("#f2b632"), `${s}+${a}+${g}: forbidden gold`)
      const m = full.match(/id="([^"]+)"/)
      if (m?.[1]) {
        assert(!maskIds.has(m[1]), `duplicate mask id ${m[1]}`)
        maskIds.add(m[1])
      }
      if (comboCount % 19 === 0) {
        const micro = questSigil(s, a, g, "building", { size: 20 })
        assert(micro.startsWith("<svg ") && !micro.includes("NaN"), `${s}+${a}+${g}: broken micro`)
        assert(micro !== full, `${s}+${a}+${g}: micro tier should differ from full tier`)
        for (const st of STATE_IDS) {
          for (const theme of ["dark", "light", "silhouette"] as const) {
            const out = questSigil(s, a, g, st, { theme, size: 32 })
            assert(out.startsWith("<svg ") && !out.includes("NaN"), `${s}+${a}+${g}+${st}+${theme}: broken`)
          }
        }
      }
    }
  }
}
const expectedCombos = SUBJECT_IDS.length * ACT_IDS.length * GROUND_IDS.length
assert(comboCount === expectedCombos, `expected ${expectedCombos} combos, got ${comboCount}`)

// 3. Performance gate: 60 sigils on a page under 2 ms (both full & micro)
const bench = (size: number) => {
  for (let w = 0; w < 5; w++) {
    for (let i = 0; i < 60; i++) {
      questSigil(SUBJECT_IDS[i % SUBJECT_IDS.length]!, ACT_IDS[i % ACT_IDS.length]!, GROUND_IDS[i % 6]!, STATE_IDS[i % 4]!, { size })
    }
  }
  const samples: number[] = []
  for (let r = 0; r < 25; r++) {
    const t0 = performance.now()
    for (let i = 0; i < 60; i++) {
      questSigil(SUBJECT_IDS[i % SUBJECT_IDS.length]!, ACT_IDS[i % ACT_IDS.length]!, GROUND_IDS[i % 6]!, STATE_IDS[i % 4]!, { size })
    }
    samples.push(performance.now() - t0)
  }
  samples.sort((a, b) => a - b)
  return samples[Math.floor(samples.length / 2)]!
}
const fullMs = bench(48)
const microMs = bench(20)
assert(fullMs < 2, `60 full sigils took ${fullMs.toFixed(3)} ms (budget < 2 ms)`)
assert(microMs < 2, `60 micro sigils took ${microMs.toFixed(3)} ms (budget < 2 ms)`)

// 4. Catalogue completeness, Leader prompt length, validation, and EN/PT/DE chooseFor
assert(LEADER_CATALOGUE.length < 3000, `LEADER_CATALOGUE is ${LEADER_CATALOGUE.length} chars (must be < 3000)`)
for (const s of SUBJECT_IDS) assert(isSubject(s) && SUBJECT_CATALOGUE[s].meaning && SUBJECT_CATALOGUE[s].near.length > 0, `catalogue missing ${s}`)
for (const a of ACT_IDS) assert(isAct(a) && ACT_CATALOGUE[a].meaning && ACT_CATALOGUE[a].near.length > 0, `catalogue missing ${a}`)
for (const g of GROUND_IDS) assert(isGround(g) && GROUND_CATALOGUE[g].meaning && GROUND_CATALOGUE[g].near.length > 0, `catalogue missing ${g}`)
for (const st of STATE_IDS) assert(isState(st) && STATE_CATALOGUE[st].meaning, `catalogue missing ${st}`)
assert(AVOIDED_PAIRS.length >= 5, "expected honest avoided pairs list")

const ok = validateSigilChoice({ subject: "map", act: "shift", ground: "crest" })
assert(ok.ok && !ok.warning, "valid choice failed")
const warned = validateSigilChoice({ subject: "lens", act: "seek", ground: "diamond" })
assert(warned.ok && warned.warning?.kind === "semantic-double", "expected warning for lens+seek")
const bad = validateSigilChoice({ subject: "phone", act: "delete", ground: "small" })
assert(!bad.ok && bad.suggestions.subject === "slate" && bad.suggestions.act === "sever" && bad.suggestions.ground === "tile", "validation suggestions mismatch")

// Multilingual chooseFor (EN / PT / DE) + honest "none"
const en = chooseFor("A phone test that every change has to pass", "One small quest for mobile Safari")
assert(en !== "none" && en.subject === "slate" && en.act === "ward" && en.ground === "tile", `EN chooseFor mismatch: ${JSON.stringify(en)}`)
const pt = chooseFor("Criar seletor de modelos para o Deus", "Permitir escolher modelos na configuracao")
assert(pt !== "none" && pt.subject === "dial" && pt.act === "forge", `PT chooseFor mismatch: ${JSON.stringify(pt)}`)
const de = chooseFor("Sicherheitstest fur das Handy", "Jede Anderung muss den Handy Test bestehen")
assert(de !== "none" && de.subject === "slate" && de.act === "ward", `DE chooseFor mismatch: ${JSON.stringify(de)}`)
const de2 = chooseFor("Benachrichtigungen schneller machen", "Alarme beschleunigen")
assert(de2 !== "none" && de2.subject === "bell" && de2.act === "surge", `DE2 chooseFor mismatch: ${JSON.stringify(de2)}`)
// Artist B subjects & acts (weigh, seal) in EN / PT / DE
const bEn = chooseFor("Benchmark server latency", "Compare metrics across fleet hosts")
assert(bEn !== "none" && bEn.subject === "server" && bEn.act === "weigh", `B EN weigh mismatch: ${JSON.stringify(bEn)}`)
const bPt = chooseFor("Selar escritura de licenca", "Arquivar e congelar os termos do contrato")
assert(bPt !== "none" && bPt.subject === "deed" && bPt.act === "seal", `B PT seal mismatch: ${JSON.stringify(bPt)}`)
const bDe = chooseFor("Rechnung vergleichen", "Quittung und Abrechnung bewerten")
assert(bDe !== "none" && bDe.subject === "receipt" && bDe.act === "weigh", `B DE weigh mismatch: ${JSON.stringify(bDe)}`)
const bWarn = validateSigilChoice({ subject: "scale", act: "weigh", ground: "diamond" })
assert(bWarn.ok && bWarn.warning?.kind === "semantic-double", "expected warning for scale+weigh")
assert(chooseFor("Do the thing with foo and bar", "Make stuff happen") === "none", "expected none on vague input")
assert(chooseFor("Refactor internal helper xyz", "Tidy fooBarBaz names") === "none", "expected none on unrelated refactor")

console.log(`quest-sigils passed: ${comboCount} combos (${SUBJECT_IDS.length}x${ACT_IDS.length}x${GROUND_IDS.length}), 60 sigils full=${fullMs.toFixed(3)}ms micro=${microMs.toFixed(3)}ms, leader prompt ${LEADER_CATALOGUE.length} chars.`)
