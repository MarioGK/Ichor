/**
 * Catalogue and Play all sequencing assertions for the nine contextual Impact scenes (indices 0–8).
 * Verifies exact index ordering, surface mapping, deterministic Play all coverage with every legacy moment,
 * and inert miniature selector contracts on the Effects page.
 */
import { MOMENTS, MOVE_FEELS } from "../../src/web/effects/types.ts"

// The pre-Impact catalogue must reach the scene count assertion even without the new exports.
const { buildPlayAllSequence, IMPACT_FACTS, MOMENT_FACTS, MOTION_FACTS, MOVE_FACTS } = await import("../../src/web/effects/catalogue.ts")

let passed = 0
function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
  passed++
}

// --- Nine distinct contextual Impact facts in production index order 0–8 ---
const EXPECTED_SURFACES = [
  "board", "board", "board",
  "quest", "quest", "quest",
  "chat", "chat", "chat",
] as const

need(IMPACT_FACTS?.length === 9, `Expected 9 contextual Impact scenes, got ${IMPACT_FACTS?.length ?? 0}`)

const labels = new Set<string>()
for (let i = 0; i < 9; i++) {
  const f = IMPACT_FACTS[i]!
  need(f.index === i, `Expected IMPACT_FACTS[${i}].index === ${i}, got ${f.index}`)
  need(f.surface === EXPECTED_SURFACES[i], `Expected IMPACT_FACTS[${i}].surface === "${EXPECTED_SURFACES[i]}", got "${f.surface}"`)
  need(typeof f.label === "string" && f.label.trim().length > 0, `IMPACT_FACTS[${i}] missing label`)
  need(!labels.has(f.label), `Duplicate label "${f.label}" in IMPACT_FACTS`)
  labels.add(f.label)
  need(typeof f.tells === "string" && f.tells.trim().length > 0, `IMPACT_FACTS[${i}] missing tells`)
  need(typeof f.where === "string" && f.where.trim().length > 0, `IMPACT_FACTS[${i}] missing where`)
  need(!/\bjudge\b/i.test(`${f.label} ${f.tells} ${f.where}`), `IMPACT_FACTS[${i}] must say "Angel", not "judge"`)
}

// --- Deterministic Play all coverage: every Impact scene (0–8) and every legacy moment exactly once ---
need(typeof buildPlayAllSequence === "function", "Effects catalogue must provide a Play all sequence")
const seqA = buildPlayAllSequence()
const seqB = buildPlayAllSequence()
need(seqA.length === IMPACT_FACTS.length + MOMENTS.length, `Expected Play all length ${IMPACT_FACTS.length + MOMENTS.length}, got ${seqA.length}`)
need(JSON.stringify(seqA) === JSON.stringify(seqB), "buildPlayAllSequence() must be deterministic")

const impactCounts = new Map<number, number>()
const momentCounts = new Map<string, number>()
for (const step of seqA) {
  if (step.kind === "impact") {
    impactCounts.set(step.index, (impactCounts.get(step.index) ?? 0) + 1)
  } else {
    momentCounts.set(step.name, (momentCounts.get(step.name) ?? 0) + 1)
  }
}
for (let i = 0; i < 9; i++) {
  need(impactCounts.get(i) === 1, `Expected Play all to include Impact index ${i} exactly once, got ${impactCounts.get(i) ?? 0}`)
}
for (const m of MOMENTS) {
  need(momentCounts.get(m.name) === 1, `Expected Play all to include moment "${m.name}" exactly once, got ${momentCounts.get(m.name) ?? 0}`)
  need(!!MOMENT_FACTS[m.name], `MOMENT_FACTS missing "${m.name}"`)
}
for (const k of MOVE_FEELS) need(!!MOVE_FACTS[k], `MOVE_FACTS missing "${k}"`)
need(MOTION_FACTS.length > 0, "MOTION_FACTS must remain populated")

// --- Effects page & inert ImpactPreview contract checks ---
const web = `${import.meta.dir}/../../src/web`
const pageCode = await Bun.file(`${web}/game/effects-page.tsx`).text()
const previewCode = await Bun.file(`${web}/game/impact-preview.tsx`).text()
const previewCss = await Bun.file(`${web}/game/impact-preview.css`).text()

need(pageCode.includes("IMPACT_FACTS"), "effects-page.tsx must render IMPACT_FACTS")
need(pageCode.includes("buildPlayAllSequence"), "effects-page.tsx must drive Play all from buildPlayAllSequence")
need(pageCode.includes("sampleImpact"), "effects-page.tsx must call sampleImpact")
need(pageCode.includes("../effects/impact-sample.ts"), "effects-page.tsx must import from ../effects/impact-sample.ts")
need(pageCode.includes("subscribeSampleInterrupt"), "effects-page.tsx must subscribe to sample interrupts")
need(pageCode.includes("data-impact-sample"), "effects-page.tsx must expose data-impact-sample buttons")
need(pageCode.includes("aria-pressed"), "effects-page.tsx must expose accessible selection state")
need(pageCode.includes('role="status"'), "effects-page.tsx must keep a legible local status region")
need(pageCode.includes("ImpactPreview"), "effects-page.tsx must render ImpactPreview")
need(pageCode.includes("visibilitychange") && pageCode.includes("blur"), "effects-page.tsx must clean up on hide and blur")
need(pageCode.includes("noteUserGesture"), "effects-page.tsx must unlock audio only in user gestures")
need(pageCode.includes("MOMENTS") && pageCode.includes("MOVE_FEELS") && pageCode.includes("MOTION_FACTS"), "effects-page.tsx must preserve existing catalogue sections")

need(previewCode.includes("data-preview-index"), "impact-preview.tsx must set data-preview-index on root")
need(previewCode.includes('QUEST_ID = "fx-preview"') && previewCode.includes("data-quest"), "impact-preview.tsx must set synthetic data-quest=\"fx-preview\"")
need(previewCode.includes("data-preview-source"), "impact-preview.tsx must mark [data-preview-source] for departure geometry")
need(previewCode.includes("tabIndex={-1}") && previewCode.includes('aria-disabled="true"'), "impact-preview.tsx must keep fictional controls inert and unfocusable")
need(!/\b(useQuests|live\.ts|order\()\b/.test(previewCode), "impact-preview.tsx must not use live hooks, live store or orders")

const requiredClasses = [
  "gb-row", "gb-being-badge", "gk-meter-seg", "gb-row-percent", "gb-ftab-n",
  "gb-win-item", "gq-page", "gq-scroll", "gq-journey", "gq-stages",
  "gq-summary-item", "jf-victory-hero", "jf-try-link",
  "gchat-qrow", "gchat-thin-bar", "gchat-thin-fill", "gchat-qcard",
  "gl-moves", "gchat-live-mark", "mn-badge",
]
for (const cls of requiredClasses) {
  need(previewCode.includes(cls), `impact-preview.tsx missing production selector class "${cls}"`)
}
need(previewCode.includes("data-golive-card"), "impact-preview.tsx missing data-golive-card")
need(previewCode.includes("data-main-button"), "impact-preview.tsx missing data-main-button")
need(previewCode.includes('move="push"'), "impact-preview.tsx missing release move=\"push\"")

need(!/prefers-color-scheme:\s*light/.test(previewCss), "impact-preview.css must stay dark-only")

console.log(`impact-catalogue: ${passed} assertions passed`)
