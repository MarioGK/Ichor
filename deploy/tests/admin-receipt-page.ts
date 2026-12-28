/**
 * Isolated browser regression for the real Private administration sheet (`AdminPanel` + `ToastStack`).
 * Verifies at 360x700 and 390x700 with touch and reduced motion (Chromium and WebKit where available):
 * - Sheet title ("Private administration") is unobscured on receipt arrival and 350 ms after Confirm & Undo.
 * - Close button has an unobstructed >= 44x44 px hit target with no competing toast dismiss control over it.
 * - No global success toast duplicates the verified receipt for Confirm, Undo, Cancel, or device acknowledgement.
 * - Accessible `role="status"` announcements remain present.
 * - Delayed responses keep busy state until resolved; failed actions show inline errors and preserve private drafts.
 * - Member/guest sessions cannot view the owner's private confirmations, receipts, or drafts.
 */
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { findChromium, serveModule, withPage } from "../page-kit.ts"
import { findWebKit, WebKitBrowser } from "../phone.ts"

const REPO = resolve(import.meta.dir, "../..")
const shotsDir = process.env.SHOTS
  ? resolve(process.env.SHOTS, "admin-receipt")
  : resolve(homedir(), "ichor/shots/admin-receipt")
const widths = [360, 390] as const
const height = 700
const args = process.argv.slice(2)
const requested = args.find(a => !a.startsWith("--"))
if (requested && requested !== "chromium" && requested !== "webkit") {
  throw new Error("Expected chromium or webkit")
}

type Box = { x: number; y: number; width: number; height: number }
type InspectResult = {
  titleText: string
  titleBox: Box | null
  titleObscured: string[]
  closeBox: Box | null
  closeObscured: string[]
  toastCount: number
  toastTexts: string[]
  toastOverlapsTitle: boolean
  toastOverlapsClose: boolean
  toastCloseOverlapsClose: boolean
  statusTexts: string[]
  errorTexts: string[]
  receiptCount: number
  draftValue: string
  overflowX: boolean
  smallButtons: string[]
}

interface Driver {
  engine: "chromium" | "webkit"
  width: number
  eval<T>(expr: string): Promise<T>
  waitFor(expr: string, label: string, ms?: number): Promise<void>
  shot(name: string): Promise<void>
}

const tempDir = mkdtempSync(join(tmpdir(), "ichor-admin-receipt-"))
const harnessPath = join(tempDir, "harness.tsx")

const harnessSrc = `
import React, { useCallback, useEffect, useRef, useState } from "react"
import { createRoot } from "react-dom/client"
import tokensCss from ${JSON.stringify(resolve(REPO, "src/web/design/tokens.css"))} with { type: "text" }
import iconsCss from ${JSON.stringify(resolve(REPO, "src/web/icons.css"))} with { type: "text" }
import kitCss from ${JSON.stringify(resolve(REPO, "src/web/game/kit.css"))} with { type: "text" }
import { injectStyleOnce } from ${JSON.stringify(resolve(REPO, "src/web/style-once.ts"))}
import { AdminPanel } from ${JSON.stringify(resolve(REPO, "src/web/game/admin.tsx"))}
import { ToastStack } from ${JSON.stringify(resolve(REPO, "src/web/game/kit.tsx"))}
import { dismissToast, getToasts } from ${JSON.stringify(resolve(REPO, "src/web/game/kit/feedback.tsx"))}
import type {
  AdminAction,
  AdminConfirmation,
  AdminReceipt,
  AdminSendResult,
  AdminSnapshot,
} from ${JSON.stringify(resolve(REPO, "src/web/game/admin-model.ts"))}

injectStyleOnce("tokens", tokensCss)
injectStyleOnce("icons", iconsCss)
injectStyleOnce("kit", kitCss)
injectStyleOnce("harness-base", \`
  * { box-sizing: border-box; margin: 0; padding: 0 }
  html, body, #app { height: 100%; overflow: hidden; background: var(--ground); color: var(--text); font-family: var(--font-body) }
  .sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap }
  .bg-chat { height: 100%; padding: var(--space-4); display: grid; align-content: start; gap: var(--space-2) }
  .bg-chat h1 { font: 600 var(--size-5)/1.2 var(--pixel) }
  .bg-chat p { font-size: var(--size-3); color: var(--text-2) }
\`)

const NOW = Date.now()
const makeConf = (id: string, title: string): AdminConfirmation => ({
  id,
  previewId: "prev-" + id,
  revision: "rev-7",
  actorId: "owner-1",
  workspaceId: "ws-alpha",
  workspaceName: "Alpha",
  scope: "workspace",
  risk: "consequential",
  title,
  summary: "Change fallback mode to Ask me for this workspace.",
  items: [
    {
      id: "setting.god.models.fallback",
      title: "Fallback mode",
      scope: "workspace",
      link: "#w/ws-alpha/setup/models",
      before: { current: "auto", effective: "party-fallback", freshness: "fresh" },
      proposed: { proposed: "ask" },
      consequences: ["God will ask before switching models."],
      reversibility: "undo",
    },
  ],
  consequences: ["Applies only to future turns."],
  expiresAt: NOW + 600_000,
  createdAt: NOW - 10_000,
  requiresConfirmation: true,
  link: "#w/ws-alpha/setup/models",
})

const deviceReceipt: AdminReceipt = {
  id: "rcpt-dev-1",
  changeId: "chg-dev-1",
  actorId: "owner-1",
  workspaceId: "ws-alpha",
  workspaceName: "Alpha",
  scope: "device",
  title: "Sounds on this phone",
  status: "device_pending",
  verified: false,
  at: NOW - 20_000,
  items: [
    {
      id: "setting.ichor.look.sound",
      title: "Sounds",
      scope: "device",
      before: { current: true, freshness: "fresh" },
      proposed: { proposed: false },
      consequences: ["Mutes effects on this device only."],
      reversibility: "undo",
    },
  ],
  canUndo: false,
  deviceId: "dev-phone-1",
}

const initialOwnerSnapshot = (): AdminSnapshot => ({
  actorId: "owner-1",
  workspaceId: "ws-alpha",
  workspaceName: "Alpha",
  authorized: true,
  connected: true,
  confirmations: [
    makeConf("conf-1", "Switch fallback mode"),
    makeConf("conf-cancel-1", "Cancel preview test"),
  ],
  history: [deviceReceipt],
})

function Harness() {
  const [actorId, setActorId] = useState("owner-1")
  const [guest, setGuest] = useState(false)
  const [open, setOpen] = useState(true)
  const snapRef = useRef<AdminSnapshot>(initialOwnerSnapshot())
  const listenerRef = useRef<((s: AdminSnapshot) => void) | null>(null)
  const modeRef = useRef<"ok" | "fail">("ok")
  const delayRef = useRef<number>(180)
  const actionsRef = useRef<Array<{ kind: string; id: string; at: number }>>([])

  const emit = useCallback((next: AdminSnapshot) => {
    snapRef.current = next
    listenerRef.current?.(next)
  }, [])

  const subscribe = useCallback((listener: (s: AdminSnapshot) => void) => {
    listenerRef.current = listener
    listener(snapRef.current)
    return () => {
      if (listenerRef.current === listener) listenerRef.current = null
    }
  }, [])

  const send = useCallback(async (action: AdminAction): Promise<AdminSendResult> => {
    actionsRef.current.push({ kind: action.kind, id: "id" in action ? action.id : "refresh", at: Date.now() })
    await new Promise(r => setTimeout(r, delayRef.current))
    if (modeRef.current === "fail") {
      return { ok: false, why: "Could not save fallback mode. Your draft was kept." }
    }
    const cur = snapRef.current
    if (action.kind === "confirm") {
      const conf = cur.confirmations.find(c => c.id === action.id)
      const receipt: AdminReceipt = {
        id: "rcpt-" + action.id,
        confirmationId: action.id,
        changeId: "chg-" + action.id,
        actorId: "owner-1",
        workspaceId: "ws-alpha",
        workspaceName: "Alpha",
        scope: conf?.scope ?? "workspace",
        title: "Fallback mode updated",
        status: "verified",
        verified: true,
        at: Date.now(),
        items: conf?.items.map(item => ({
          ...item,
          after: { current: "ask", freshness: "fresh" },
        })) ?? [],
        canUndo: true,
        undoRevision: "rev-8",
        link: "#w/ws-alpha/setup/models",
      }
      emit({
        ...cur,
        confirmations: cur.confirmations.filter(c => c.id !== action.id),
        history: [receipt, ...cur.history],
      })
      return { ok: true, status: "verified", message: "Change confirmed." }
    }
    if (action.kind === "cancel") {
      emit({
        ...cur,
        confirmations: cur.confirmations.filter(c => c.id !== action.id),
      })
      return { ok: true, status: "cancelled", message: "Preview cancelled." }
    }
    if (action.kind === "undo") {
      emit({
        ...cur,
        history: cur.history.map(r => r.id === action.id ? { ...r, status: "undone", canUndo: false, undoneAt: Date.now() } : r),
      })
      return { ok: true, status: "undone", message: "Change undone." }
    }
    if (action.kind === "ack_device") {
      emit({
        ...cur,
        history: cur.history.map(r => r.id === action.id
          ? {
              ...r,
              status: "verified",
              verified: true,
              canUndo: true,
              items: r.items.map(it => ({ ...it, after: { current: false, freshness: "fresh" } })),
            }
          : r),
      })
      return { ok: true, status: "verified", message: "Device acknowledged." }
    }
    return { ok: true }
  }, [emit])

  useEffect(() => {
    ;(window as any).__adminHarness = {
      setMode: (mode: "ok" | "fail") => { modeRef.current = mode },
      setDelay: (ms: number) => { delayRef.current = ms },
      setSession: (nextActor: string, nextGuest = false) => {
        setActorId(nextActor)
        setGuest(nextGuest)
        setOpen(true)
      },
      clearToasts: () => {
        for (const t of getToasts()) dismissToast(t.id)
      },
      reset: () => {
        for (const t of getToasts()) dismissToast(t.id)
        modeRef.current = "ok"
        delayRef.current = 180
        actionsRef.current = []
        setActorId("owner-1")
        setGuest(false)
        setOpen(true)
        emit(initialOwnerSnapshot())
      },
      getActions: () => actionsRef.current.slice(),
      openSheet: () => setOpen(true),
    }
  }, [emit])

  return (
    <div className="bg-chat">
      <h1>Alpha God chat</h1>
      <p>Isolated private administration regression fixture.</p>
      <AdminPanel
        workspaceId="ws-alpha"
        workspaceName="Alpha"
        actorId={actorId}
        guest={guest}
        open={open}
        onClose={() => setOpen(false)}
        subscribe={subscribe}
        send={send}
      />
      <ToastStack />
    </div>
  )
}

createRoot(document.getElementById("app")!).render(<Harness />)
`

writeFileSync(harnessPath, harnessSrc, "utf8")

const INSPECT_EXPR = `(() => {
  const overlap = (a, b) => !!a && !!b && a.x < b.x + b.width - 1 && b.x < a.x + a.width - 1 && a.y < b.y + b.height - 1 && b.y < a.y + a.height - 1
  const box = el => {
    if (!el) return null
    const r = el.getBoundingClientRect()
    return { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) }
  }
  const hitLabel = el => {
    if (!el) return "none"
    const cls = typeof el.className === "string" ? el.className.trim().split(/\\s+/).slice(0, 2).join(".") : ""
    return el.tagName.toLowerCase() + (cls ? "." + cls : "")
  }
  const checkHits = el => {
    if (!el) return ["missing"]
    const r = el.getBoundingClientRect()
    if (r.width <= 0 || r.height <= 0) return ["zero-size"]
    const padX = Math.min(4, Math.max(1, r.width * 0.15))
    const padY = Math.min(4, Math.max(1, r.height * 0.15))
    const pts = [
      [r.left + r.width / 2, r.top + r.height / 2],
      [r.left + padX, r.top + padY],
      [r.right - padX, r.top + padY],
      [r.left + padX, r.bottom - padY],
      [r.right - padX, r.bottom - padY],
    ]
    const blocked = []
    for (const [x, y] of pts) {
      const hit = document.elementFromPoint(x, y)
      if (!hit || (hit !== el && !el.contains(hit))) {
        blocked.push(Math.round(x) + "," + Math.round(y) + ":" + hitLabel(hit))
      }
    }
    return blocked
  }
  const sheet = document.querySelector(".gk-sheet")
  const titleEl = sheet?.querySelector(".gk-sheet-title") ?? null
  const closeEl = sheet?.querySelector(".gk-sheet-close") ?? null
  const titleBox = box(titleEl)
  const closeBox = box(closeEl)
  const toasts = [...document.querySelectorAll(".gk-toast")]
  const toastCloses = [...document.querySelectorAll(".gk-toast-close")]
  const statusTexts = [...document.querySelectorAll('[role="status"]')]
    .map(el => (el.textContent || "").trim())
    .filter(Boolean)
  const errorTexts = [...document.querySelectorAll('.gadm-error[role="alert"]')]
    .map(el => (el.textContent || "").trim())
    .filter(Boolean)
  const draftEl = document.querySelector('[data-admin-confirmation="conf-1"] .gadm-note-input')
  const smallButtons = []
  if (sheet) {
    for (const btn of sheet.querySelectorAll("button, a.gadm-link")) {
      const r = btn.getBoundingClientRect()
      if (r.width > 0 && r.height > 0 && (r.height < 43.5 || (btn.matches(".gk-sheet-close") && r.width < 43.5))) {
        smallButtons.push((btn.getAttribute("aria-label") || btn.textContent?.trim() || "button") + ":" + Math.round(r.width) + "x" + Math.round(r.height))
      }
    }
  }
  return {
    titleText: (titleEl?.textContent || "").trim(),
    titleBox,
    titleObscured: checkHits(titleEl),
    closeBox,
    closeObscured: checkHits(closeEl),
    toastCount: toasts.length,
    toastTexts: toasts.map(t => (t.textContent || "").trim()),
    toastOverlapsTitle: toasts.some(t => overlap(titleBox, box(t))),
    toastOverlapsClose: toasts.some(t => overlap(closeBox, box(t))),
    toastCloseOverlapsClose: toastCloses.some(tc => overlap(closeBox, box(tc))),
    statusTexts,
    errorTexts,
    receiptCount: document.querySelectorAll("[data-admin-receipt]").length,
    draftValue: draftEl ? draftEl.value : "",
    overflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
    smallButtons,
  }
})()`

function checkClearHeader(
  failures: string[],
  tag: string,
  info: InspectResult,
  opts: { expectReceipt?: string; expectStatus?: string; expectNoToasts?: boolean } = {},
) {
  if (info.titleText !== "Private administration") {
    failures.push(`${tag}: expected sheet title "Private administration", got "${info.titleText}"`)
  }
  if (info.titleObscured.length > 0) {
    failures.push(`${tag}: sheet title obscured (${info.titleObscured.join("; ")})`)
  }
  if (!info.closeBox || info.closeBox.width < 44 || info.closeBox.height < 44) {
    failures.push(`${tag}: close button smaller than 44x44 (${JSON.stringify(info.closeBox)})`)
  }
  if (info.closeObscured.length > 0) {
    failures.push(`${tag}: close button obscured (${info.closeObscured.join("; ")})`)
  }
  if (info.toastOverlapsTitle) {
    failures.push(`${tag}: toast overlaps sheet title (${info.toastTexts.join(" | ")})`)
  }
  if (info.toastOverlapsClose || info.toastCloseOverlapsClose) {
    failures.push(`${tag}: toast or toast close overlaps sheet close button (${info.toastTexts.join(" | ")})`)
  }
  if (opts.expectNoToasts !== false && info.toastCount > 0) {
    failures.push(`${tag}: unexpected duplicate global toast(s): ${info.toastTexts.join(" | ")}`)
  }
  if (opts.expectStatus && !info.statusTexts.some(t => t.includes(opts.expectStatus!))) {
    failures.push(`${tag}: missing accessible status announcement "${opts.expectStatus}" (got ${JSON.stringify(info.statusTexts)})`)
  }
  if (info.overflowX) {
    failures.push(`${tag}: horizontal overflow detected`)
  }
  if (info.smallButtons.length > 0) {
    failures.push(`${tag}: controls below 44px: ${info.smallButtons.join(", ")}`)
  }
}

async function runScenario(driver: Driver, failures: string[]) {
  const prefix = `${driver.engine}-${driver.width}`
  const inspect = () => driver.eval<InspectResult>(INSPECT_EXPR)

  await driver.waitFor(`!!window.__adminHarness && !!document.querySelector(".gk-sheet")`, `${prefix} sheet ready`)

  // 1. Member session isolation: cannot view owner's private confirmations, receipts or drafts.
  await driver.eval(`window.__adminHarness.setSession("member-1", false)`)
  await driver.waitFor(`document.querySelector("[data-admin-authorized]")?.getAttribute("data-admin-authorized") === "false"`, `${prefix} member blocked`)
  const memberText = await driver.eval<string>(`document.querySelector(".gadm-body")?.textContent || ""`)
  if (!memberText.includes("Private details unavailable") || memberText.includes("Switch fallback mode") || memberText.includes("Sounds on this phone")) {
    failures.push(`${prefix} member-isolation: leaked owner details to member`)
  }

  // Return to owner session with fresh state.
  await driver.eval(`window.__adminHarness.reset()`)
  await driver.waitFor(`!!document.querySelector('[data-admin-confirmation="conf-1"]')`, `${prefix} owner confirmation ready`)

  // 2. Failure path first: keep private draft, show inline error, no success toast.
  await driver.eval(`(() => {
    const details = document.querySelector('[data-admin-confirmation="conf-1"] details.gadm-details')
    details.open = true
    const ta = details.querySelector(".gadm-note-input")
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set
    setter.call(ta, "Keep this private note")
    ta.dispatchEvent(new Event("input", { bubbles: true }))
    details.open = false
    window.__adminHarness.setMode("fail")
    window.__adminHarness.setDelay(120)
    document.querySelector('[data-admin-confirmation="conf-1"] button[data-kind="you"]').click()
  })()`)
  await driver.waitFor(`!!document.querySelector('[data-admin-confirmation="conf-1"] .gadm-error[role="alert"]')`, `${prefix} failure alert visible`)
  const failInfo = await inspect()
  checkClearHeader(failures, `${prefix} failure`, failInfo)
  if (!failInfo.errorTexts.some(t => t.includes("Could not save fallback mode"))) {
    failures.push(`${prefix} failure: expected inline error message, got ${JSON.stringify(failInfo.errorTexts)}`)
  }
  const savedDraft = await driver.eval<string>(`document.querySelector('[data-admin-confirmation="conf-1"] .gadm-note-input')?.value || ""`)
  if (savedDraft !== "Keep this private note") {
    failures.push(`${prefix} failure: private draft was lost (got ${JSON.stringify(savedDraft)})`)
  }
  await driver.shot(`${prefix}-failure.png`)

  // 3. Confirm path with delayed response: inspect receipt arrival AND 350 ms after tapping Confirm.
  await driver.eval(`(() => {
    window.__adminHarness.setMode("ok")
    window.__adminHarness.setDelay(180)
    window.__confirmTapAt = performance.now()
    document.querySelector('[data-admin-confirmation="conf-1"] button[data-kind="you"]').click()
  })()`)
  // Verify busy state while delayed request is in flight.
  const busyWhileWaiting = await driver.eval<boolean>(`!!document.querySelector('[data-admin-confirmation="conf-1"] button[data-kind="you"][disabled]')`)
  if (!busyWhileWaiting) {
    failures.push(`${prefix} confirm-busy: expected Confirm button disabled while sending`)
  }
  await driver.waitFor(`!!document.querySelector('[data-admin-receipt="rcpt-conf-1"][data-admin-status="verified"]')`, `${prefix} confirm receipt arrival`)
  const confirmArrival = await inspect()
  checkClearHeader(failures, `${prefix} confirm-arrival`, confirmArrival, { expectStatus: "Change confirmed." })
  await driver.shot(`${prefix}-confirm-arrival.png`)

  await driver.waitFor(`performance.now() - window.__confirmTapAt >= 350`, `${prefix} 350ms after Confirm`)
  const confirm350 = await inspect()
  checkClearHeader(failures, `${prefix} confirm-350ms`, confirm350, { expectStatus: "Change confirmed." })
  await driver.shot(`${prefix}-confirm-350ms.png`)

  // 4. Undo path (two-tap asksFirst) with delayed response: inspect receipt arrival AND 350 ms after tapping Confirm Undo.
  await driver.eval(`(() => {
    const btn = [...document.querySelectorAll('[data-admin-receipt="rcpt-conf-1"] button')]
      .find(b => b.textContent?.includes("Undo"))
    btn.click()
  })()`)
  await driver.waitFor(`[...document.querySelectorAll('[data-admin-receipt="rcpt-conf-1"] button')].some(b => b.getAttribute("data-armed") === "true")`, `${prefix} undo armed`)
  await driver.eval(`(() => {
    window.__undoTapAt = performance.now()
    const btn = [...document.querySelectorAll('[data-admin-receipt="rcpt-conf-1"] button')]
      .find(b => b.getAttribute("data-armed") === "true")
    btn.click()
  })()`)
  await driver.waitFor(`!!document.querySelector('[data-admin-receipt="rcpt-conf-1"][data-admin-status="undone"]')`, `${prefix} undo receipt arrival`)
  const undoArrival = await inspect()
  checkClearHeader(failures, `${prefix} undo-arrival`, undoArrival, { expectStatus: "Change undone." })
  await driver.shot(`${prefix}-undo-arrival.png`)

  await driver.waitFor(`performance.now() - window.__undoTapAt >= 350`, `${prefix} 350ms after Undo`)
  const undo350 = await inspect()
  checkClearHeader(failures, `${prefix} undo-350ms`, undo350, { expectStatus: "Change undone." })
  await driver.shot(`${prefix}-undo-350ms.png`)

  // 5. Cancel preview: verify no toast overlap and accessible announcement.
  await driver.eval(`(() => {
    window.__adminHarness.setDelay(60)
    const btn = [...document.querySelectorAll('[data-admin-confirmation="conf-cancel-1"] button')]
      .find(b => b.textContent?.includes("Cancel"))
    btn.click()
  })()`)
  await driver.waitFor(`!document.querySelector('[data-admin-confirmation="conf-cancel-1"]')`, `${prefix} cancel removed`)
  const cancelInfo = await inspect()
  checkClearHeader(failures, `${prefix} cancel`, cancelInfo, { expectStatus: "Preview cancelled." })

  // 6. Device acknowledgement: verify no toast overlap and verified receipt state.
  await driver.eval(`(() => {
    const btn = [...document.querySelectorAll('[data-admin-receipt="rcpt-dev-1"] button')]
      .find(b => b.textContent?.includes("Acknowledge on this device"))
    btn.click()
  })()`)
  await driver.waitFor(`!!document.querySelector('[data-admin-receipt="rcpt-dev-1"][data-admin-status="verified"]')`, `${prefix} device ack verified`)
  const devInfo = await inspect()
  checkClearHeader(failures, `${prefix} ack-device`, devInfo, { expectStatus: "Device acknowledged." })
}

mkdirSync(shotsDir, { recursive: true })
const server = await serveModule({ entry: harnessPath, title: "Private administration receipt test" })
const failures: string[] = []
const ran: string[] = []

try {
  if (!requested || requested === "chromium") {
    const chrome = findChromium()
    if (!chrome) {
      const msg = "Chromium unavailable"
      if (args.includes("--require-chromium") || requested === "chromium") throw new Error(msg)
      console.log("skipped", msg)
    } else {
      for (const width of widths) {
        await withPage({ viewport: { width, height, mobile: true, touch: true }, theme: "dark" }, async page => {
          await page.cdp("Emulation.setEmulatedMedia", {
            features: [{ name: "prefers-reduced-motion", value: "reduce" }],
          })
          await page.goto(server.url)
          await runScenario({
            engine: "chromium",
            width,
            eval: expr => page.eval(expr),
            waitFor: async (expr, label, ms) => { await page.waitFor(expr, { label, timeout: ms }) },
            shot: async name => { await page.shot(join(shotsDir, name)) },
          }, failures)
          ran.push(`chromium-${width}`)
        })
      }
    }
  }

  if (!requested || requested === "webkit") {
    const wk = findWebKit()
    if (!wk.bin) {
      const msg = "WebKit unavailable: " + wk.why
      if (args.includes("--require-webkit") || requested === "webkit") throw new Error(msg)
      console.log("skipped", msg)
    } else {
      const browser = await WebKitBrowser.launch(wk.bin)
      try {
        for (const width of widths) {
          const raw = await browser.newPage()
          try {
            await raw.setViewport(width, height, "dark", false, true)
            await raw.navigate(server.url)
            await runScenario({
              engine: "webkit",
              width,
              eval: expr => raw.eval(expr),
              waitFor: (expr, label, ms) => raw.waitFor(expr, label, ms),
              shot: async name => {
                if (raw.picture) writeFileSync(join(shotsDir, name), await raw.picture())
              },
            }, failures)
            ran.push(`webkit-${width}`)
          } finally {
            await raw.close()
          }
        }
      } finally {
        await browser.close()
      }
    }
  }
} finally {
  server.close()
  rmSync(tempDir, { recursive: true, force: true })
}

assert.ok(ran.length > 0, "No browser engine ran")
if (failures.length > 0) {
  console.error("admin-receipt-page failures:\n" + failures.map(f => "- " + f).join("\n"))
  assert.fail(`${failures.length} admin-receipt-page failure(s) across ${ran.join(", ")}`)
}
console.log(`admin-receipt-page passed on ${ran.join(", ")}. Screenshots in ${shotsDir}.`)
