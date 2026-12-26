/** Verifies 111x16x6 quest sigils, lazy pack loading, 60-different-sigils < 2ms, piece budgets, catalogue, and EN/PT/DE chooseFor. */
import {
  ACT_IDS,
  GROUND_IDS,
  STATE_IDS,
  SUBJECT_A_NAMES,
  SUBJECT_B_NAMES,
  SUBJECT_IDS,
  ensureSubjects,
  getSubjectPiece,
  isSubjectLoaded,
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
import { within } from "../pace.ts"

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`quest-sigils test failed: ${msg}`)
}

// 1. Lazy loading check BEFORE ensureSubjects: core 48 loaded, Artist A & B packs NOT yet loaded on first page
assert(SUBJECT_IDS.length === 111, `expected 111 subjects (48 core + 33 Artist A + 30 Artist B), got ${SUBJECT_IDS.length}`)
assert(ACT_IDS.length === 16, `expected 16 acts, got ${ACT_IDS.length}`)
assert(GROUND_IDS.length === 6, `expected 6 grounds, got ${GROUND_IDS.length}`)
assert(STATE_IDS.length === 4, `expected 4 states, got ${STATE_IDS.length}`)
assert(isSubjectLoaded("map"), "core subject should be loaded eagerly")
assert(!isSubjectLoaded("helm"), "Artist A subject should stay unloaded until requested")
assert(!isSubjectLoaded("owl"), "Artist B subject should stay unloaded until requested")

// Load Artist A and Artist B packs on demand
await ensureSubjects([...SUBJECT_A_NAMES, ...SUBJECT_B_NAMES])
assert(isSubjectLoaded("helm") && isSubjectLoaded("compass"), "Artist A subjects should load via ensureSubjects()")
assert(isSubjectLoaded("owl") && isSubjectLoaded("trophy"), "Artist B subjects should load via ensureSubjects()")

// 2. Craft budgets for all 111 subjects
const silhouettes = new Set<string>()
for (const s of SUBJECT_IDS) {
  const piece = getSubjectPiece(s)
  assert(piece, `missing piece for ${s}`)
  assert(piece.facets.length >= 2 && piece.facets.length <= 8, `${s}: shape count ${piece.facets.length} outside 2..8`)
  const svg = subjectSvg(s)
  assert(!silhouettes.has(svg), `${s}: sprite matches another subject`)
  silhouettes.add(svg)
  assert(svg.length <= 1228, `${s}: solo SVG ${svg.length} bytes > 1.2 KB`)
  assert(!svg.includes("NaN") && !svg.includes("undefined"), `${s}: invalid SVG numbers`)
  assert(!svg.includes("#f2b632"), `${s}: forbidden gold inside picture`)
  assert(!svg.includes("Gradient") && !svg.includes("filter") && !svg.includes("<text"), `${s}: forbidden gradient/filter/text`)
}

// 3. Every icon size uses real stepped artwork, including lazy subjects and the quill's curved facets.
for (const [subject, act] of [["map", "forge"], ["quill", "mend"], ["helm", "grow"], ["owl", "seal"]] as const) {
  for (const size of [20, 28, 36, 48, 64]) {
    for (const ground of GROUND_IDS) {
      const icons = STATE_IDS.map(state => questSigil(subject, act, ground, state, { size }))
      assert(new Set(icons).size === STATE_IDS.length, `${subject}+${ground}: lost state differences`)
      for (const svg of icons) {
        assert(svg.includes('shape-rendering="crispEdges"'), `${subject} at ${size}px: antialiased edges`)
        for (const [, path] of svg.matchAll(/ d="([^"]+)"/g)) {
          assert(!/[LCQA]/i.test(path!), `${subject} at ${size}px: unstepped path ${path}`)
        }
      }
    }
  }
}

// All combinations render cleanly with unique deterministic mask IDs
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
      if (comboCount % 37 === 0) {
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

// 4. Performance gate: 60 DIFFERENT sigils (mixing Core + Artist A + Artist B) in < 2 ms (both full & micro)
const bench = async (label: string, size: number) => {
  for (let w = 0; w < 5; w++) {
    for (let i = 0; i < 60; i++) {
      questSigil(SUBJECT_IDS[(i * 2) % SUBJECT_IDS.length]!, ACT_IDS[i % ACT_IDS.length]!, GROUND_IDS[i % 6]!, STATE_IDS[i % 4]!, { size })
    }
  }
  return await within(label, 2, () => {
    const samples: number[] = []
    for (let r = 0; r < 25; r++) {
      const t0 = performance.now()
      for (let i = 0; i < 60; i++) {
        questSigil(SUBJECT_IDS[(i * 2) % SUBJECT_IDS.length]!, ACT_IDS[i % ACT_IDS.length]!, GROUND_IDS[i % 6]!, STATE_IDS[i % 4]!, { size })
      }
      samples.push(performance.now() - t0)
    }
    samples.sort((a, b) => a - b)
    return samples[Math.floor(samples.length / 2)]!
  })
}
const fullMs = await bench("60 different full sigils", 48)
const microMs = await bench("60 different micro sigils", 20)

// 5. Catalogue completeness, Leader prompt < 3,000 chars, validation, and EN/PT/DE chooseFor
assert(LEADER_CATALOGUE.length < 3000, `LEADER_CATALOGUE is ${LEADER_CATALOGUE.length} chars (must be < 3000)`)
for (const s of SUBJECT_IDS) assert(isSubject(s) && SUBJECT_CATALOGUE[s].meaning && SUBJECT_CATALOGUE[s].near.length > 0, `catalogue missing ${s}`)
for (const a of ACT_IDS) assert(isAct(a) && ACT_CATALOGUE[a].meaning && ACT_CATALOGUE[a].near.length > 0, `catalogue missing ${a}`)
for (const g of GROUND_IDS) assert(isGround(g) && GROUND_CATALOGUE[g].meaning && GROUND_CATALOGUE[g].near.length > 0, `catalogue missing ${g}`)
for (const st of STATE_IDS) assert(isState(st) && STATE_CATALOGUE[st].meaning, `catalogue missing ${st}`)
assert(AVOIDED_PAIRS.length >= 5, "expected honest avoided pairs list")

const ok = validateSigilChoice({ subject: "helm", act: "teach", ground: "crest" })
assert(ok.ok && !ok.warning, "valid Artist A choice failed")
const warned = validateSigilChoice({ subject: "lens", act: "seek", ground: "diamond" })
assert(warned.ok && warned.warning?.kind === "semantic-double", "expected warning for lens+seek")
const bad = validateSigilChoice({ subject: "phone", act: "delete", ground: "small" })
assert(!bad.ok && bad.suggestions.subject === "slate" && bad.suggestions.act === "sever" && bad.suggestions.ground === "tile", "validation suggestions mismatch")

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

console.log(`quest-sigils passed: ${comboCount} combos (${SUBJECT_IDS.length}x${ACT_IDS.length}x${GROUND_IDS.length}), lazy packs OK, 60 different sigils full=${fullMs.toFixed(3)}ms micro=${microMs.toFixed(3)}ms, leader prompt ${LEADER_CATALOGUE.length} chars.`)
