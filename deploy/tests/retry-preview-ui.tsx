/** Regression & screenshot checks for the dark retry preview dialog across 360, 390, and 1440 px. */
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import type { RetryPreview } from "../../src/web/game/retry-preview.tsx"
import { findChromium, serveModule, withPage, type Page } from "../page-kit.ts"

// The before checkout has the real Help form but no preview module. Exercise its first send too.
const REPO = resolve(import.meta.dir, "../..")
const previewPath = resolve(REPO, "src/web/game/retry-preview.tsx")
const hasPreview = existsSync(previewPath)

if (hasPreview) {
  const { formatRetryCost, parseRetryPreview } = await import("../../src/web/game/retry-preview.tsx")
  const parsed = parseRetryPreview(JSON.stringify({
    kept: ["Schema migration"],
    repeat: ["Verify login flow"],
    protected: ["Owner branch main"],
    extraUsd: 0.42,
    confirmation: "tok-1",
  }))
  assert.deepEqual(parsed.kept, ["Schema migration"])
  assert.deepEqual(parsed.repeat, ["Verify login flow"])
  assert.deepEqual(parsed.protected, ["Owner branch main"])
  assert.equal(parsed.extraUsd, 0.42)
  assert.equal(parsed.confirmation, "tok-1")

  assert.equal(parseRetryPreview(JSON.stringify({ ...parsed, extraUsd: null })).extraUsd, null)
  assert.equal(parseRetryPreview(JSON.stringify({ ...parsed, extraUsd: 0 })).extraUsd, 0)

  for (const bad of [
    undefined,
    "",
    "not json",
    "[]",
    "null",
    JSON.stringify({ ...parsed, kept: [1] }),
    JSON.stringify({ ...parsed, repeat: "x" }),
    JSON.stringify({ ...parsed, protected: null }),
    JSON.stringify({ ...parsed, extraUsd: -1 }),
    JSON.stringify({ ...parsed, extraUsd: "0" }),
    JSON.stringify({ ...parsed, confirmation: "" }),
  ]) {
    assert.throws(() => parseRetryPreview(bad))
  }

  const unknownCost = formatRetryCost(null)
  const zeroCost = formatRetryCost(0)
  const smallCost = formatRetryCost(0.0025)
  const dollars = formatRetryCost(0.42)

  assert.equal(unknownCost.unknown, true)
  assert.equal(unknownCost.text, "Unknown")
  assert.match(unknownCost.accessible, /unknown/i)

  assert.equal(zeroCost.unknown, false)
  assert.equal(zeroCost.text, "$0")
  assert.match(zeroCost.accessible, /\$0/)

  assert.notEqual(unknownCost.text, zeroCost.text)
  assert.notEqual(unknownCost.accessible, zeroCost.accessible)
  assert.notEqual(unknownCost.note, zeroCost.note)
  assert.equal(smallCost.text, "$0.0025")
  assert.equal(dollars.text, "$0.42")
  console.log("Unit checks passed: parseRetryPreview and formatRetryCost.")
}

const chromium = findChromium()
if (!chromium) {
  assert.ok(hasPreview, "Try again requires a preview before confirmation")
  console.log("Retry preview UI test skipped (Chromium unavailable).")
  process.exit(0)
}

const SHOTS = process.env.SHOTS

const LONG_MIXED_UNKNOWN: RetryPreview = {
  repeat: [
    "Rebuild src/web/game/authentication/session-token-refresh-interceptor-with-very-long-module-name.tsx",
    "Re-run integration check for WebKit mobile Safari touch keyboard viewport resizing",
  ],
  kept: [
    "Database schema migration 0042_add_durable_retry_preview_audit_table (passed)",
    "Shared UI tokens and dark contrast verification across all stylesheets (passed)",
    "API handler request validation and permission scoping for project members (passed)",
    "Offline recovery stylesheet embedding check inside service worker source (passed)",
    "Command search route indexing and deep link resolution for nested quests (passed)",
    "Long-running telemetry aggregation worker for multi-server cost accounting (passed)",
    "Legacy quest confirmation backwards-compatibility check for older clients (passed)",
  ],
  protected: [
    "Published release branch origin/main and existing owner commits",
    "Unrelated delivered quest #114 artifacts and attached proof screenshots",
    "Owner draft notes and open questions in other workspaces",
  ],
  extraUsd: null,
  confirmation: "rev-unknown-1",
}

const ZERO_COST_PREVIEW: RetryPreview = {
  repeat: ["Re-check existing branch merge status without starting a new builder"],
  kept: ["All 4 implementation tasks passed checks and Angel review"],
  protected: ["Owner branch origin/main and delivered history"],
  extraUsd: 0,
  confirmation: "rev-zero-2",
}

const CONFIRM_PREVIEW: RetryPreview = {
  repeat: ["Re-run auth token refresh test suite on gamma"],
  kept: ["UI layout and CSS token changes (passed)"],
  protected: ["Existing branch commits and open Inbox drafts"],
  extraUsd: 0.42,
  confirmation: "rev-confirm-3",
}

const entrySource = `
import ${JSON.stringify(resolve(REPO, "src/web/style.css"))}
import ${JSON.stringify(resolve(REPO, "src/web/icons.css"))}
import ${JSON.stringify(resolve(REPO, "src/web/game/kit.css"))}
import React from "react"
import { createRoot } from "react-dom/client"
import { HelpAnswer } from ${JSON.stringify(resolve(REPO, "src/web/game/help-answer.tsx"))}
import { InboxDecision } from ${JSON.stringify(resolve(REPO, "src/web/game/inbox-decision.tsx"))}
${hasPreview ? `import { RetryPreviewLazyHost as RetryPreviewHost } from ${JSON.stringify(resolve(REPO, "src/web/game/retry-preview-host.tsx"))}` : ""}
import { TipAnnouncer, ToastStack } from ${JSON.stringify(resolve(REPO, "src/web/game/kit.tsx"))}
import { change, order, useLiveSlice } from ${JSON.stringify(resolve(REPO, "src/web/live.ts"))}
import { reviewed } from ${JSON.stringify(resolve(REPO, "src/quest-confirmation.ts"))}

const now = Date.now()
const owner = { id: "u-owner", name: "Owner", email: "owner@example.invalid", role: "owner", at: now - 1000 }
const project = {
  id: "p1", name: "Atlas Workspace With A Long Name", url: "https://example.invalid/repo.git",
  branch: "main", rule: "any", servers: ["gamma"], push: "alone",
  models: { god: "a/b", leader: "a/b", party: "a/b", judge: "a/b", helper: "a/b" },
}
const helpQuest = {
  id: "help-q", n: 119, project: "p1", round: 2, state: "stuck", at: now - 50_000,
  title: "Add accessible dark retry preview before restarting a stuck quest with long step names",
  goal: "Show kept work, repeated steps, protected work, and cost before retrying.",
  why: "The auth token refresh check failed after timeout.",
  help: {
    state: "asked", n: 1, total: 1,
    reasons: [{ key: "timeout", tries: 1 }],
    question: "Retry?",
    case: { step: "check", line: "Auth token refresh check timed out on gamma." },
  },
}
const stuckQuest = {
  id: "stuck-q", n: 204, project: "p1", round: 1, state: "stuck", at: now - 30_000,
  title: "Repair mobile drawer focus restoration after closing nested menus",
  goal: "Keep focus stable on touch devices.",
  why: "Focus jumped to body when closing the drawer.",
}
const stuckNeed = {
  key: "stuck:stuck-q", kind: "stuck", at: now - 25_000, project: "p1", quest: "stuck-q",
  title: stuckQuest.title, body: stuckQuest.why, url: "/#w/p1/quest/stuck-q",
  answers: [{ label: "Try again", do: "again" }],
}

window.__fixture = {
  hello(id = owner.id) {
    const viewer = { ...owner, id }
    window.__ws.receive({
      hello: "1", mark: "m1", me: viewer,
      docs: { user: [viewer], project: [project], quest: [helpQuest, stuckQuest] },
    })
  },
  updateQuest(id, patch) {
    const base = id === "help-q" ? helpQuest : stuckQuest
    window.__ws.receive({ kind: "quest", doc: { ...base, ...patch } })
  },
  switchDuringLoad() {
    change("quest", { id: stuckQuest.id, what: "again" }).then(result => { window.__queuedResult = result })
    this.hello("other")
  },
  drop() {
    window.__ws.drop()
  },
}

function App() {
  const live = useLiveSlice(s => ({ state: s.state, quest: s.quest, project: s.project, viewer: s.me?.id }))
  const hq = live.quest.find(q => q.id === "help-q")
  const sq = live.quest.find(q => q.id === "stuck-q")
  const proj = live.project.find(p => p.id === "p1")
  return (
    <main data-viewer={live.viewer} style={{ padding: "var(--space-4)", display: "grid", gap: "var(--space-4)", maxWidth: 680, margin: "0 auto" }}>
      {hq && <section data-surface="help"><HelpAnswer quest={hq} /></section>}
      {sq && proj && (
        <section data-surface="inbox">
          <InboxDecision
            need={stuckNeed}
            draftKey="inbox:stuck-q"
            quest={sq}
            project={proj}
            since="2m ago"
            connected={live.state === "open"}
            act={(id, what, text) => {
              const q = live.quest.find(item => item.id === id)
              return !!q && order("quest", { id, what, text, ...reviewed(q, proj) })
            }}
          />
        </section>
      )}
      ${hasPreview ? "<RetryPreviewHost />" : ""}
      <TipAnnouncer />
      <ToastStack />
    </main>
  )
}

createRoot(document.getElementById("app")!).render(<App />)
`

type SentOrder = { order: string; id?: string; what?: string; ticket?: string; ack?: string; confirmation?: string; helpWake?: number; helpQuestion?: string }

const work = mkdtempSync(join(tmpdir(), "ichor-retry-preview-ui-"))
const entry = join(work, "entry.tsx")
writeFileSync(entry, entrySource)
if (SHOTS) mkdirSync(SHOTS, { recursive: true })

const server = await serveModule({ entry, title: "Retry Preview UI Test", bodyHtml: '<div id="app"></div>' })

async function installFakeSocket(page: Page) {
  await page.cdp("Page.addScriptToEvaluateOnNewDocument", {
    source: `
      class FakeWebSocket {
        static OPEN = 1
        static CLOSED = 3
        readyState = 1
        onopen = null
        onclose = null
        onmessage = null
        onerror = null
        sent = []
        constructor(url) {
          this.url = url
          window.__ws = this
        }
        send(raw) {
          const msg = JSON.parse(raw)
          if (msg.type === "repair-answer") return
          this.sent.push(msg)
        }
        receive(obj) {
          this.onmessage?.({ data: JSON.stringify(obj) })
        }
        drop() {
          this.readyState = 3
          this.onclose?.({})
        }
        close() {
          this.readyState = 3
        }
      }
      Object.defineProperty(window, "WebSocket", { configurable: true, writable: true, value: FakeWebSocket })
    `,
  })
}

async function getSent(page: Page): Promise<SentOrder[]> {
  return page.eval<SentOrder[]>(`window.__ws.sent`)
}

async function replyPreview(page: Page, ticket: string, payload: RetryPreview | string) {
  const output = typeof payload === "string" ? payload : JSON.stringify(payload)
  await page.eval(`window.__ws.receive(${JSON.stringify({ retryPreview: { ticket, output } })})`)
}

async function assertNoOverflowAndTapTargets(page: Page, label: string) {
  const info = await page.eval<{ overflow: boolean; small: string[] }>(`(() => {
    const overflow = document.documentElement.scrollWidth > window.innerWidth
    const dialog = document.querySelector('[role="dialog"]')
    const small = []
    if (dialog) {
      for (const btn of dialog.querySelectorAll('button')) {
        const r = btn.getBoundingClientRect()
        if (r.width > 0 && r.height > 0 && (r.height < 44 || r.width < 44)) {
          small.push(btn.textContent?.trim() + ':' + Math.round(r.width) + 'x' + Math.round(r.height))
        }
      }
    }
    return { overflow, small }
  })()`)
  assert.equal(info.overflow, false, `${label}: horizontal overflow detected`)
  assert.deepEqual(info.small, [], `${label}: touch target smaller than 44px`)
}

try {
  await withPage({ viewport: "phone" }, async page => {
    await installFakeSocket(page)
    await page.setViewport({ width: 390, height: 844, mobile: true, touch: true })
    await page.goto(server.url)
    await page.waitFor(`!!window.__ws`, { label: "fake websocket mounted" })
    await page.eval(`window.__fixture.hello()`)
    await page.waitFor(`!!document.querySelector('[data-surface="help"] .help-answer')`, { label: "HelpAnswer rendered" })
    await page.eval("window.__fixture.switchDuringLoad()")
    await page.waitFor("!!window.__queuedResult || window.__ws.sent.some(m => m.order === 'quest.retryPreview')", { label: "first pending preview settled" })
    assert.deepEqual(await page.eval("window.__queuedResult ?? null"), { ok: false, why: "", cancelled: true },
      "A request waiting for the preview module must not follow another account")
    assert.equal((await getSent(page)).filter(m => m.order === "quest.retryPreview").length, 0)
    await page.waitFor("!!document.querySelector('[data-viewer=other]')", { label: "different account mounted" })
    await page.eval("window.__fixture.hello()")
    await page.waitFor("!!document.querySelector('[data-viewer=u-owner] [data-surface=help] details')", { label: "signed back in" })
    console.log("Account switch during lazy load cancelled the queued action before sending a preview request.")

    // Open draft details and write a draft that must survive cancellation.
    await page.eval(`(() => {
      const details = document.querySelector('[data-surface="help"] details')
      details.open = true
      const ta = details.querySelector('textarea')
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set
      setter.call(ta, 'Keep the retry scoped to auth migration only')
      ta.dispatchEvent(new Event('input', { bubbles: true }))
    })()`)

    const triggerHelpRetry = async () => {
      await page.eval(`document.querySelector('[data-surface="help"] .help-answer-recommended button').click()`)
      await page.waitFor(`document.querySelector('[data-surface="help"] .help-answer-recommended button')?.getAttribute('data-armed') === 'true'`, { label: "help retry armed" })
      await page.eval(`document.querySelector('[data-surface="help"] .help-answer-recommended button').click()`)
    }

    // Trigger HelpAnswer Try again (asksFirst because draft is non-empty -> two clicks).
    await triggerHelpRetry()

    await page.waitFor(`window.__ws.sent.some(m => m.order === 'quest.retryPreview' || m.order === 'quest')`, { label: "first retry request" })
    const initialSent = await getSent(page)
    assert.equal(initialSent.filter(m => m.order === "quest").length, 0, "No quest order may be sent before preview confirmation")
    const req1 = initialSent.find(m => m.order === "quest.retryPreview")
    assert.ok(req1, "Try again must request a preview before confirmation")
    assert.equal(req1.id, "help-q")
    assert.equal(req1.what, "again")

    await replyPreview(page, req1.ticket!, LONG_MIXED_UNKNOWN)
    await page.waitFor(`!!document.querySelector('[data-retry-preview-status="ready"]')`, { label: "preview ready" })

    // Verify unknown cost vs repeat order.
    const unknownText = await page.eval<{ costText: string; aria: string | null; unknownAttr: string | null; repeatBeforeKept: boolean }>(`(() => {
      const cost = document.querySelector('[data-retry-cost]')
      const val = cost.querySelector('.rp-cost-value')
      const repeat = document.querySelector('[data-retry-repeat]')
      const kept = document.querySelector('[data-retry-kept]')
      return {
        costText: val.textContent?.trim() ?? '',
        aria: val.getAttribute('aria-label'),
        unknownAttr: cost.getAttribute('data-unknown'),
        repeatBeforeKept: !!(repeat.compareDocumentPosition(kept) & Node.DOCUMENT_POSITION_FOLLOWING),
      }
    })()`)
    assert.equal(unknownText.costText, "Unknown")
    assert.match(unknownText.aria ?? "", /unknown/i)
    assert.equal(unknownText.unknownAttr, "true")
    assert.equal(unknownText.repeatBeforeKept, true)

    // Verify expandable kept list.
    const beforeExpand = await page.eval<number>(`document.querySelectorAll('[data-retry-kept] li').length`)
    assert.equal(beforeExpand, 5)
    await page.eval(`document.querySelector('[data-retry-expand="data-retry-kept"]').click()`)
    const afterExpand = await page.eval<number>(`document.querySelectorAll('[data-retry-kept] li').length`)
    assert.equal(afterExpand, LONG_MIXED_UNKNOWN.kept.length)
    await page.eval(`document.querySelector('[data-retry-expand="data-retry-kept"]').click()`)

    // Capture screenshots at 360, 390, and 1440 px with layout & tap-target assertions.
    for (const [width, height, mobile] of [[360, 740, true], [390, 844, true], [1440, 900, false]] as const) {
      await page.setViewport({ width, height, mobile, touch: mobile })
      await Bun.sleep(120)
      await assertNoOverflowAndTapTargets(page, `unknown-${width}`)
      if (SHOTS) await page.shot(join(SHOTS, `retry-preview-${width}.png`))
    }

    // Cancel keeps draft and sends nothing.
    await page.setViewport({ width: 390, height: 844, mobile: true, touch: true })
    await page.eval(`document.querySelector('[data-retry-cancel]').click()`)
    await page.waitFor(`!document.querySelector('[role="dialog"]')`, { label: "dialog closed on cancel" })
    const afterCancel = await getSent(page)
    assert.equal(afterCancel.filter(m => m.order === "quest").length, 0)
    const draftAfterCancel = await page.eval<string>(`document.querySelector('[data-surface="help"] textarea').value`)
    assert.equal(draftAfterCancel, "Keep the retry scoped to auth migration only")
    console.log("Cancel check passed: draft retained and nothing sent.")

    // $0 cost distinct from Unknown + Escape dismissal.
    await triggerHelpRetry()
    await page.waitFor(`window.__ws.sent.filter(m => m.order === 'quest.retryPreview').length === 2`, { label: "second preview requested" })
    const req2 = (await getSent(page)).filter(m => m.order === "quest.retryPreview")[1]!
    await replyPreview(page, req2.ticket!, ZERO_COST_PREVIEW)
    await page.waitFor(`!!document.querySelector('[data-retry-preview-status="ready"]')`, { label: "zero-cost preview ready" })
    const zeroInfo = await page.eval<{ costText: string; aria: string | null; unknownAttr: string | null }>(`(() => {
      const cost = document.querySelector('[data-retry-cost]')
      const val = cost.querySelector('.rp-cost-value')
      return { costText: val.textContent?.trim() ?? '', aria: val.getAttribute('aria-label'), unknownAttr: cost.getAttribute('data-unknown') }
    })()`)
    assert.equal(zeroInfo.costText, "$0")
    assert.match(zeroInfo.aria ?? "", /\$0/)
    assert.equal(zeroInfo.unknownAttr, null)
    if (SHOTS) await page.shot(join(SHOTS, "retry-preview-zero-390.png"))

    await page.press("Escape")
    await page.waitFor(`!document.querySelector('[role="dialog"]')`, { label: "dialog closed on Escape" })
    assert.equal((await getSent(page)).filter(m => m.order === "quest").length, 0)
    console.log("Escape and $0 cost checks passed.")

    // Confirm sends exact original payload once with reviewed confirmation and help identifiers.
    await triggerHelpRetry()
    await page.waitFor(`window.__ws.sent.filter(m => m.order === 'quest.retryPreview').length === 3`, { label: "third preview requested" })
    const req3 = (await getSent(page)).filter(m => m.order === "quest.retryPreview")[2]!
    await replyPreview(page, req3.ticket!, CONFIRM_PREVIEW)
    await page.waitFor(`!!document.querySelector('[data-retry-confirm]:not(:disabled)')`, { label: "confirm enabled" })

    // Rapid double tap sends only one quest retry order.
    await page.eval(`(() => {
      const btn = document.querySelector('[data-retry-confirm]')
      btn.click()
      btn.click()
    })()`)
    await page.waitFor(`window.__ws.sent.filter(m => m.order === 'quest').length === 1`, { label: "single confirmed quest order sent" })
    const questOrders = (await getSent(page)).filter(m => m.order === "quest")
    assert.equal(questOrders.length, 1)
    assert.equal(questOrders[0]!.id, "help-q")
    assert.equal(questOrders[0]!.what, "again")
    assert.equal(questOrders[0]!.confirmation, CONFIRM_PREVIEW.confirmation)
    assert.equal(questOrders[0]!.helpWake, 1)
    assert.equal(questOrders[0]!.helpQuestion, "Retry?")
    await page.eval(`window.__ws.receive(${JSON.stringify({ ack: questOrders[0]!.ack })})`)
    await page.waitFor(`!document.querySelector('[role="dialog"]')`, { label: "dialog closed after ack" })
    console.log("Confirmation check passed: sent exact original payload once with help identifiers.")

    // InboxDecision: malformed JSON, server error, stale reply, and disconnect checks.
    const clickInboxRetry = async () => {
      await page.eval(`(() => {
        const btn = [...document.querySelectorAll('[data-surface="inbox"] button')].find(b => b.textContent?.trim() === 'Try again')
        btn.click()
      })()`)
    }
    await clickInboxRetry()
    await page.waitFor(`window.__ws.sent.filter(m => m.order === 'quest.retryPreview').length === 4`, { label: "inbox preview requested" })
    const inboxBtnLoading = await page.eval<boolean>(`!![...document.querySelectorAll('[data-surface="inbox"] button')].find(b => b.textContent?.trim() === 'Try again')?.disabled`)
    assert.equal(inboxBtnLoading, false, "Inbox Try again button must not stay stuck disabled when preview opens")
    const req4 = (await getSent(page)).filter(m => m.order === "quest.retryPreview")[3]!
    await replyPreview(page, req4.ticket!, "{bad-json")
    await page.waitFor(`!!document.querySelector('[data-retry-preview-status="error"]')`, { label: "malformed preview error shown" })
    assert.equal(await page.eval<boolean>(`document.querySelector('[data-retry-confirm]').disabled`), true)

    await page.eval(`document.querySelector('[data-retry-reload]').click()`)
    await page.waitFor(`window.__ws.sent.filter(m => m.order === 'quest.retryPreview').length === 5`, { label: "reload preview requested" })
    const req5 = (await getSent(page)).filter(m => m.order === "quest.retryPreview")[4]!
    await page.eval(`window.__ws.receive(${JSON.stringify({ ack: req5.ack, wrong: "Preview failed on server" })})`)
    await page.waitFor(`!!document.querySelector('[data-retry-preview-status="error"]')`, { label: "failed load shown" })
    assert.equal(await page.eval<boolean>(`document.querySelector('[data-retry-confirm]').disabled`), true)

    // Stale quest update while preview is loading.
    await page.eval(`document.querySelector('[data-retry-reload]').click()`)
    await page.waitFor(`window.__ws.sent.filter(m => m.order === 'quest.retryPreview').length === 6`, { label: "stale test preview requested" })
    const req6 = (await getSent(page)).filter(m => m.order === "quest.retryPreview")[5]!
    await page.eval(`window.__fixture.updateQuest('stuck-q', { state: 'working' })`)
    await Bun.sleep(40)
    await replyPreview(page, req6.ticket!, CONFIRM_PREVIEW)
    await page.waitFor(`!!document.querySelector('[data-retry-preview-status="stale"]')`, { label: "stale preview state shown" })
    assert.equal(await page.eval<boolean>(`document.querySelector('[data-retry-confirm]').disabled`), true)
    await page.eval(`document.querySelector('[data-retry-cancel]').click()`)
    await page.waitFor(`!document.querySelector('[role="dialog"]')`, { label: "stale dialog closed" })

    // A new reader must always request a fresh preview.
    await page.eval(`window.__fixture.updateQuest('stuck-q', { state: 'stuck' })`)
    await page.waitFor(`!![...document.querySelectorAll('[data-surface="inbox"] button')].find(b => b.textContent?.trim() === 'Try again')`, { label: "inbox retry button restored" })
    await clickInboxRetry()
    await page.waitFor(`window.__ws.sent.filter(m => m.order === 'quest.retryPreview').length === 7`, { label: "disconnect test preview requested" })
    const req7 = (await getSent(page)).filter(m => m.order === "quest.retryPreview")[6]!
    await replyPreview(page, req7.ticket!, CONFIRM_PREVIEW)
    await page.waitFor(`!!document.querySelector('[data-retry-confirm]:not(:disabled)')`, { label: "confirm ready before drop" })
    // This viewer can access the same quest. A previous reader's receipt is still private.
    await page.eval(`window.__fixture.hello("other")`)
    await page.waitFor("!!document.querySelector('[data-viewer=other]')", { label: "other account visible" })
    assert(!await page.eval("!!document.querySelector('[data-retry-preview-status]')"), "Account switch must dismiss a private preview")
    await clickInboxRetry()
    await page.waitFor(`window.__ws.sent.filter(m => m.order === 'quest.retryPreview').length === 8`, { label: "another account requested its own preview" })
    const req8 = (await getSent(page)).filter(m => m.order === "quest.retryPreview")[7]!
    await page.eval(`window.__fixture.hello()`)
    await replyPreview(page, req8.ticket!, CONFIRM_PREVIEW)
    await page.waitFor("!document.querySelector('[data-retry-preview-status]')", { label: "late reply discarded after account change" })
    await clickInboxRetry()
    await page.waitFor(`window.__ws.sent.filter(m => m.order === 'quest.retryPreview').length === 9`, { label: "fresh preview before disconnect" })
    const req9 = (await getSent(page)).filter(m => m.order === "quest.retryPreview")[8]!
    await replyPreview(page, req9.ticket!, CONFIRM_PREVIEW)
    await page.waitFor(`!!document.querySelector('[data-retry-confirm]:not(:disabled)')`, { label: "fresh confirmation ready" })
    await page.eval("window.__fixture.hello()")
    await page.waitFor(`!!document.querySelector('[data-retry-preview-status="offline"] [data-retry-reload]')`, { label: "new session requires a fresh quote" })
    assert(!await page.eval("!!document.querySelector('[data-retry-cost]')"))
    assert(await page.eval("document.querySelector('[data-retry-confirm]').disabled"))
    await page.eval("document.querySelector('[data-retry-reload]').click()")
    await page.waitFor(`window.__ws.sent.filter(m => m.order === 'quest.retryPreview').length === 10`, { label: "fresh request after reconnect" })
    const req10 = (await getSent(page)).filter(m => m.order === "quest.retryPreview")[9]!
    await replyPreview(page, req10.ticket!, ZERO_COST_PREVIEW)
    await page.waitFor(`!!document.querySelector('[data-retry-confirm]:not(:disabled)')`, { label: "fresh quote enabled confirmation" })
    assert.equal(await page.eval("document.querySelector('.rp-cost-value').textContent"), "$0")
    if (SHOTS) {
      await page.waitFor(`!document.querySelector(".gk-sheet-backdrop")?.getAnimations().some(a => a.playState === "running")`)
      await page.shot(join(SHOTS, "retry-preview-refreshed-390.png"))
    }
    await page.eval(`window.__fixture.drop()`)
    await page.waitFor(`!!document.querySelector('[data-retry-preview-status="offline"]')`, { label: "offline state shown" })
    assert.equal(await page.eval<boolean>(`document.querySelector('[data-retry-confirm]').disabled`), true)
    assert(!await page.eval("!!document.querySelector('[data-retry-cost], [data-retry-repeat]')"), "Offline previews must hide old work and cost")
    if (SHOTS) await page.shot(join(SHOTS, "retry-preview-offline-390.png"))
    assert.equal((await getSent(page)).filter(m => m.order === "quest").length, 1, "No extra quest order sent after error/stale/disconnect")
    console.log("Inbox, malformed JSON, error, stale, account switch, delayed reply, fresh confirmation on reconnect and disconnect checks passed.")
  })
} finally {
  server.close()
  rmSync(work, { recursive: true, force: true })
}
