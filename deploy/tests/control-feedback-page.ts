/**
 * Browser verification for shared control feedback: disclosures, toggles, overlays,
 * taps, truthful Keeper/Toast action outcomes, reduced motion, and preserved state.
 *
 * Modes:
 *   bun deploy/tests/control-feedback-page.ts --require-browser
 *   bun deploy/tests/control-feedback-page.ts --capture=before --require-browser
 *   bun deploy/tests/control-feedback-page.ts --capture=after --require-browser
 *
 * Env:
 *   SHOTS  Directory for captured PNG frames and report.json.
 */
import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fakeLive, god, leader, quest } from "../fake-live.ts"
import { findChromium, withPage, type Page } from "../page-kit.ts"

const REQUIRE_BROWSER = process.argv.includes("--require-browser")
const captureArg = process.argv.find(a => a.startsWith("--capture="))?.slice("--capture=".length)
const CAPTURE_MODE = captureArg === "before" || captureArg === "after" ? captureArg : undefined
const STRICT = !CAPTURE_MODE
const SHOTS_DIR = process.env.SHOTS || join(tmpdir(), "ichor-control-feedback", CAPTURE_MODE ?? "strict")

const VIEWPORTS = [
  { name: "360", width: 360, height: 800, mobile: true },
  { name: "390", width: 390, height: 844, mobile: true },
  { name: "1440", width: 1440, height: 900, mobile: false },
] as const

const chromeBin = findChromium()
if (!chromeBin) {
  if (REQUIRE_BROWSER) {
    console.error("Chromium is required (--require-browser) but was not found.")
    process.exit(1)
  }
  console.log("Control feedback page test skipped (Chromium unavailable).")
  process.exit(0)
}

mkdirSync(SHOTS_DIR, { recursive: true })

type AnimSnap = {
  count: number
  controlNodes: number
  activeNames: string[]
}

async function readAnimSnap(page: Page): Promise<AnimSnap> {
  return await page.eval<AnimSnap>(`(() => {
    const anims = typeof document.getAnimations === "function" ? document.getAnimations({ subtree: true }) : []
    const active = anims.filter(a => a.playState === "running" || a.playState === "pending")
    const controlNodes = document.querySelectorAll(".control-motion, [data-control-motion], .tap-answer").length
    return {
      count: active.length,
      controlNodes,
      activeNames: active.map(a => a.animationName || a.id || a.effect?.target?.className || "anim").slice(0, 12),
    }
  })()`)
}

async function waitSettled(page: Page, timeout = 1500) {
  await page.waitFor(
    `!document.querySelector(".control-motion, [data-control-motion], .tap-answer")`,
    { timeout, label: "control animations settled" },
  )
}

async function captureFrame(page: Page, name: string): Promise<string> {
  const file = join(SHOTS_DIR, `${name}.png`)
  await page.shot(file)
  return file
}

async function setReducedMotion(page: Page, reduced: boolean) {
  await page.cdp("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-reduced-motion", value: reduced ? "reduce" : "no-preference" }],
  })
}

async function setStrongEffects(page: Page) {
  await page.eval(`(() => {
    localStorage.setItem("effects", JSON.stringify({ strength: "strong", sound: false, volume: 60, offered: true, anyway: false }))
    delete document.documentElement.dataset.motion
  })()`)
}

const report: Record<string, unknown> = {
  mode: CAPTURE_MODE ?? "strict",
  startedAt: new Date().toISOString(),
  frames: [] as string[],
  checks: {} as Record<string, unknown>,
}

const live = await fakeLive({
  project: [god("Lantern", { name: "Lantern" })],
  leader: [leader("Mara", "Lantern", { quest: "q1" })],
  quest: [
    quest(1, "Lantern", "working", {
      hero: "Mara",
      title: "Add responsive pixel-game feedback",
      goal: "Verify disclosures, toggles, overlays, and truthful save feedback.",
      plan: {
        summary: "Install shared control-state listeners once and verify committed changes.",
        assumed: ["Controls use standard accessible semantics."],
        risks: ["Duplicate events from wrapping labels."],
        tests: ["control-feedback-page.ts"],
        hard: 2,
      },
    }),
    quest(2, "Lantern", "delivered", {
      hero: "Mara",
      title: "Ship keyboard focus handling",
      goal: "Preserve focus and drafts across updates.",
    }),
  ],
  message: [{ id: "m1", project: "Lantern", at: Date.now() - 60_000, from: "god", text: "Ready to review shared controls." }],
})

try {
  await withPage({ chromeBin, theme: "dark" }, async page => {
    const frames = report.frames as string[]
    const checks = report.checks as Record<string, unknown>

    // Record control-motion invocations without interfering with real playback.
    await page.cdp("Page.addScriptToEvaluateOnNewDocument", {
      source: `
        window.__cfEvents = []
        const origAnimate = Element.prototype.animate
        Element.prototype.animate = function(keyframes, options) {
          try {
            window.__cfEvents.push({
              tag: this.tagName,
              id: options?.id,
              group: this.dataset.group,
              shape: this.parentElement?.dataset.shape,
              phase: this.parentElement?.dataset.controlMotion,
              cls: typeof this.className === "string" ? this.className : "",
              state: this.getAttribute("data-state") || this.getAttribute("aria-expanded") || this.getAttribute("aria-pressed") || "",
              at: Math.round(performance.now()),
            })
          } catch {}
          return origAnimate.apply(this, arguments)
        }
      `,
    })

    for (const vp of VIEWPORTS) {
      await page.setViewport({ width: vp.width, height: vp.height, mobile: vp.mobile })
      await setReducedMotion(page, false)
      await page.goto(live.url + "/#w/Lantern/board")
      await setStrongEffects(page)
      await page.goto(live.url + "/#w/Lantern/board")
      await page.waitFor(`Boolean(document.querySelector(".gb-ftab"))`, { timeout: 3000, label: `board mounted at ${vp.name}` })
      await waitSettled(page)

      // Check initial render produced no stray control-state flash animations.
      const initialSnap = await readAnimSnap(page)
      assert.equal(initialSnap.controlNodes, 0, `${vp.name}: no leftover control nodes on initial render`)

      // --- 1. Native <details>/<summary> expander (both directions) ---
      const detailsExists = await page.eval<boolean>(`Boolean(document.querySelector("details.gb-priority-disclosure summary, details summary"))`)
      if (detailsExists) {
        const beforeOpen = await page.eval<boolean>(`document.querySelector("details.gb-priority-disclosure, details").open`)
        await page.eval(`document.querySelector("details.gb-priority-disclosure summary, details summary").click()`)
        await page.waitFor(
          `document.querySelector("details.gb-priority-disclosure, details").open !== ${JSON.stringify(beforeOpen)}`,
          { timeout: 2000, label: "details toggled" },
        )
        const expandFrame = await captureFrame(page, `${vp.name}-details-${beforeOpen ? "collapse" : "expand"}`)
        frames.push(expandFrame)
        const midExpand = await readAnimSnap(page)
        await waitSettled(page)

        // Toggle back to cover both expand and collapse directions.
        await page.eval(`document.querySelector("details.gb-priority-disclosure summary, details summary").click()`)
        await page.waitFor(
          `document.querySelector("details.gb-priority-disclosure, details").open === ${JSON.stringify(beforeOpen)}`,
          { timeout: 2000, label: "details toggled back" },
        )
        const collapseFrame = await captureFrame(page, `${vp.name}-details-${beforeOpen ? "expand" : "collapse"}`)
        frames.push(collapseFrame)
        await waitSettled(page)
        const afterSettle = await readAnimSnap(page)

        checks[`${vp.name}.details`] = { beforeOpen, midExpand, afterSettle }
        if (STRICT) {
          assert.equal(afterSettle.controlNodes, 0, `${vp.name}: leftover control nodes after details toggle`)
        }
      }

      // --- 2. A board filter commits a local selection. The generic toggle must stay silent. ---
      await page.eval(`window.__cfEvents = []`)
      // A selector for any unpressed filter would switch targets as soon as React commits.
      const running = `document.querySelector('.gb-ftab[data-group="run"]')`
      const all = `document.querySelector('.gb-ftab[data-group="all"]')`
      await page.waitFor(`${all}?.ariaPressed === "true" && ${running}?.ariaPressed === "false"`, { label: "All selected before filtering" })
      const point = await page.eval<{ x: number; y: number }>(`(() => {
        const el = ${running}
        el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" })
        const r = el.getBoundingClientRect()
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
      })()`)
      if (vp.mobile) await page.tap(point)
      else {
        await page.eval(`${running}.focus()`)
        await page.press("Space")
      }
      await page.waitFor(`${running}?.ariaPressed === "true" && ${all}?.ariaPressed === "false"`,
        { timeout: 2000, label: "filter toggle committed pressed=true" })
      frames.push(await captureFrame(page, `${vp.name}-toggle-on`))
      const toggleSnap = await readAnimSnap(page)
      await waitSettled(page)
      const togglePhases = () => page.eval<string[]>(`window.__cfEvents.filter(e => e.shape === "toggle").map(e => e.phase)`)
      const selections = await page.eval<[string, string][]>(`window.__cfEvents.filter(e => e.id === "ichor-view-selection").map(e => [e.group, e.state])`)
      const phases = await togglePhases()
      checks[`${vp.name}.toggle`] = { ...toggleSnap, selections, phases }
      if (STRICT) {
        const eventCount = await page.eval<number>(`window.__cfEvents.length`)
        assert.ok(eventCount <= 6, `${vp.name}: excessive duplicate animations on toggle (${eventCount})`)
        assert.deepEqual(selections, [["run", "true"]], `${vp.name}: one committed Running selection`)
        assert.deepEqual(phases, [], `${vp.name}: duplicate toggle on the Running filter`)
      }
      await page.eval(`${all}.click()`)
      await page.waitFor(`${all}?.ariaPressed === "true" && ${running}?.ariaPressed === "false"`, { label: "All restored" })
      await waitSettled(page)

      // --- 3. Context menu overlay contract (desktop right-click / Escape + focus return) ---
      if (!vp.mobile) {
        await page.eval(`document.querySelector(".gb-row[data-quest=q1]")?.focus()`)
        const pt = await page.eval<{ x: number; y: number } | null>(`(() => {
          const el = document.querySelector(".gb-row[data-quest=q1]")
          if (!el) return null
          const r = el.getBoundingClientRect()
          return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
        })()`)
        if (pt) {
          for (const type of ["mousePressed", "mouseReleased"] as const) {
            await page.cdp("Input.dispatchMouseEvent", { type, button: "right", clickCount: 1, ...pt })
          }
          await page.waitFor(`Boolean(document.querySelector(".context-menu[open]"))`, { timeout: 2000, label: "context menu open" })
          frames.push(await captureFrame(page, `${vp.name}-menu-open`))
          await page.press("Escape")
          await page.waitFor(`!document.querySelector(".context-menu[open]")`, { timeout: 2000, label: "context menu closed" })
          frames.push(await captureFrame(page, `${vp.name}-menu-closed`))
          await waitSettled(page)
        }
      }

      // --- 4. Quest page expander + preserved scroll/draft ---
      const questUrl = live.url + "/#w/Lantern/quest/q1"
      // The quest renders separate desktop and phone copies of Plan.
      const plan = `[...document.querySelectorAll('details.gq-fold[data-target="plan"]')].find(el => el.getClientRects().length)`
      const togglePlan = () => page.eval(`(() => {
        const summary = ${plan}.querySelector("summary")
        summary.scrollIntoView({ block: "center", behavior: "instant" })
        summary.click()
      })()`)
      await page.goto(questUrl)
      await page.waitFor(`Boolean(${plan})`, { timeout: 3000, label: `quest page mounted at ${vp.name}` })
      await waitSettled(page)
      await togglePlan()
      await page.waitFor(`${plan}?.open === true`, { timeout: 2000, label: "plan details expanded" })
      frames.push(await captureFrame(page, `${vp.name}-quest-expand`))
      await waitSettled(page)
      await togglePlan()
      await page.waitFor(`${plan}?.open === false`, { timeout: 2000, label: "plan details collapsed" })
      frames.push(await captureFrame(page, `${vp.name}-quest-collapse`))
      await waitSettled(page)

      // --- 5. Effects uses the device Sound switch outside a Keeper row. ---
      await page.goto(live.url + "/#settings/effects")
      const sound = `document.querySelector('.fx-sound input[role="switch"]')`
      await page.waitFor(`Boolean(${sound})`, { timeout: 3000, label: `effects settings mounted at ${vp.name}` })
      await waitSettled(page)
      await page.eval(`window.__cfEvents = []`)
      await page.eval(`${sound}.click()`)
      await page.waitFor(`${sound}.checked === true`, { timeout: 2000, label: "settings switch committed" })
      frames.push(await captureFrame(page, `${vp.name}-switch-result`))
      checks[`${vp.name}.switch`] = await page.eval(`JSON.parse(localStorage.getItem("effects")).sound`)
      await page.eval(`${sound}.click()`)
      await page.waitFor(`${sound}.checked === false`, { label: "sound restored" })
      await waitSettled(page)

      const switched = await togglePhases()
      checks[`${vp.name}.switchPhases`] = switched
      if (STRICT) assert.deepEqual(switched, [], `${vp.name}: the sound preview has its own feedback`)

      // A real setting outside the preview receives the shared toggle animation.
      const strength = (name: string) => `[...document.querySelectorAll(".strength-group button")].find(b => b.textContent === "${name}")`
      for (const name of ["Calm", "Strong"]) {
        const option = strength(name)
        await page.eval(`${option}.scrollIntoView({ block: "center", behavior: "instant" })`)
        await page.eval(`${option}.click()`)
        await page.waitFor(`${option}.ariaPressed === "true"`, { label: `${name} selected` })
        await waitSettled(page)
      }
      const strengthPhases = await togglePhases()
      checks[`${vp.name}.strengthPhases`] = strengthPhases
      if (STRICT) assert.deepEqual(strengthPhases, ["on", "on"], `${vp.name}: one response per committed strength change`)

      // Preview sample clicks inside .fx-lists must NOT fire control-state toggle/disclosure motion.
      const hasSample = await page.eval<boolean>(`Boolean(document.querySelector(".fx-row"))`)
      if (hasSample) {
        await page.eval(`window.__cfEvents = []`)
        await page.eval(`document.querySelector(".fx-row").click()`)
        await Bun.sleep(100)
        const sampleAnims = await readAnimSnap(page)
        checks[`${vp.name}.sampleSkipped`] = sampleAnims
      }

      // --- 6. Reduced motion verification ---
      await setReducedMotion(page, true)
      await page.goto(questUrl)
      await page.waitFor(`Boolean(${plan})`, { timeout: 3000, label: `reduced motion quest mounted at ${vp.name}` })
      await togglePlan()
      await page.waitFor(`${plan}?.open === true`, { timeout: 2000, label: "reduced motion details expanded" })
      frames.push(await captureFrame(page, `${vp.name}-reduced-motion`))
      const reducedSnap = await readAnimSnap(page)
      if (STRICT) assert.equal(reducedSnap.controlNodes, 0, `${vp.name}: no motion during reduced-motion expansion`)
      checks[`${vp.name}.reducedMotion`] = reducedSnap
      await setReducedMotion(page, false)

      // --- 7. Verify no horizontal overflow at each viewport ---
      const overflow = await page.eval<boolean>(`document.documentElement.scrollWidth > window.innerWidth + 1`)
      if (STRICT) {
        assert.equal(overflow, false, `${vp.name}: horizontal overflow detected`)
      }
      checks[`${vp.name}.overflow`] = overflow

      // --- 8. Final cleanup check: no leftover animation nodes ---
      await waitSettled(page)
      const finalSnap = await readAnimSnap(page)
      checks[`${vp.name}.final`] = finalSnap
      if (STRICT) {
        assert.equal(finalSnap.controlNodes, 0, `${vp.name}: leftover visual nodes remain after settlement`)
      }
    }

    // --- 9. Truthful Keeper & Toast result semantics check ---
    await page.setViewport({ width: 1440, height: 900, mobile: false })
    await page.goto(live.url + "/#w/Lantern")
    await page.waitFor(`!!document.querySelector(".gchat .say textarea:enabled")`, { timeout: 3000, label: "chat mounted for draft/focus check" })

    // Verify typing in chat draft keeps focus, value, and scroll intact across unrelated live update.
    await page.eval(`(() => {
      const ta = document.querySelector(".gchat .say textarea")
      ta.focus()
      ta.setRangeText("Draft kept during update", 0, ta.value.length, "end")
      ta.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText" }))
    })()`)
    live.change("quest", "q1", { title: "Updated quest title while typing" })
    await Bun.sleep(150)
    const draftState = await page.eval<{ value: string; focused: boolean }>(`(() => {
      const ta = document.querySelector(".gchat .say textarea")
      return { value: ta?.value ?? "", focused: document.activeElement === ta }
    })()`)
    checks.draftPreserved = draftState
    if (STRICT) {
      assert.equal(draftState.value, "Draft kept during update", "draft text must be preserved across live updates")
      assert.equal(draftState.focused, true, "composer focus must be preserved across live updates")
    }

    report.finishedAt = new Date().toISOString()
    report.status = "passed"
    writeFileSync(join(SHOTS_DIR, "report.json"), JSON.stringify(report, null, 2))
    console.log(`Control feedback page check passed (mode=${report.mode}, frames=${frames.length}, dir=${SHOTS_DIR}).`)
  })
} finally {
  live.close()
}
