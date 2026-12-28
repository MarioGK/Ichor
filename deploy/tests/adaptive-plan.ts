/** Focused proof for adaptive answers in private Plan first. */
import assert from "node:assert/strict"
import { mkdirSync } from "node:fs"
import type { PlanDraft, PlanReply } from "../../src/plan-draft.ts"
import { formatPlanChoices, toPlanQuestionOptions, type AdaptivePlanReply } from "../../src/web/game/brainstorm-parts.tsx"
import { planTurnKey } from "../../src/web/game/brainstorm.tsx"
import { project } from "../made-up.ts"
import { findChromium, startBrowser, startIchor, type BrowserPage } from "../page.ts"

// Pure unit checks for turn identity, option conversion and exact sent labels.
{
  const baseDraft = {
    id: "d1",
    version: 3,
    turns: [{ text: "Wish", reply: { phase: "research", text: "Details", question: "Which path?" } as PlanReply }],
  }
  const keyA = planTurnKey(baseDraft)
  assert.ok(keyA.length > 0)
  assert.equal(planTurnKey({ ...baseDraft, id: "d2" }) === keyA, false, "Different draft must have a different turn key")
  assert.equal(planTurnKey({ ...baseDraft, version: 4 }) === keyA, false, "Different version must have a different turn key")
  assert.equal(
    planTurnKey({
      ...baseDraft,
      turns: [...baseDraft.turns, { text: "Next", reply: { phase: "doubts", text: "Risk", question: "Sure?" } }],
    }) === keyA,
    false,
    "Different turn must have a different turn key",
  )
  assert.equal(planTurnKey({ id: "d1", version: 1, turns: [{ text: "Pending wish" }] }), "")
  assert.equal(planTurnKey(undefined), "")

  const nineChoices = Array.from({ length: 9 }, (_, i) => ({
    label: `Option ${i + 1}`,
    detail: `Detail for option ${i + 1}`,
    ...(i === 2 && { recommended: true }),
    ...(i === 0 && { pros: "Fast", cons: "Narrow" }),
  }))
  const converted = toPlanQuestionOptions(nineChoices)
  assert.equal(converted.length, 9)
  assert.equal(converted[0]!.label, "Option 1")
  assert.deepEqual(converted[0]!.pros, "Fast")
  assert.deepEqual(converted[0]!.cons, "Narrow")
  assert.equal(converted[8]!.detail, "Detail for option 9")

  // Exact labels sent in canonical choice order; stale labels dropped.
  assert.equal(formatPlanChoices(nineChoices, ["Option 9", "Option 2", "Removed option", "Option 4"]), "Option 2, Option 4, Option 9")
  assert.equal(formatPlanChoices(nineChoices, ["Removed option"]), "")
  console.log("Unit checks passed: turn identity, option conversion and exact label formatting.")
}

const chromeBin = findChromium()
if (!chromeBin) {
  if (process.env.ICHOR_TEST !== "1") throw new Error("Adaptive Plan first proof needs Chrome.")
  console.log("Adaptive Plan first browser checks skipped because Chrome is unavailable.")
  process.exit(0)
}

const projects = [{ ...project, id: "ichor", name: "Ichor" }, { ...project, id: "terra", name: "TerraScale", push: "alone" }]
const owner = { id: "owner", role: "owner", email: "owner@example.com", name: "Owner", at: 1 }

const nineChoiceResearch = {
  phase: "research",
  question: "Which approach should we take?",
  tradeoff: "Faster rollout vs broader coverage across every client.",
  text: "Measured baseline shows nine viable options. " +
    "Each alternative balances delivery speed, maintenance cost, and recovery safety on mobile connections. " +
    "Keeping reasoning collapsed keeps the question, trade-off and all nine choices visible first.",
  multi: true,
  choices: [
    { label: "Alpha", detail: "Minimal change, quickest proof.", recommended: true, pros: "Fast", cons: "Narrow" },
    { label: "Beta", detail: "Shared helper across views.", pros: "Consistent", cons: "More files" },
    { label: "Gamma", detail: "Server-first normalization.", pros: "One source", cons: "Slower deploy" },
    { label: "Delta", detail: "Offline cache first.", pros: "Resilient", cons: "Storage sync" },
    { label: "Epsilon", detail: "Touch-tuned grid.", pros: "Scannable", cons: "Taller sheet" },
    { label: "Zeta", detail: "Compact comparison.", pros: "Clear trade-offs", cons: "Denser text" },
    { label: "Eta", detail: "Progressive detail.", pros: "Light default", cons: "Extra tap" },
    { label: "Theta", detail: "Strict schema guard.", pros: "Safe parsing", cons: "Less flexible" },
    { label: "Iota", detail: "Full manual fallback.", pros: "Zero surprises", cons: "Manual step" },
  ],
} as AdaptivePlanReply

const secondDraftQuestion = {
  phase: "ideas",
  question: "Should we start small?",
  text: "A smaller slice reduces risk.",
  multi: true,
  choices: [
    { label: "Alpha", detail: "Same label, different draft." },
    { label: "Beta", detail: "Same label, different draft." },
    { label: "Gamma", detail: "Same label, different draft." },
  ],
} as AdaptivePlanReply

const savedPlan = (n: number, text: string, reply: PlanReply, version = 10) => {
  const d: PlanDraft = {
    id: String(n).padStart(24, "0"),
    by: owner.id,
    updated: Date.now(),
    version,
    projects: ["ichor", "terra"],
    turns: [{ text, reply }],
  }
  return { kind: "private_kv", doc: { id: "planning__k_" + d.id, ns: "planning", k: d.id, v: { ...d, ownerContext: true } } }
}

const app = await startIchor({
  // Load both private fixtures on first boot so the proof only bundles Ichor once.
  docs: [
    { kind: "user", doc: owner },
    ...projects.map(doc => ({ kind: "project", doc })),
    savedPlan(1, "Adaptive nine-choice research", nineChoiceResearch),
    savedPlan(2, "Separate draft same labels", secondDraftQuestion),
  ],
  sessions: [{ token: "adaptive-plan", user: owner.id, email: owner.email }],
})
const browser = await startBrowser({ chromeBin })
const dir = process.env.ICHOR_ADAPTIVE_PLAN_SHOTS
if (dir) mkdirSync(dir, { recursive: true })

const wait = (page: BrowserPage, exp: string) => page.waitFor(exp, exp, 15_000)
async function click(page: BrowserPage, selector: string, label = "") {
  const find = '[...document.querySelectorAll(' + JSON.stringify(selector) + ')].find(x=>x.textContent.includes(' + JSON.stringify(label) + ') && !x.disabled)'
  await wait(page, '!!' + find)
  const point = await page.eval<{ x: number; y: number; touch: boolean }>(`(async()=>{
    const el=${find}
    el.scrollIntoView({block:"center",behavior:"instant"})
    await new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done)))
    const r=el.getBoundingClientRect()
    const x=r.left+r.width/2, y=r.top+r.height/2
    if(!el.contains(document.elementFromPoint(x,y))) throw new Error(el.textContent+" is covered")
    return {x,y,touch:navigator.maxTouchPoints > 0}
  })()`)
  if (point.touch) await page.touchTap(point.x, point.y)
  else await page.mouseClick(point.x, point.y)
}

try {
  for (const width of [360, 390, 1440]) {
    const page = await browser.newPage({ width, height: width === 360 ? 740 : 844, mobile: width < 1000, isolated: true })
    try {
      assert.equal(await page.eval<boolean>("navigator.maxTouchPoints > 0"), width < 1000, width + "px input mode")
      await page.setCookie({ name: "ichor", value: "adaptive-plan", url: app.url })
      await page.goto(app.url + "/")
      await click(page, "[data-plan-open=grand]")
      await click(page, ".brainstorm summary", "Saved plans")
      await click(page, ".brainstorm button", "Adaptive nine-choice research")
      await wait(page, '!!document.querySelector(".brain-question")')

      // Question-first ordering: question -> tradeoff -> choices -> Reasoning.
      const order = await page.eval<{ q: number; t: number; c: number; r: number }>(`(() => {
        const q = document.querySelector(".brain-question")?.getBoundingClientRect().top ?? -1
        const t = document.querySelector(".brain-tradeoff")?.getBoundingClientRect().top ?? -1
        const c = document.querySelector(".brain-round [aria-pressed]")?.getBoundingClientRect().top ?? -1
        const r = document.querySelector(".brain-reasoning")?.getBoundingClientRect().top ?? -1
        return { q, t, c, r }
      })()`)
      assert.ok(order.q >= 0 && order.t > order.q && order.c > order.t && order.r > order.c,
        width + "px question-first ordering failed: " + JSON.stringify(order))

      // All 9 choices rendered without truncation.
      const choiceCount = await page.eval<number>('document.querySelectorAll(".brain-round [aria-pressed]").length')
      assert.equal(choiceCount, 9, width + "px expected 9 choices, got " + choiceCount)

      // Toggle two options, verify persistence across reload and isolation from draft 2.
      await click(page, ".brain-round [aria-pressed]", "Gamma")
      await click(page, ".brain-round [aria-pressed]", "Alpha")
      await wait(page, 'document.querySelector(".brain-multi-actions")?.innerText.includes("Send 2 selected")')

      // Write a draft and keep it across reload.
      await click(page, ".brainstorm textarea")
      await page.type("Keep phone touch targets generous.")
      if (dir) await page.screenshot(dir + "/" + width + "-adaptive-plan.png")

      // Layout check at this viewport.
      const bad = await page.eval(`[...document.querySelectorAll(".brainstorm, .brainstorm textarea, .brainstorm button, .brain-multi-actions button, .brainstorm summary")].filter(el => el.getBoundingClientRect().height).filter(el => {
        const r=el.getBoundingClientRect()
        return r.x < -1 || r.right > innerWidth+1 || r.height < 43.9 || el.scrollWidth > el.clientWidth + 1 || (el.matches('textarea') && parseFloat(getComputedStyle(el).fontSize)<16)
      }).map(el=>[el.tagName,el.className,el.clientWidth,el.scrollWidth,el.getBoundingClientRect().height])`)
      assert.deepEqual(bad, [], width + "px layout issues: " + JSON.stringify(bad))

      await page.reload()
      await click(page, "[data-plan-open=grand]")
      await click(page, ".brainstorm summary", "Saved plans")
      await click(page, ".brainstorm button", "Adaptive nine-choice research")
      await wait(page, 'document.querySelector(".brain-multi-actions")?.innerText.includes("Send 2 selected")')
      const keptDraft = await page.eval<string>('document.querySelector(".brainstorm textarea")?.value ?? ""')
      assert.equal(keptDraft, "Keep phone touch targets generous.")

      // Check selection does not leak to draft 2.
      await click(page, ".gk-sheet-close")
      if (width === 1440) {
        // Closing the sheet leaves the pointer over the repository toolbar.
        await page.mouseMove(700, 450)
        await wait(page, '!document.querySelector(".gk-tip-pop")')
      }
      await click(page, "[data-plan-open=grand]")
      await click(page, ".brainstorm summary", "Saved plans")
      await click(page, ".brainstorm button", "Separate draft same labels")
      await wait(page, '!!document.querySelector(".brain-question")')
      const leaked = await page.eval<number>('document.querySelectorAll(".brain-round [aria-pressed=true]").length')
      assert.equal(leaked, 0, width + "px selections leaked into another draft")

      // No question interaction may start quests or post to chat.
      assert.equal(app.ts.docs("quest").length, 0)
      assert.equal(app.ts.docs("message").length, 0)
      console.log(width + "px · question-first ordering, 9 choices, scoped selection recovery and draft retention passed.")
    } finally {
      await page.close()
    }
  }
} finally {
  await browser.close()
  await app.close()
}
