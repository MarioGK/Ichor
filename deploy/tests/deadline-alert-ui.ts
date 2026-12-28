/**
 * Isolated rendering and interaction checks for the deadline miss warning (Quest 129, Task 3).
 *
 * Modes:
 *   bun deploy/tests/deadline-alert-ui.ts --capture=before   # Baseline capture without requiring .gq-deadline-miss
 *   bun deploy/tests/deadline-alert-ui.ts --capture=after    # Full assertions + after captures (default)
 */
import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { formatDeadline } from "../../src/quest-deadline.ts"
import type { ActionWhat } from "../../src/status.ts"
import type { Quest, User } from "../../src/types.ts"
import { QuestDeadline, visibleDeadlineMiss, type QuestDeadlineAlert } from "../../src/web/game/quest/deadline.tsx"
import { project } from "../made-up.ts"
import { findChromium, startIchor, withPage, type Page } from "../page-kit.ts"

const captureArg = process.argv.find(a => a.startsWith("--capture="))?.slice(10)
if (captureArg && captureArg !== "before" && captureArg !== "after") {
  throw new Error("Use --capture=before or --capture=after")
}
const mode: "before" | "after" = captureArg === "before" ? "before" : "after"

const shotDir = process.env.ICHOR_DEADLINE_ALERT_SHOTS || join(homedir(), "ichor", "shots", "deadline-alert")
mkdirSync(shotDir, { recursive: true })

const QUEST_ID = "q-deadline-alert-ui"
const DEP_QUEST_ID = "q-deadline-alert-dep"
const DONE_QUEST_ID = "q-deadline-alert-done"
const LONG_ZONE = "America/Argentina/ComodRivadavia"
const DRAFT_TEXT = "2027-02-05 17:30"

const VIEWPORTS = [
  [360, 740],
  [390, 844],
  [1440, 900],
] as const

const TRIGGER_SEL = ".gq-deadline-trigger"
const SHEET_SEL = '.gk-sheet[role="dialog"]'
const INPUT_SEL = '.gq-deadline-input[name="deadline"]'
const MISS_SEL = ".gq-deadline-miss"

const OWNER: User = { id: "u-owner", name: "Owner", role: "owner", email: "o@example.invalid", at: 1 }
const MEMBER: User = { id: "u-mem", name: "Member", role: "member", email: "m@example.invalid", at: 1 }

function makeTimes(base = Date.now()) {
  const minute = 60_000
  const deadlineAt = Math.ceil((base + 6 * 60 * minute) / minute) * minute
  const forecastLateAt = deadlineAt + 95 * minute
  const forecastLaterAt = deadlineAt + 150 * minute
  return { base, deadlineAt, forecastLateAt, forecastLaterAt }
}

function questDoc(
  times: ReturnType<typeof makeTimes>,
  overrides: {
    id?: string
    n?: number
    title?: string
    state?: Quest["state"]
    deadline?: { at: number; zone: string } | null
    deadlineRev?: number
    deadlineAlert?: QuestDeadlineAlert
    may?: ActionWhat[]
    built?: string
    ended?: number
  } = {},
) {
  return {
    id: overrides.id ?? QUEST_ID,
    n: overrides.n ?? 52,
    project: project.id,
    title: overrides.title ?? "Warn once when a quest misses its deadline",
    goal: "Show the saved deadline and late forecast without distracting alerts or resetting open edits.",
    state: overrides.state ?? "working",
    at: times.base - 45 * 60_000,
    round: 1,
    deadline: overrides.deadline === undefined ? { at: times.deadlineAt, zone: LONG_ZONE } : overrides.deadline,
    deadlineRev: overrides.deadlineRev ?? 2,
    ...(overrides.deadlineAlert !== undefined ? { deadlineAlert: overrides.deadlineAlert } : {}),
    ...(overrides.may !== undefined ? { may: overrides.may } : {}),
    ...(overrides.built !== undefined ? { built: overrides.built } : {}),
    ...(overrides.ended !== undefined ? { ended: overrides.ended } : {}),
  }
}

function seedFixture(
  app: Awaited<ReturnType<typeof startIchor>>,
  times: ReturnType<typeof makeTimes>,
  initialAlert?: QuestDeadlineAlert,
) {
  app.ts.seed("project", {
    ...project,
    id: project.id,
    name: "Atlas",
  })
  app.ts.seed("quest", {
    id: DEP_QUEST_ID,
    n: 77,
    project: project.id,
    title: "Finish upstream forecast dependency",
    goal: "Prerequisite quest holding the active deadline.",
    state: "working",
    at: times.base - 90 * 60_000,
    round: 1,
  })
  app.ts.seed("quest", questDoc(times, { deadlineAlert: initialAlert }))
  app.ts.seed("quest", questDoc(times, {
    id: DONE_QUEST_ID,
    n: 53,
    title: "Delivered quest with historical deadline",
    state: "delivered",
    built: "Delivered cleanly.",
    ended: times.base - 15 * 60_000,
    deadlineRev: 2,
    deadlineAlert: {
      rev: 2,
      episode: 1,
      late: true,
      forecastAt: times.forecastLateAt,
      dependencyN: 77,
      warnedAt: times.base - 20 * 60_000,
    },
  }))
}

async function openEditor(page: Page, touch: boolean) {
  await page.waitFor(`document.querySelector('${TRIGGER_SEL}')?.getAnimations().length === 0`)
  const point = await page.eval<[number, number]>(`(() => {
    const btn = document.querySelector('${TRIGGER_SEL}')
    if (!btn) throw Error("Missing deadline trigger button")
    btn.scrollIntoView({ block: "center" })
    const r = btn.getBoundingClientRect()
    const x = r.left + r.width / 2
    const y = r.top + r.height / 2
    if (r.height < 44) throw Error("Deadline trigger shorter than 44px: " + r.height)
    if (r.left < 0 || r.right > innerWidth) throw Error("Deadline trigger clips horizontally")
    if (!btn.contains(document.elementFromPoint(x, y))) throw Error("Deadline trigger not reachable")
    return [x, y]
  })()`)
  if (touch) {
    await page.tap(point)
  } else {
    await page.eval(`document.querySelector('${TRIGGER_SEL}').focus()`)
    await page.press("Enter")
  }
  await page.waitFor(`!!document.querySelector('${SHEET_SEL}') && !!document.querySelector('${INPUT_SEL}')`)
}

async function setInput(page: Page, value: string) {
  await page.eval(`(() => {
    const input = document.querySelector('${INPUT_SEL}')
    if (!input) throw Error("Missing deadline input")
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set
    setter.call(input, ${JSON.stringify(value)})
    input.dispatchEvent(new Event("input", { bubbles: true }))
  })()`)
}

async function assertNoOverflow(page: Page, label: string) {
  const overflow = await page.eval<number>(`document.documentElement.scrollWidth - innerWidth`)
  assert.ok(overflow <= 0, `${label}: horizontal overflow ${overflow}px`)
}

async function assertMissCleanliness(page: Page, label: string) {
  const checks = await page.eval<{
    exists: boolean
    role: string | null
    ariaLive: string | null
    interactive: number
    wraps: boolean
  }>(`(() => {
    const el = document.querySelector('${MISS_SEL}')
    if (!el) return { exists: false, role: null, ariaLive: null, interactive: 0, wraps: true }
    const text = el.querySelector('.gq-deadline-miss-text')
    const r = el.getBoundingClientRect()
    return {
      exists: true,
      role: el.getAttribute('role'),
      ariaLive: el.getAttribute('aria-live'),
      interactive: el.querySelectorAll('button, a, input, select, textarea').length,
      wraps: r.left >= 0 && r.right <= innerWidth && !!text && getComputedStyle(text).overflowWrap === 'anywhere',
    }
  })()`)
  assert.equal(checks.exists, true, `${label}: missing miss warning`)
  assert.equal(checks.role, null, `${label}: warning must not set role="alert"`)
  assert.equal(checks.ariaLive, null, `${label}: warning must not announce repeatedly via aria-live`)
  assert.equal(checks.interactive, 0, `${label}: warning must not add controls`)
  assert.equal(checks.wraps, true, `${label}: warning must wrap within viewport`)
}

function runRenderChecks() {
  const times = makeTimes(Date.parse("2026-12-27T18:00:00.000Z"))
  const savedLabel = formatDeadline({ at: times.deadlineAt, zone: LONG_ZONE })
  const forecastLabel = formatDeadline({ at: times.forecastLateAt, zone: LONG_ZONE })

  // 1. Matching late forecast with supported dependency
  const withDep = questDoc(times, {
    deadlineAlert: {
      rev: 2,
      episode: 1,
      late: true,
      forecastAt: times.forecastLateAt,
      dependencyN: 77,
      warnedAt: times.base,
    },
  })
  const withDepHtml = renderToStaticMarkup(createElement(QuestDeadline, { q: withDep, me: OWNER }))
  assert.ok(withDepHtml.includes("gq-deadline-miss"), "shows miss warning when active, late, matching rev, valid forecastAt")
  assert.ok(withDepHtml.includes(savedLabel), "keeps saved deadline visible")
  assert.ok(withDepHtml.includes(forecastLabel), "shows formatted forecast in saved zone")
  assert.ok(withDepHtml.includes("#77"), "shows dependency quest number when present")
  assert.equal(withDepHtml.includes('role="alert"'), false, "omits role=alert to avoid repeated announcements")
  assert.equal(withDepHtml.includes("aria-live="), false, "omits aria-live to avoid repeated announcements")
  assert.equal(visibleDeadlineMiss(withDep, { canSee: true })?.dependencyN, 77)

  // 2. Late forecast without dependency (unknown cause) and invalid dependency values
  for (const dependencyN of [undefined, 0, -4, Number.NaN, 12.5]) {
    const unknownCause = questDoc(times, {
      deadlineAlert: {
        rev: 2,
        episode: 1,
        late: true,
        forecastAt: times.forecastLateAt,
        dependencyN,
      },
    })
    const html = renderToStaticMarkup(createElement(QuestDeadline, { q: unknownCause, me: OWNER }))
    assert.ok(html.includes("gq-deadline-miss"), "shows late warning even without dependency cause")
    assert.ok(html.includes(forecastLabel), "keeps forecast visible when cause is unknown")
    assert.equal(html.includes("delayed by quest #"), false, `omits invalid/missing dependencyN (${String(dependencyN)})`)
    assert.equal(visibleDeadlineMiss(unknownCause, { canSee: true })?.dependencyN, undefined)
  }

  // 3. Recovery (late: false) hides warning and keeps saved deadline
  const recovered = questDoc(times, {
    deadlineAlert: {
      rev: 2,
      episode: 1,
      late: false,
      forecastAt: times.deadlineAt - 30 * 60_000,
    },
  })
  const recoveredHtml = renderToStaticMarkup(createElement(QuestDeadline, { q: recovered, me: OWNER }))
  assert.equal(recoveredHtml.includes("gq-deadline-miss"), false, "hides warning after recovery")
  assert.ok(recoveredHtml.includes(savedLabel), "keeps saved deadline visible after recovery")

  // 4. Unknown / invalid forecastAt hides warning
  for (const forecastAt of [undefined, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1e16]) {
    const unknownForecast = questDoc(times, {
      deadlineAlert: { rev: 2, episode: 1, late: true, forecastAt, dependencyN: 77 },
    })
    const html = renderToStaticMarkup(createElement(QuestDeadline, { q: unknownForecast, me: OWNER }))
    assert.equal(html.includes("gq-deadline-miss"), false, `hides warning for invalid forecastAt (${String(forecastAt)})`)
    assert.ok(html.includes(savedLabel), "keeps saved deadline visible when forecast is unknown")
  }

  // 5. Revision mismatch (stale alert) hides warning
  for (const rev of [0, 1, 3, Number.NaN]) {
    const stale = questDoc(times, {
      deadlineAlert: { rev, episode: 1, late: true, forecastAt: times.forecastLateAt, dependencyN: 77 },
    })
    const html = renderToStaticMarkup(createElement(QuestDeadline, { q: stale, me: OWNER }))
    assert.equal(html.includes("gq-deadline-miss"), false, `hides stale warning for mismatched rev (${String(rev)})`)
    assert.ok(html.includes(savedLabel), "keeps saved deadline visible on revision mismatch")
  }

  // 6. Missing deadline or invalid saved zone hides warning safely
  const noDeadline = questDoc(times, {
    deadline: null,
    deadlineAlert: { rev: 2, episode: 1, late: true, forecastAt: times.forecastLateAt, dependencyN: 77 },
  })
  assert.equal(renderToStaticMarkup(createElement(QuestDeadline, { q: noDeadline, me: OWNER })).includes("gq-deadline-miss"), false)
  const badZone = questDoc(times, {
    deadline: { at: times.deadlineAt, zone: "Invalid/Zone" },
    deadlineAlert: { rev: 2, episode: 1, late: true, forecastAt: times.forecastLateAt, dependencyN: 77 },
  })
  assert.equal(visibleDeadlineMiss(badZone, { canSee: true }), undefined)

  // 7. Delivered, stopped, locked, and readOnly views keep saved deadline without warning
  for (const props of [
    { q: questDoc(times, { state: "delivered", deadlineAlert: withDep.deadlineAlert }), me: OWNER },
    { q: questDoc(times, { state: "stopped", deadlineAlert: withDep.deadlineAlert }), me: OWNER },
    { q: withDep, me: OWNER, locked: true },
    { q: withDep, me: OWNER, readOnly: true },
  ]) {
    const html = renderToStaticMarkup(createElement(QuestDeadline, props))
    assert.equal(html.includes("gq-deadline-miss"), false, "hides live miss warning on delivered/stopped/locked/readOnly view")
    assert.ok(html.includes(savedLabel), "keeps saved deadline visible on read-only history")
  }

  // 8. Unauthorized views render nothing
  assert.equal(renderToStaticMarkup(createElement(QuestDeadline, { q: withDep, me: MEMBER })), "", "member hidden")
  assert.equal(renderToStaticMarkup(createElement(QuestDeadline, { q: withDep, guest: true })), "", "guest hidden")
  assert.equal(
    renderToStaticMarkup(createElement(QuestDeadline, { q: questDoc(times, { may: ["say"], deadlineAlert: withDep.deadlineAlert }), me: OWNER })),
    "",
    "restricted q.may hidden",
  )

  console.log("Unit assertions passed: visibleDeadlineMiss + QuestDeadline SSR (late/dep/unknown/recovery/mismatch/history/auth).")
}

const savedShots: string[] = []

if (mode === "after") {
  runRenderChecks()
}

if (!findChromium()) {
  console.log("Unproven: Deadline alert browser fixture at 360, 390 and 1440px (Chromium unavailable).")
  process.exit(0)
}

for (const [width, height] of VIEWPORTS) {
  const touch = width < 500
  const times = makeTimes()
  const lateWithDep: QuestDeadlineAlert = {
    rev: 2,
    episode: 1,
    late: true,
    forecastAt: times.forecastLateAt,
    dependencyN: 77,
    warnedAt: times.base - 60_000,
  }
  const lateNoDep: QuestDeadlineAlert = {
    rev: 2,
    episode: 1,
    late: true,
    forecastAt: times.forecastLaterAt,
    warnedAt: times.base - 30_000,
  }
  const recoveredAlert: QuestDeadlineAlert = {
    rev: 2,
    episode: 1,
    late: false,
    forecastAt: times.deadlineAt - 20 * 60_000,
  }

  const app = await startIchor({
    beforeStart(home) {
      // Keep live store updates, but don't let the forecast watcher replace scripted alerts.
      writeFileSync(join(home, "automation-paused"), "")
    },
  })
  try {
    seedFixture(app, times, mode === "after" ? lateWithDep : undefined)
    await withPage({ viewport: { width, height, touch, mobile: touch } }, async page => {
      await app.signIn(page, `w/${project.id}/quest/${QUEST_ID}`)
      await page.waitFor(`!!document.querySelector('[data-quest="${QUEST_ID}"] .gq-deadline')`)
      await assertNoOverflow(page, `${mode} ${width}px initial`)

      if (mode === "before") {
        const path = join(shotDir, `before-${width}-quest.png`)
        await page.shot(path)
        savedShots.push(path)
        console.log(`Baseline captured (${width}px): ${path}`)
        return
      }

      // 1. Late forecast with supported dependency (editor collapsed).
      await page.waitFor(`!!document.querySelector('${MISS_SEL}')`)
      await assertMissCleanliness(page, `${width}px late-with-dep`)
      const depText = await page.eval<string>(`document.querySelector('${MISS_SEL}').textContent`)
      const lateFmt = formatDeadline({ at: times.forecastLateAt, zone: LONG_ZONE })
      assert.ok(depText.includes(lateFmt), `${width}px missing formatted forecast`)
      assert.ok(depText.includes("#77"), `${width}px missing dependency #77`)
      await assertNoOverflow(page, `${width}px late-with-dep`)
      const depShot = join(shotDir, `after-${width}-late-with-dep.png`)
      await page.shot(depShot)
      savedShots.push(depShot)

      // 2. Unknown cause (no dependencyN) updates warning without inventing a quest number.
      app.ts.seed("quest", questDoc(times, { deadlineAlert: lateNoDep }))
      const laterFmt = formatDeadline({ at: times.forecastLaterAt, zone: LONG_ZONE })
      await page.waitFor(`document.querySelector('${MISS_SEL}')?.textContent.includes(${JSON.stringify(laterFmt)})`)
      await assertMissCleanliness(page, `${width}px late-no-dep`)
      const noDepText = await page.eval<string>(`document.querySelector('${MISS_SEL}').textContent`)
      assert.equal(noDepText.includes("delayed by quest #"), false, `${width}px must omit quest number when dependencyN is absent`)
      await assertNoOverflow(page, `${width}px late-no-dep`)
      const noDepShot = join(shotDir, `after-${width}-late-no-dep.png`)
      await page.shot(noDepShot)
      savedShots.push(noDepShot)

      // 3. Revision mismatch hides warning while saved deadline stays visible.
      app.ts.seed("quest", questDoc(times, { deadlineAlert: { ...lateWithDep, rev: 1 } }))
      await page.waitFor(`!document.querySelector('${MISS_SEL}') && !!document.querySelector('.gq-deadline[data-deadline]')`)

      // 4. Unknown forecast hides warning while saved deadline stays visible.
      app.ts.seed("quest", questDoc(times, { deadlineAlert: lateWithDep }))
      await page.waitFor(`!!document.querySelector('${MISS_SEL}')`)
      app.ts.seed("quest", questDoc(times, { deadlineAlert: { rev: 2, episode: 2, late: true } }))
      await page.waitFor(`!document.querySelector('${MISS_SEL}') && !!document.querySelector('.gq-deadline[data-deadline]')`)

      // 5. Recovery hides warning while saved deadline stays visible.
      app.ts.seed("quest", questDoc(times, { deadlineAlert: lateWithDep }))
      await page.waitFor(`!!document.querySelector('${MISS_SEL}')`)
      app.ts.seed("quest", questDoc(times, { deadlineAlert: recoveredAlert }))
      await page.waitFor(`!document.querySelector('${MISS_SEL}') && !!document.querySelector('.gq-deadline[data-deadline]')`)
      await assertNoOverflow(page, `${width}px recovered`)
      const recoveredShot = join(shotDir, `after-${width}-recovered.png`)
      await page.shot(recoveredShot)
      savedShots.push(recoveredShot)

      // 6. Open unsaved draft survives live deadlineAlert updates without focus loss or conflict.
      await openEditor(page, touch)
      await setInput(page, DRAFT_TEXT)
      await page.eval(`document.querySelector('${INPUT_SEL}').focus()`)
      await page.waitFor(`document.querySelector('${INPUT_SEL}')?.value === ${JSON.stringify(DRAFT_TEXT)}`)

      app.ts.seed("quest", questDoc(times, { deadlineAlert: lateWithDep }))
      await page.waitFor(`!!document.querySelector('${MISS_SEL}') && document.querySelector('${MISS_SEL}').textContent.includes('#77')`)
      const draftDuringLate = await page.eval<{ value: string; focused: boolean; conflict: boolean }>(`({
        value: document.querySelector('${INPUT_SEL}')?.value ?? "",
        focused: document.activeElement === document.querySelector('${INPUT_SEL}'),
        conflict: !!document.querySelector('[data-deadline-conflict]'),
      })`)
      assert.equal(draftDuringLate.value, DRAFT_TEXT, `${width}px open draft must survive late alert update`)
      assert.equal(draftDuringLate.focused, true, `${width}px input focus must survive late alert update`)
      assert.equal(draftDuringLate.conflict, false, `${width}px alert update must not trigger revision conflict`)
      await assertNoOverflow(page, `${width}px open-draft`)
      const draftShot = join(shotDir, `after-${width}-open-draft.png`)
      await page.shot(draftShot)
      savedShots.push(draftShot)

      app.ts.seed("quest", questDoc(times, { deadlineAlert: recoveredAlert }))
      await page.waitFor(`!document.querySelector('${MISS_SEL}')`)
      assert.equal(await page.eval<string>(`document.querySelector('${INPUT_SEL}')?.value ?? ""`), DRAFT_TEXT, `${width}px draft must survive recovery`)
      await page.press("Escape")
      await page.waitFor(`!document.querySelector('${SHEET_SEL}') && document.activeElement === document.querySelector('${TRIGGER_SEL}')`)

      // 7. Delivered quest keeps saved deadline visible without live warning or edit control.
      await page.goto(`${app.url}/#w/${project.id}/quest/${DONE_QUEST_ID}`)
      await page.waitFor(`!!document.querySelector('[data-quest="${DONE_QUEST_ID}"] .gq-deadline[data-readonly]')`)
      assert.equal(await page.eval<boolean>(`!!document.querySelector('${MISS_SEL}')`), false, `${width}px delivered quest must hide warning`)
      assert.equal(await page.eval<boolean>(`!!document.querySelector('${TRIGGER_SEL}')`), false, `${width}px delivered quest must stay read-only`)

      console.log(`${width}px deadline alert UI assertions passed (dep, unknown cause, mismatch, unknown forecast, recovery, open draft, history).`)
    })
  } finally {
    await app.close()
  }
}

console.log(`Screenshots (${mode}):\n${savedShots.map(s => `  ${s}`).join("\n")}`)
