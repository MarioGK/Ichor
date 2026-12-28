/**
 * Isolated browser fixture for the local quest deadline editor (Quest 125, Task 3).
 *
 * Modes:
 *   bun deploy/tests/quest-deadline-ui.ts --capture=before   # Baseline capture without requiring .gq-deadline
 *   bun deploy/tests/quest-deadline-ui.ts --capture=after    # Full assertions + after captures (default)
 */
import assert from "node:assert/strict"
import { mkdirSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { project } from "../made-up.ts"
import { findChromium, startIchor, withPage, type Page } from "../page-kit.ts"

const captureArg = process.argv.find(a => a.startsWith("--capture="))?.slice(10)
if (captureArg && captureArg !== "before" && captureArg !== "after") {
  throw new Error("Use --capture=before or --capture=after")
}
const mode: "before" | "after" = captureArg === "before" ? "before" : "after"

const shotDir = process.env.ICHOR_DEADLINE_SHOTS || join(homedir(), "ichor", "shots", "quest-deadline")
mkdirSync(shotDir, { recursive: true })

const QUEST_ID = "q-deadline-ui"
const DONE_QUEST_ID = "q-deadline-done"
const ARCHIVED_PROJECT_ID = "p-deadline-archived"
const ARCHIVED_QUEST_ID = "q-deadline-archived"
const UNRELATED_DRAFT_KEY = `text quest ${QUEST_ID}`
const UNRELATED_DRAFT_VAL = "Keep this unrelated quest note intact."

const VIEWPORTS = [
  [360, 740],
  [390, 844],
  [1440, 900],
] as const

const TRIGGER_SEL = ".gq-deadline-trigger"
const SHEET_SEL = '.gk-sheet[role="dialog"]'
const INPUT_SEL = '.gq-deadline-input[name="deadline"]'

function seedFixture(app: Awaited<ReturnType<typeof startIchor>>) {
  const now = Date.now()
  app.ts.seed("project", {
    ...project,
    id: project.id,
    name: "Atlas",
  })
  app.ts.seed("quest", {
    id: QUEST_ID,
    n: 42,
    project: project.id,
    title: "Ship local quest deadline editor",
    goal: "Let the owner set a local deadline such as Friday by 4 pm with an exact resolved preview.",
    state: "working",
    at: now - 30 * 60_000,
    round: 1,
    priority: "high",
    priorityReason: "Needed before weekly release review.",
  })
  app.ts.seed("quest", {
    id: DONE_QUEST_ID,
    n: 43,
    project: project.id,
    title: "Delivered quest with saved deadline",
    goal: "Completed history remains readable without editing controls.",
    built: "Delivered cleanly.",
    state: "delivered",
    at: now - 120 * 60_000,
    ended: now - 20 * 60_000,
    round: 1,
    deadline: { at: now + 24 * 60 * 60_000, zone: "UTC" },
    deadlineRev: 2,
  })
  app.ts.seed("project", {
    ...project,
    id: ARCHIVED_PROJECT_ID,
    name: "Archive",
    archived: now - 60 * 60_000,
  })
  app.ts.seed("quest", {
    id: ARCHIVED_QUEST_ID,
    n: 7,
    project: ARCHIVED_PROJECT_ID,
    title: "Archived quest with saved deadline",
    goal: "Archived workspace quest keeps deadline readable only.",
    state: "paused",
    at: now - 180 * 60_000,
    round: 1,
    deadline: { at: now + 48 * 60 * 60_000, zone: "America/Chicago" },
    deadlineRev: 1,
  })
}

async function openEditor(page: Page, touch: boolean) {
  // Escape can restore focus while the previous press still scales the button.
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

async function runSaveUnitChecks() {
  assert.ok(await Bun.file(new URL("../../src/web/game/quest/deadline-save.ts", import.meta.url)).exists(),
    "The quest editor needs a save controller to confirm deadline changes and reject stale edits")
  const { questDeadlineSave, sameDeadline } = await import("../../src/web/game/quest/deadline-save.ts")
  assert.equal(sameDeadline(undefined, undefined), true)
  assert.equal(sameDeadline({ at: 1000, zone: "UTC" }, { at: 1000, zone: "UTC" }), true)
  assert.equal(sameDeadline({ at: 1000, zone: "UTC" }, { at: 1000, zone: "America/Chicago" }), false)

  let confirmed = 0
  let sentCount = 0
  let resolveSend!: (a: { ok: true } | { ok: false; why: string }) => void
  let expireWait: (() => void) | undefined

  const ctrl = questDeadlineSave(
    "q1",
    undefined,
    0,
    true,
    () => {},
    () => { confirmed++ },
    (name, payload) => {
      assert.equal(name, "quest.deadline")
      assert.deepEqual(payload, { id: "q1", expectedRev: 0, deadline: { at: 2000, zone: "UTC" } })
      sentCount++
      return new Promise(res => { resolveSend = res })
    },
    fn => { expireWait = fn; return () => { expireWait = undefined } },
  )

  // Delayed ack + live confirmation
  assert.equal(ctrl.submit(0, { at: 2000, zone: "UTC" }), true)
  assert.equal(ctrl.submit(0, { at: 2000, zone: "UTC" }), false, "blocks duplicate submit while pending")
  resolveSend({ ok: true })
  await Promise.resolve()
  assert.equal(typeof expireWait, "function", "acknowledgement starts the live confirmation wait")
  assert.equal(confirmed, 0, "waits for live state confirmation before clearing draft")
  ctrl.sync("q1", { at: 2000, zone: "UTC" }, 1, true)
  assert.equal(confirmed, 1, "confirms when live quest revision arrives")
  assert.equal(expireWait, undefined, "cancels confirmation timer on live confirm")
  assert.equal(sentCount, 1, "never retries silently")

  // Offline rejection preserves draft without sending
  ctrl.sync("q1", { at: 2000, zone: "UTC" }, 1, false)
  assert.equal(ctrl.submit(1, null), false)
  assert.match(ctrl.snapshot().error ?? "", /No connection/i)
  assert.equal(sentCount, 1)

  // Stale revision conflict blocked before sending
  ctrl.sync("q1", { at: 3000, zone: "America/Chicago" }, 2, true)
  assert.equal(ctrl.submit(1, null), false)
  assert.equal(ctrl.snapshot().conflict, true)
  ctrl.dispose()

  // Role visibility checks (owner only; hidden for guest, member, and restricted q.may)
  const { createElement } = await import("react")
  const { renderToStaticMarkup } = await import("react-dom/server")
  const { QuestDeadline } = await import("../../src/web/game/quest/deadline.tsx")
  const baseQuest = {
    id: QUEST_ID, n: 42, project: project.id, title: "Test", goal: "Goal",
    state: "working" as const, at: Date.now() - 60_000, round: 1,
    deadline: { at: Date.now() + 86_400_000, zone: "UTC" }, deadlineRev: 1,
  }
  const ownerHtml = renderToStaticMarkup(createElement(QuestDeadline, {
    q: baseQuest, me: { id: "u-owner", name: "Owner", role: "owner", email: "o@example.invalid", at: 1 },
  }))
  assert.ok(ownerHtml.includes("gq-deadline"), "global owner sees deadline control")
  const memberHtml = renderToStaticMarkup(createElement(QuestDeadline, {
    q: baseQuest, me: { id: "u-mem", name: "Member", role: "member", email: "m@example.invalid", at: 1 },
  }))
  assert.equal(memberHtml, "", "member must not see deadline control")
  const guestHtml = renderToStaticMarkup(createElement(QuestDeadline, { q: baseQuest, guest: true }))
  assert.equal(guestHtml, "", "guest must not see deadline control")
  const restrictedHtml = renderToStaticMarkup(createElement(QuestDeadline, {
    q: { ...baseQuest, may: ["say"] },
    me: { id: "u-owner", name: "Owner", role: "owner", email: "o@example.invalid", at: 1 },
  }))
  assert.equal(restrictedHtml, "", "restricted q.may record must not expose deadline control")

  console.log("Unit assertions passed: questDeadlineSave + role visibility (owner/member/guest/restricted).")
}

const savedShots: string[] = []

if (!findChromium()) {
  if (mode === "after") {
    await runSaveUnitChecks()
  }
  console.log(`Unproven: Quest deadline browser fixture at 360, 390 and 1440px (Chromium unavailable).`)
  process.exit(0)
}

if (mode === "after") {
  await runSaveUnitChecks()
}

for (const [width, height] of VIEWPORTS) {
  const touch = width < 500
  const app = await startIchor()
  try {
    seedFixture(app)
    await withPage({ viewport: { width, height, touch, mobile: touch } }, async page => {
      await app.signIn(page, `w/${project.id}/quest/${QUEST_ID}`)
      await page.waitFor(`!!document.querySelector('[data-quest="${QUEST_ID}"]')`)
      await assertNoOverflow(page, `${mode} ${width}px initial`)

      if (mode === "before") {
        const path = join(shotDir, `before-${width}-quest.png`)
        await page.shot(path)
        savedShots.push(path)
        console.log(`Baseline captured (${width}px): ${path}`)
        return
      }

      // 1. Seed unrelated draft and capture original after view.
      await page.eval(`localStorage.setItem(${JSON.stringify(UNRELATED_DRAFT_KEY)}, ${JSON.stringify(UNRELATED_DRAFT_VAL)})`)
      await page.waitFor(`!!document.querySelector('.gq-deadline') && !!document.querySelector('${TRIGGER_SEL}')`)
      const originalShot = join(shotDir, `after-${width}-original.png`)
      await page.shot(originalShot)
      savedShots.push(originalShot)

      // 2. Open editor via touch or keyboard, check focus, sizes, Escape restore.
      await openEditor(page, touch)
      const fieldChecks = await page.eval<{ fontSize: number; height: number; inside: boolean }>(`(() => {
        const input = document.querySelector('${INPUT_SEL}')
        const sheet = document.querySelector('${SHEET_SEL}')
        const r = input.getBoundingClientRect()
        return {
          fontSize: parseFloat(getComputedStyle(input).fontSize),
          height: r.height,
          inside: sheet.contains(document.activeElement),
        }
      })()`)
      assert.ok(fieldChecks.fontSize >= 16, `${width}px input font-size ${fieldChecks.fontSize}px < 16px`)
      assert.ok(fieldChecks.height >= 44, `${width}px input height ${fieldChecks.height}px < 44px`)
      assert.ok(fieldChecks.inside, `${width}px focus should move inside dialog Sheet`)
      await assertNoOverflow(page, `${width}px open editor`)

      await page.press("Escape")
      await page.waitFor(`!document.querySelector('${SHEET_SEL}') && document.activeElement === document.querySelector('${TRIGGER_SEL}')`)

      // 3. Invalid input feedback disables Save.
      await openEditor(page, touch)
      await setInput(page, "not a valid deadline time")
      await page.waitFor(`!!document.querySelector('${SHEET_SEL} [role="alert"]')`)
      const saveDisabledInvalid = await page.eval<boolean>(`
        [...document.querySelectorAll('${SHEET_SEL} button')].find(b => b.textContent.trim() === 'Save deadline')?.disabled ?? false
      `)
      assert.equal(saveDisabledInvalid, true, `${width}px Save must be disabled on invalid deadline`)
      const invalidShot = join(shotDir, `after-${width}-invalid.png`)
      await page.shot(invalidShot)
      savedShots.push(invalidShot)

      // 4. Relative input ("Friday by 4 pm") shows exact resolved preview and enables Save.
      await setInput(page, "Friday by 4 pm")
      await page.waitFor(`!!document.querySelector('[data-deadline-preview]')`)
      const previewInfo = await page.eval<{ text: string; zone: string; browserZone: string }>(`(() => {
        const box = document.querySelector('[data-deadline-preview]')
        return {
          text: box?.textContent ?? "",
          zone: box?.querySelector('.gq-deadline-preview-zone')?.textContent?.trim() ?? "",
          browserZone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
        }
      })()`)
      assert.ok(previewInfo.text.trim().length > 0, `${width}px resolved preview must not be empty`)
      assert.equal(previewInfo.zone, previewInfo.browserZone, `${width}px new deadline must use browser IANA zone`)
      await assertNoOverflow(page, `${width}px editor with preview`)
      const previewShot = join(shotDir, `after-${width}-editor-preview.png`)
      await page.shot(previewShot)
      savedShots.push(previewShot)

      // 5. Offline failure preserves dirty draft.
      await page.setNetwork("offline")
      await page.eval(`window.dispatchEvent(new Event("offline"))`)
      await page.waitFor(`!!document.querySelector('.gq-deadline-offline')`)
      await page.eval(`(() => {
        const btn = [...document.querySelectorAll('${SHEET_SEL} button')].find(b => b.textContent.trim() === 'Save deadline')
        btn?.click()
      })()`)
      await page.waitFor(`document.querySelector('${INPUT_SEL}')?.value === 'Friday by 4 pm'`)
      await page.setNetwork("online")
      await page.eval(`window.dispatchEvent(new Event("online"))`)
      await page.waitFor(`!document.querySelector('.gq-deadline-offline')`)
      await page.waitFor(`document.querySelector('${INPUT_SEL}')?.value === 'Friday by 4 pm'`)

      // 6. Save deadline for real & verify persisted display across reload.
      await page.eval(`(() => {
        const orig = WebSocket.prototype.send
        window.__deadlineOrders = []
        WebSocket.prototype.send = function(data) {
          try {
            const parsed = JSON.parse(data)
            if (parsed.order === "quest.deadline") window.__deadlineOrders.push(parsed)
          } catch {}
          return orig.call(this, data)
        }
        const btn = [...document.querySelectorAll('${SHEET_SEL} button')].find(b => b.textContent.trim() === 'Save deadline')
        btn?.click()
      })()`)
      await page.waitFor(`!document.querySelector('${SHEET_SEL}') && !!document.querySelector('.gq-deadline[data-deadline]')`)
      const savedPayload = await page.eval<any[]>(`window.__deadlineOrders`)
      assert.ok(savedPayload.length >= 1, `${width}px expected quest.deadline order`)
      assert.equal(savedPayload[0].id, QUEST_ID)
      assert.equal(savedPayload[0].expectedRev, 0)
      assert.equal(typeof savedPayload[0].deadline?.at, "number")
      assert.equal(savedPayload[0].deadline?.zone, previewInfo.browserZone)
      const savedShot = join(shotDir, `after-${width}-saved.png`)
      await page.shot(savedShot)
      savedShots.push(savedShot)

      await page.reload()
      await page.waitFor(`!!document.querySelector('.gq-deadline[data-deadline]')`)
      const unrelatedAfterReload = await page.eval<string | null>(`localStorage.getItem(${JSON.stringify(UNRELATED_DRAFT_KEY)})`)
      assert.equal(unrelatedAfterReload, UNRELATED_DRAFT_VAL, `${width}px unrelated draft must stay intact`)

      // 7. Edit preserving saved zone + conflict recovery on stale revision.
      app.ts.seed("quest", {
        id: QUEST_ID,
        n: 42,
        project: project.id,
        title: "Ship local quest deadline editor",
        goal: "Let the owner set a local deadline such as Friday by 4 pm with an exact resolved preview.",
        state: "working",
        at: Date.now() - 30 * 60_000,
        round: 1,
        deadline: { at: Date.now() + 72 * 60 * 60_000, zone: "America/Chicago" },
        deadlineRev: 2,
      })
      await page.waitFor(`document.querySelector('.gq-deadline')?.dataset.deadlineZone === 'America/Chicago'`)
      await openEditor(page, touch)
      const edit = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10) + " 16:00"
      await setInput(page, edit)
      await page.waitFor(`document.querySelector('[data-deadline-preview] .gq-deadline-preview-zone')?.textContent?.trim() === 'America/Chicago'`)

      // Bump revision on server while editor is open -> conflict notice shown, dirty text kept.
      app.ts.seed("quest", {
        id: QUEST_ID,
        n: 42,
        project: project.id,
        title: "Ship local quest deadline editor",
        goal: "Let the owner set a local deadline such as Friday by 4 pm with an exact resolved preview.",
        state: "working",
        at: Date.now() - 30 * 60_000,
        round: 1,
        deadline: { at: Date.now() + 96 * 60 * 60_000, zone: "America/Chicago" },
        deadlineRev: 3,
      })
      await page.waitFor(`!!document.querySelector('[data-deadline-conflict]')`)
      assert.equal(await page.eval<string>(`document.querySelector('${INPUT_SEL}').value`), edit)
      await page.eval(`(() => {
        const btn = [...document.querySelectorAll('[data-deadline-conflict] button')].find(b => b.textContent.trim() === 'Review latest')
        btn?.click()
      })()`)
      await page.waitFor(`!document.querySelector('[data-deadline-conflict]')`)
      await page.eval(`(() => {
        const btn = [...document.querySelectorAll('${SHEET_SEL} button')].find(b => b.textContent.trim() === 'Save deadline')
        btn?.click()
      })()`)
      await page.waitFor(`!document.querySelector('${SHEET_SEL}') && document.querySelector('.gq-deadline')?.dataset.deadlineZone === 'America/Chicago'`)

      // 8. Clear deadline explicitly (two-tap danger confirmation).
      await openEditor(page, touch)
      await page.eval(`(() => {
        const btn = [...document.querySelectorAll('${SHEET_SEL} button')].find(b => b.textContent.trim() === 'Clear deadline')
        btn?.click()
      })()`)
      await page.waitFor(`[...document.querySelectorAll('${SHEET_SEL} button')].some(b => b.textContent.trim() === 'Confirm clear')`)
      await page.eval(`(() => {
        const btn = [...document.querySelectorAll('${SHEET_SEL} button')].find(b => b.textContent.trim() === 'Confirm clear')
        btn?.click()
      })()`)
      await page.waitFor(`!document.querySelector('${SHEET_SEL}') && !document.querySelector('.gq-deadline[data-deadline]')`)

      // 9. Delivered & archived history stay readable without edit controls.
      await page.goto(`${app.url}/#w/${project.id}/quest/${DONE_QUEST_ID}`)
      await page.waitFor(`!!document.querySelector('[data-quest="${DONE_QUEST_ID}"] .gq-deadline[data-readonly]')`)
      assert.equal(await page.eval<boolean>(`!!document.querySelector('${TRIGGER_SEL}')`), false, `${width}px delivered quest must be read-only`)

      await page.goto(`${app.url}/#w/${ARCHIVED_PROJECT_ID}/quest/${ARCHIVED_QUEST_ID}`)
      await page.waitFor(`!!document.querySelector('[data-quest="${ARCHIVED_QUEST_ID}"] .gq-deadline[data-readonly]')`)
      assert.equal(await page.eval<boolean>(`!!document.querySelector('${TRIGGER_SEL}')`), false, `${width}px archived quest must be read-only`)

      console.log(`${width}px deadline UI assertions passed (preview, invalid, save, reload, zone edit, conflict, clear, read-only).`)
    })
  } finally {
    await app.close()
  }
}

console.log(`Screenshots (${mode}):\n${savedShots.map(s => `  ${s}`).join("\n")}`)
