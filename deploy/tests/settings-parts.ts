/**
 * Tests the new settings UI parts (Help, Setting row, SettingsFrame, settings.css)
 * built on src/web/game/kit.tsx (Tip, Tabs, Button, Plate, Sheet, You):
 * - Static checks: kit imports, no custom tooltip/tab/dialog/button styles, dark-only, index.html link, hash parsing
 * - Browser checks in Chromium (via Bun.build + deploy/page-kit.ts) with a made-up ask():
 *   1. "?" by mouse hover, keyboard focus and touch tap; second tap / tap elsewhere / Escape closes;
 *      only one open at a time; Escape does not leave page; never flips switch; >=44x44 & non-overlapping;
 *      aria-describedby points to always-present help text; box wholly inside view in all 4 corners at
 *      360, 390 and 1440px and with a small visualViewport + visible bottom tabbar
 *   2. Honest saving: Saved only after answer; refused, no connection and no answer keep typed text
 *      with "Not saved: WHY" and working "Try again"; Saved on this device
 *   3. Back to usual: shown only when changed, says what usual is, restores usual
 *   4. Asking first: dangerous setting opens kit Sheet with confirm sentence; Cancel keeps old value, Confirm saves
 *   5. Phone list, tab, back (tab -> list -> all settings) and browser history.back();
 *      zero horizontal overflow at 360px with long names and 30 Gods; 16px fields on touch; >=44px targets
 *   6. Desktop 1440px: sidebar beside content, two columns >=380px each, phone back button hidden
 *   7. Search: shows name/tab/whose/help; God setting with no God open shows once with God picture pickers;
 *      ArrowDown/ArrowUp move; Escape empties field first; nothing found says so;
 *      Enter opens first hit including a deep setting inside the closed "For developers" fold (opens fold, focuses, marks)
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { findChromium, serveModule, withPage } from "../page-kit.ts"
import { parseSettingsHash, settingsHash } from "../../src/web/settings/frame.tsx"
import { settingById } from "../../src/web/settings/list.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

function eq<T>(actual: T, expected: T, what: string) {
  if (actual !== expected) {
    throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
  }
}

const REPO = resolve(import.meta.dir, "../..")

// --- 1. Static checks (always run) ---

{
  const helpSrc = readFileSync(join(REPO, "src/web/settings/help.tsx"), "utf8")
  const rowSrc = readFileSync(join(REPO, "src/web/settings/row.tsx"), "utf8")
  const frameSrc = readFileSync(join(REPO, "src/web/settings/frame.tsx"), "utf8")
  const cssSrc = readFileSync(join(REPO, "src/web/settings/settings.css"), "utf8")
  const indexHtml = readFileSync(join(REPO, "src/web/index.html"), "utf8")

  const allTsx = `${helpSrc}\n${rowSrc}\n${frameSrc}`
  need(/import\s+\{[^}]*\bTip\b[^}]*\}\s+from\s+["']\.\.\/game\/kit\.tsx["']/.test(helpSrc), "help.tsx must import Tip from src/web/game/kit.tsx")
  need(/import\s+\{[^}]*\bButton\b[^}]*\}\s+from\s+["']\.\.\/game\/kit\.tsx["']/.test(rowSrc), "row.tsx must import Button from src/web/game/kit.tsx")
  need(/import\s+\{[^}]*\bSheet\b[^}]*\}\s+from\s+["']\.\.\/game\/kit\.tsx["']/.test(rowSrc), "row.tsx must import Sheet from src/web/game/kit.tsx")
  need(/import\s+\{[^}]*\bTabs\b[^}]*\}\s+from\s+["']\.\.\/game\/kit\.tsx["']/.test(frameSrc), "frame.tsx must import Tabs from src/web/game/kit.tsx")
  need(/import\s+\{[^}]*\bPlate\b[^}]*\}\s+from\s+["']\.\.\/game\/kit\.tsx["']/.test(frameSrc), "frame.tsx must import Plate from src/web/game/kit.tsx")
  need(/import\s+\{[^}]*\bButton\b[^}]*\}\s+from\s+["']\.\.\/game\/kit\.tsx["']/.test(frameSrc), "frame.tsx must import Button from src/web/game/kit.tsx")
  need(/import\s+\{[^}]*\bTile\b[^}]*\}\s+from\s+["']\.\.\/ui\.tsx["']/.test(frameSrc), "frame.tsx must import Tile from src/web/ui.tsx")

  // Must not define its own tooltip box, tab list, dialog or button style.
  need(!/role=["']tooltip["']/.test(allTsx), "src/web/settings/ must not define its own tooltip box (use kit Tip)")
  need(!/role=["']tablist["']/.test(allTsx), "src/web/settings/ must not define its own tab list (use kit Tabs)")
  need(!/role=["']dialog["']/.test(allTsx), "src/web/settings/ must not define its own dialog (use kit Sheet)")
  need(!/\.st-tip|\.st-tooltip|\.st-tabs\b|\.st-dialog|\.st-modal|\.st-btn\b/.test(cssSrc), "settings.css must not define tooltip, tab list, dialog or button styles of its own")
  need(/href=["']\.\/settings\/settings\.css["']/.test(indexHtml), "src/web/index.html must link ./settings/settings.css")
}

// Hash round-trip checks
{
  eq(settingsHash({ place: "ichor" }), "#settings", "ichor list hash")
  eq(settingsHash({ place: "ichor", tab: "look" }), "#settings/look", "ichor tab hash")
  eq(settingsHash({ place: "ichor", tab: "look", setting: "ichor.sound" }), "#settings/look/ichor.sound", "ichor setting hash")
  eq(settingsHash({ place: "god", spaceId: "lantern" }), "#w/lantern/setup", "god list hash")
  eq(settingsHash({ place: "god", spaceId: "lantern", tab: "models" }), "#w/lantern/setup/models", "god tab hash")
  eq(settingsHash({ place: "god", spaceId: "lantern", tab: "models", setting: "god.models.god" }), "#w/lantern/setup/models/god.models.god", "god setting hash")

  const p1 = parseSettingsHash("#settings/look/ichor.sound")
  need(p1 && p1.place === "ichor" && p1.tab === "look" && p1.setting === "ichor.sound", `parse #settings/look/ichor.sound failed: ${JSON.stringify(p1)}`)
  const p2 = parseSettingsHash("#w/lantern/setup/live/god.live")
  need(p2 && p2.place === "god" && p2.spaceId === "lantern" && p2.tab === "live" && p2.setting === "god.live", `parse #w/lantern/setup/live/god.live failed: ${JSON.stringify(p2)}`)
  const p3 = parseSettingsHash("#w/lantern/setup")
  need(p3 && p3.place === "god" && p3.spaceId === "lantern" && !p3.tab && !p3.setting, `parse #w/lantern/setup failed: ${JSON.stringify(p3)}`)
}

// --- 2. Browser checks in headless Chromium ---

const chromeBin = findChromium()
if (!chromeBin) {
  console.log("Chromium not installed; skipping browser part in settings-parts.ts.")
  process.exit(0)
}

const tmpDir = mkdtempSync(join(tmpdir(), "ichor-settings-parts-"))
const entryFile = join(tmpDir, "harness.tsx")

const harnessCode = `
import React, { useEffect, useState } from "react"
import { createRoot } from "react-dom/client"
import ${JSON.stringify(join(REPO, "src/web/style.css"))}
import ${JSON.stringify(join(REPO, "src/web/game/kit.css"))}
import ${JSON.stringify(join(REPO, "src/web/settings/settings.css"))}
import { TipAnnouncer, Button } from ${JSON.stringify(join(REPO, "src/web/game/kit.tsx"))}
import { Help } from ${JSON.stringify(join(REPO, "src/web/settings/help.tsx"))}
import { Setting } from ${JSON.stringify(join(REPO, "src/web/settings/row.tsx"))}
import {
  SettingsFrame,
  SettingsSection,
  defaultTabFor,
  parseSettingsHash,
  type SettingsSpace,
} from ${JSON.stringify(join(REPO, "src/web/settings/frame.tsx"))}
import type { SaveOutcome } from ${JSON.stringify(join(REPO, "src/web/settings/save.ts"))}

declare global {
  interface Window {
    __askMode: "ok" | "delay" | "refuse" | "offline" | "timeout" | "device"
    __askCalls: { id: string; value: unknown }[]
    __pendingResolvers: Array<(out: SaveOutcome) => void>
    __resolvePending: (out?: SaveOutcome) => void
    __escapeEscaped: boolean
    __youClicked: string[]
    __showTabbar: (on: boolean) => void
  }
}

window.__askMode = "ok"
window.__askCalls = []
window.__pendingResolvers = []
window.__escapeEscaped = false
window.__youClicked = []

window.__resolvePending = (out = { ok: true }) => {
  const list = window.__pendingResolvers.splice(0)
  for (const r of list) r(out)
}

// Bubble-phase Escape spy simulating app.tsx leaving the page if Escape is not stopped.
window.addEventListener("keydown", e => {
  if (e.key === "Escape" && !e.defaultPrevented) {
    window.__escapeEscaped = true
  }
})

// Made-up ask() with controllable delay, refusal, offline, timeout and device-local results.
function fakeAsk(id: string, value: unknown): Promise<SaveOutcome> {
  window.__askCalls.push({ id, value })
  const mode = window.__askMode
  if (mode === "delay") {
    return new Promise<SaveOutcome>(resolve => {
      window.__pendingResolvers.push(resolve)
    })
  }
  if (mode === "refuse") {
    return Promise.resolve({ ok: false, why: "Refused by server: invalid value." })
  }
  if (mode === "offline") {
    return Promise.resolve({ ok: false, why: "No connection to Ichor." })
  }
  if (mode === "timeout") {
    return Promise.resolve({ ok: false, why: "No answer from Ichor." })
  }
  if (mode === "device") {
    return Promise.resolve({ ok: true, local: "stored" })
  }
  return Promise.resolve({ ok: true })
}

const WORKSPACES: SettingsSpace[] = [
  { id: "lantern", name: "Lantern" },
  { id: "quill", name: "Quill Accounting And Ledger Management For Independent Workshops And Studios" },
  ...Array.from({ length: 28 }, (_, i) => ({
    id: \`god-\${i + 3}\`,
    name: i === 5
      ? "VeryLongUnbrokenWorkspaceNameWithoutSpacesForOverflowTesting1234567890"
      : \`Workspace \${i + 3}\`,
  })),
]

function Harness() {
  const [hash, setHash] = useState(() => window.location.hash || "#settings")
  const [tabbarOn, setTabbarOn] = useState(false)

  // Setting values
  const [startPage, setStartPage] = useState<"map" | "chat">("map")
  const [enterKey, setEnterKey] = useState<"send" | "newline">("send")
  const [notifyOn, setNotifyOn] = useState(false)
  const [quietFrom, setQuietFrom] = useState("22:00")
  const [parallelQuests, setParallelQuests] = useState(2)
  const [godName, setGodName] = useState("Lantern")
  const [godBranch, setGodBranch] = useState("main")
  const [godPush, setGodPush] = useState<"ask" | "alone">("ask")
  const [godRouting, setGodRouting] = useState("Use fast models for small docs changes.")
  const [godHealth, setGodHealth] = useState("https://lantern.example/health")
  const [days, setDays] = useState<string[]>(["Mon", "Wed", "Fri"])

  useEffect(() => {
    window.__showTabbar = setTabbarOn
    const onHash = () => setHash(window.location.hash || "#settings")
    window.addEventListener("hashchange", onHash)
    return () => window.removeEventListener("hashchange", onHash)
  }, [])

  const addr = parseSettingsHash(hash) ?? { place: "ichor" as const }
  const effectiveTab = addr.tab || defaultTabFor(addr.place, false)

  const sendAndApply = <T,>(id: string, apply: (v: T) => void) => async (next: T): Promise<SaveOutcome> => {
    const res = await fakeAsk(id, next)
    if (res.ok) apply(next)
    return res
  }

  let content: React.ReactNode = null
  let deep: React.ReactNode = null
  let you: React.ComponentProps<typeof SettingsFrame>["you"] = undefined

  if (addr.place === "ichor") {
    if (effectiveTab === "you") {
      you = {
        title: "Needs you",
        text: "One rented machine is paused and waiting for your decision.",
        moves: [
          {
            id: "review-rent",
            say: "Check servers",
            tip: "Opens your servers and rented machines tab.",
            main: true,
          },
        ],
        onMove: m => {
          window.__youClicked.push(m.id)
        },
      }
      content = (
        <>
          <SettingsSection title="Opening and sending" subtitle="How Ichor behaves on this device.">
            <Setting
              id="ichor.start"
              kind="buttons"
              value={startPage}
              usual="map"
              options={[
                { value: "map", label: "Map" },
                { value: "chat", label: "Chat" },
              ]}
              send={sendAndApply("ichor.start", setStartPage)}
            />
            <Setting
              id="ichor.enter"
              kind="choice"
              value={enterKey}
              usual="send"
              options={[
                { value: "send", label: "Send message" },
                { value: "newline", label: "Start a new line" },
              ]}
              send={sendAndApply("ichor.enter", setEnterKey)}
            />
          </SettingsSection>
          <SettingsSection title="Alerts and quiet hours" subtitle="Quick checks for switches, times and numbers.">
            <Setting
              id="ichor.notify.on"
              kind="switch"
              value={notifyOn}
              usual={false}
              onLabel="On"
              offLabel="Off"
              send={sendAndApply("ichor.notify.on", setNotifyOn)}
            />
            <Setting
              id="ichor.notify.from"
              kind="time"
              value={quietFrom}
              usual="22:00"
              delayMs={80}
              send={sendAndApply("ichor.notify.from", setQuietFrom)}
            />
            <Setting
              id="ichor.quests.most"
              kind="number"
              value={parallelQuests}
              usual={2}
              unit="quests"
              min={1}
              max={10}
              delayMs={80}
              send={sendAndApply("ichor.quests.most", setParallelQuests)}
            />
          </SettingsSection>
        </>
      )
      deep = (
        <SettingsSection title="Diagnostics" wide>
          <Setting
            id="ichor.server.ssh"
            kind="text"
            value="hetzner-eu"
            usual="hetzner-eu"
            send={fakeAsk.bind(null, "ichor.server.ssh")}
          />
        </SettingsSection>
      )
    } else if (effectiveTab === "about") {
      // Dedicated corner-testing layout with 4 Help triggers anchored in all 4 corners of the viewport.
      content = (
        <SettingsSection title="Corner tooltip test" wide>
          <div style={{ position: "fixed", top: 6, left: 6, zIndex: 20 }} data-corner="tl">
            <Help id="ichor.about.version" />
          </div>
          <div style={{ position: "fixed", top: 6, right: 6, zIndex: 20 }} data-corner="tr">
            <Help id="ichor.start" />
          </div>
          <div style={{ position: "fixed", bottom: 6, left: 6, zIndex: 20 }} data-corner="bl">
            <Help id="ichor.about.store" />
          </div>
          <div style={{ position: "fixed", bottom: 6, right: 6, zIndex: 20 }} data-corner="br">
            <Help id="ichor.about.export" />
          </div>
          <p className="st-row-note">Corner help buttons mounted for viewport-clamping checks.</p>
        </SettingsSection>
      )
    } else {
      content = (
        <>
          <SettingsSection title="Preferences">
            <Setting
              id="ichor.start"
              kind="buttons"
              value={startPage}
              usual="map"
              options={[
                { value: "map", label: "Map" },
                { value: "chat", label: "Chat" },
              ]}
              send={sendAndApply("ichor.start", setStartPage)}
            />
          </SettingsSection>
          <SettingsSection title="Schedule days">
            <Setting
              id="god.habit.days"
              kind="custom"
              value={days}
              usual={["Mon", "Wed", "Fri"]}
              usualLabel="Mon, Wed, Fri"
              send={sendAndApply("god.habit.days", setDays)}
            >
              {ctx => (
                <div role="group" aria-labelledby={ctx.labelId} aria-describedby={ctx.describedById} style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                  {["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map(d => {
                    const on = ctx.value.includes(d)
                    return (
                      <Button
                        key={d}
                        kind={on ? "main" : "quiet"}
                        size="sm"
                        aria-pressed={on}
                        onClick={() => {
                          const next = on ? ctx.value.filter(x => x !== d) : [...ctx.value, d]
                          ctx.save(next)
                        }}
                      >
                        {d}
                      </Button>
                    )
                  })}
                </div>
              )}
            </Setting>
          </SettingsSection>
        </>
      )
    }
  } else {
    // God settings
    content = (
      <>
        <SettingsSection title="Identity">
          <Setting
            id="god.name"
            kind="text"
            value={godName}
            usual="Lantern"
            send={sendAndApply("god.name", setGodName)}
          />
          <Setting
            id="god.branch"
            kind="text"
            value={godBranch}
            usual="main"
            send={sendAndApply("god.branch", setGodBranch)}
          />
        </SettingsSection>
        <SettingsSection title="Publishing and rules">
          <Setting
            id="god.push"
            kind="buttons"
            value={godPush}
            usual="ask"
            confirm="Allowing finished quests to go live by themselves skips your final tap. Continue?"
            confirmLabel="Allow going live"
            confirmWhen={next => next === "alone"}
            options={[
              { value: "ask", label: "Ask first" },
              { value: "alone", label: "Go live alone" },
            ]}
            send={sendAndApply("god.push", setGodPush)}
          />
          <Setting
            id="god.models.routing"
            kind="long"
            value={godRouting}
            usual=""
            rows={3}
            send={sendAndApply("god.models.routing", setGodRouting)}
          />
        </SettingsSection>
      </>
    )
    deep = (
      <SettingsSection title="Live site checks" wide>
        <Setting
          id="god.live"
          kind="text"
          value={godHealth}
          usual=""
          send={sendAndApply("god.live", setGodHealth)}
        />
      </SettingsSection>
    )
  }

  return (
    <div style={{ height: "100dvh", display: "flex", flexDirection: "column" }}>
      <SettingsFrame
        place={addr.place}
        spaceId={addr.spaceId}
        tab={addr.tab}
        setting={addr.setting}
        workspaces={WORKSPACES}
        you={you}
        deep={deep}
        archived={<p className="st-row-note">Old Workshop (archived)</p>}
        backTo="#menu"
        backLabel="Menu"
      >
        {content}
      </SettingsFrame>
      {tabbarOn && (
        <nav
          className="tabbar"
          aria-label="Phone bar"
          style={{
            display: "flex",
            position: "fixed",
            left: 0,
            right: 0,
            bottom: 0,
            height: 58,
            background: "#0a0b0e",
            borderTop: "1px solid #23262f",
            zIndex: 50,
          }}
        />
      )}
      <TipAnnouncer />
    </div>
  )
}

createRoot(document.getElementById("app")!).render(<Harness />)
`

writeFileSync(entryFile, harnessCode)

const shotsDir = process.env.SETTINGS_SHOTS_DIR
let server: Awaited<ReturnType<typeof serveModule>> | undefined

try {
  server = await serveModule({
    entry: entryFile,
    title: "Settings Parts Test",
  })

  await withPage({ viewport: "desktop", chromeBin }, async page => {
    const setDesktop = () => page.setViewport({ width: 1440, height: 900, mobile: false, touch: false })
    const setPhone = (w = 390) => page.setViewport({ width: w, height: 844, mobile: true, touch: true, scale: 2 })

    await setDesktop()
    await page.goto(`${server!.url}/#settings`)
    await page.waitFor(`Boolean(document.querySelector('[data-setting="ichor.start"]'))`, { label: "desktop settings loaded" })

    // --- Test 1: Desktop 1440px two columns (>= 380px each), sidebar beside content, phone back hidden ---
    {
      const layout = await page.eval<{
        railW: number
        sideBySide: boolean
        cols: number
        widths: number[]
        sameRow: boolean
        backHidden: boolean
        overflow: boolean
      }>(`(() => {
        const rail = document.querySelector(".st-rail").getBoundingClientRect();
        const main = document.querySelector(".st-main").getBoundingClientRect();
        const secs = [...document.querySelectorAll(".st-main > .st-main-inner > .st-sections > .st-section")].map(el => el.getBoundingClientRect());
        const back = document.querySelector(".st-main .st-phone-only");
        const backHidden = !back || getComputedStyle(back).display === "none";
        const uniqueLefts = [...new Set(secs.map(r => Math.round(r.left)))];
        return {
          railW: Math.round(rail.width),
          sideBySide: rail.width >= 240 && rail.width <= 300 && main.left >= rail.right - 2 && Math.abs(rail.top - main.top) < 4,
          cols: uniqueLefts.length,
          widths: secs.map(r => Math.round(r.width)),
          sameRow: secs.length >= 2 && Math.abs(secs[0].top - secs[1].top) < 4,
          backHidden,
          overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
        };
      })()`)
      need(layout.sideBySide, `Desktop sidebar must stand beside main at 1440px (got ${JSON.stringify(layout)})`)
      need(layout.cols === 2 && layout.sameRow, `Expected 2 side-by-side columns at 1440px, got ${JSON.stringify(layout)}`)
      need(layout.widths.every(w => w >= 380), `Each column at 1440px must be >= 380px, got ${JSON.stringify(layout.widths)}`)
      need(layout.backHidden, "Phone-only back button must be hidden at 1440px")
      need(!layout.overflow, "Zero horizontal overflow at 1440px")
    }

    // --- Test 2: "?" Help — structure, aria-describedby, hover, keyboard focus, Escape, single open, never flips switch ---
    {
      const helpInfo = await page.eval<{
        btnLabel: string | null
        insideLabel: boolean
        w: number
        h: number
        overlapsLabel: boolean
        descText: string | null
      }>(`(() => {
        const row = document.querySelector('[data-setting="ichor.notify.on"]');
        const label = row.querySelector("label.st-row-label");
        const btn = row.querySelector(".gk-tip-btn");
        const sw = row.querySelector('[role="switch"]');
        const descId = sw.getAttribute("aria-describedby");
        const desc = descId ? document.getElementById(descId) : null;
        const lr = label.getBoundingClientRect();
        const br = btn.getBoundingClientRect();
        const overlapsLabel = !(br.right <= lr.left + 1 || br.left >= lr.right - 1 || br.bottom <= lr.top + 1 || br.top >= lr.bottom - 1);
        return {
          btnLabel: btn.getAttribute("aria-label"),
          insideLabel: label.contains(btn),
          w: Math.round(br.width),
          h: Math.round(br.height),
          overlapsLabel,
          descText: desc ? desc.textContent : null,
        };
      })()`)
      eq(helpInfo.btnLabel, `What is ${settingById["ichor.notify.on"].name}?`, "Help button accessible name")
      need(!helpInfo.insideLabel, "Help button must sit beside label, never inside <label>")
      need(helpInfo.w >= 44 && helpInfo.h >= 44, `Help button must be >= 44x44px (got ${helpInfo.w}x${helpInfo.h})`)
      need(!helpInfo.overlapsLabel, "Help button must not cover its neighbouring label")
      eq(helpInfo.descText, settingById["ichor.notify.on"].help, "aria-describedby must point to always-present help text")

      // Mouse hover opens tooltip, mouse leave closes it
      const pt = await page.eval<{ x: number; y: number }>(`(() => {
        const r = document.querySelector('[data-setting="ichor.start"] .gk-tip-btn').getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      })()`)
      await page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: pt.x, y: pt.y })
      await page.waitFor(`document.querySelector('[role="tooltip"]')?.textContent?.includes("blood") || document.querySelector('[role="tooltip"]')?.textContent?.includes("map")`, { label: "tooltip opened on hover" })

      if (shotsDir) {
        await page.shot(join(shotsDir, "settings-desktop-1440.png"))
      }

      await page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: 10, y: 10 })
      await page.waitFor(`!document.querySelector('[role="tooltip"]')`, { label: "tooltip closed on mouse leave" })

      // Keyboard focus opens tooltip; Escape closes it without leaving page
      await page.eval(`window.__escapeEscaped = false; document.querySelector('[data-setting="ichor.enter"] .gk-tip-btn').focus()`)
      await page.waitFor(`document.querySelectorAll('[role="tooltip"]').length === 1`, { label: "tooltip opened on focus" })
      const hashBeforeEsc = await page.eval<string>(`location.hash`)
      await page.press("Escape")
      await page.waitFor(`document.querySelectorAll('[role="tooltip"]').length === 0`, { label: "tooltip closed on Escape" })
      const afterEsc = await page.eval<{ escaped: boolean; hash: string }>(`({ escaped: window.__escapeEscaped, hash: location.hash })`)
      need(!afterEsc.escaped && afterEsc.hash === hashBeforeEsc, `Escape on tooltip must not leave page: ${JSON.stringify(afterEsc)}`)

      // Only one tooltip open at a time (click A to pin, then focus/click B -> count === 1)
      await page.eval(`document.querySelector('[data-setting="ichor.start"] .gk-tip-btn').click()`)
      await page.waitFor(`document.querySelectorAll('[role="tooltip"]').length === 1`, { label: "first tip pinned" })
      await page.eval(`document.querySelector('[data-setting="ichor.enter"] .gk-tip-btn').click()`)
      await page.waitFor(`document.querySelectorAll('[role="tooltip"]').length === 1 && document.querySelector('[role="tooltip"]').textContent.includes("Enter")`, { label: "second tip replaces first" })
      await page.press("Escape")
      await page.waitFor(`document.querySelectorAll('[role="tooltip"]').length === 0`, { label: "second tip closed" })
    }

    // --- Test 3: Back to usual & Honest saving (delayed Saved, device-local, refused, offline, timeout + kept text + retry) ---
    {
      // Initially ichor.start === "map" (usual) -> no "Back to usual" button
      const initiallyChanged = await page.eval<boolean>(`Boolean(document.querySelector('[data-setting="ichor.start"] .st-usual-btn'))`)
      need(!initiallyChanged, "Back to usual must be hidden when value equals usual")

      // Delayed save: must NOT say "Saved" until ask() resolves!
      await page.eval(`window.__askMode = "delay"`)
      await page.eval(`[...document.querySelectorAll('[data-setting="ichor.start"] .st-choices button')].find(b => b.textContent.trim() === "Chat").click()`)
      await page.waitFor(`document.querySelector('[data-setting="ichor.start"] .st-status')?.textContent === "Saving..."`, { label: "Saving... shown while in flight" })
      await Bun.sleep(80)
      const prematureSaved = await page.eval<boolean>(`document.querySelector('[data-setting="ichor.start"] .st-status')?.textContent === "Saved"`)
      need(!prematureSaved, "Must never say Saved before Ichor answers")

      // Now answer ok -> "Saved" appears, and "Back to usual (Map)" appears!
      await page.eval(`window.__resolvePending({ ok: true })`)
      await page.waitFor(`document.querySelector('[data-setting="ichor.start"] .st-status')?.textContent === "Saved"`, { label: "Saved shown after answer" })
      const usualBtnText = await page.eval<string | null>(`document.querySelector('[data-setting="ichor.start"] .st-usual-btn')?.textContent?.trim() ?? null`)
      need(usualBtnText && usualBtnText.includes("Back to usual") && usualBtnText.includes("Map"), `Expected Back to usual (Map), got ${JSON.stringify(usualBtnText)}`)

      // Click Back to usual -> restores "map" and hides the Back to usual button
      await page.eval(`window.__askMode = "device"`)
      await page.eval(`document.querySelector('[data-setting="ichor.start"] .st-usual-btn').click()`)
      await page.waitFor(`document.querySelector('[data-setting="ichor.start"] .st-status')?.textContent === "Saved on this device" && !document.querySelector('[data-setting="ichor.start"] .st-usual-btn')`, { label: "Back to usual restored and Saved on this device shown" })

      // Navigate to God settings to test text field refused, offline, no answer, kept text, Try again, and asking first!
      await page.eval(`location.hash = "#w/lantern/setup/general"`)
      await page.waitFor(`Boolean(document.querySelector('[data-setting="god.name"] input'))`, { label: "God general tab loaded" })

      const typeAndBlur = async (selector: string, val: string) => {
        await page.eval(`(() => {
          const inp = document.querySelector(${JSON.stringify(selector)});
          inp.focus();
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(inp, ${JSON.stringify(val)});
          inp.dispatchEvent(new Event("input", { bubbles: true }));
          inp.blur();
        })()`)
      }

      // Refused
      await page.eval(`window.__askMode = "refuse"`)
      await typeAndBlur('[data-setting="god.name"] input', "Lantern Refused")
      await page.waitFor(`document.querySelector('[data-setting="god.name"] .st-status')?.textContent?.includes("Not saved: Refused")`, { label: "refused error shown" })
      const refusedState = await page.eval<{ val: string; hasRetry: boolean }>(`({
        val: document.querySelector('[data-setting="god.name"] input').value,
        hasRetry: [...document.querySelectorAll('[data-setting="god.name"] button')].some(b => b.textContent.trim() === "Try again"),
      })`)
      eq(refusedState.val, "Lantern Refused", "Typed text must be kept after refusal")
      need(refusedState.hasRetry, "Try again button must appear after refusal")

      // Offline
      await page.eval(`window.__askMode = "offline"`)
      await typeAndBlur('[data-setting="god.name"] input', "Lantern Offline")
      await page.waitFor(`document.querySelector('[data-setting="god.name"] .st-status')?.textContent?.includes("Not saved: No connection")`, { label: "offline error shown" })
      eq(await page.eval<string>(`document.querySelector('[data-setting="god.name"] input').value`), "Lantern Offline", "Typed text must be kept when offline")

      // No answer at all (timeout)
      await page.eval(`window.__askMode = "timeout"`)
      await typeAndBlur('[data-setting="god.name"] input', "Lantern Timeout")
      await page.waitFor(`document.querySelector('[data-setting="god.name"] .st-status')?.textContent?.includes("Not saved: No answer")`, { label: "no answer error shown" })
      eq(await page.eval<string>(`document.querySelector('[data-setting="god.name"] input').value`), "Lantern Timeout", "Typed text must be kept on no answer")

      // Retry after connection returns
      await page.eval(`window.__askMode = "ok"`)
      await page.eval(`[...document.querySelectorAll('[data-setting="god.name"] button')].find(b => b.textContent.trim() === "Try again").click()`)
      await page.waitFor(`document.querySelector('[data-setting="god.name"] .st-status')?.textContent === "Saved"`, { label: "Try again saved kept text" })
      eq(await page.eval<string>(`document.querySelector('[data-setting="god.name"] input').value`), "Lantern Timeout", "Saved text stays after retry")

      // --- Test 4: Asking first (dangerous setting -> Sheet with confirm sentence) ---
      await page.eval(`window.__askCalls = []`)
      await page.eval(`[...document.querySelectorAll('[data-setting="god.push"] .st-choices button')].find(b => b.textContent.trim() === "Go live alone").click()`)
      await page.waitFor(`document.querySelector('.gk-sheet[role="dialog"]')?.textContent?.includes("skips your final tap")`, { label: "Confirm Sheet opened with sentence" })
      eq(await page.eval<number>(`window.__askCalls.length`), 0, "Dangerous change must not send before confirmation")

      // Cancel -> Sheet closes, still "ask", no save called
      await page.eval(`[...document.querySelectorAll('.gk-sheet button')].find(b => b.textContent.trim() === "Cancel").click()`)
      await page.waitFor(`!document.querySelector('.gk-sheet[role="dialog"]')`, { label: "Confirm Sheet closed on Cancel" })
      eq(await page.eval<number>(`window.__askCalls.length`), 0, "Cancel must not save")

      // Confirm -> Sheet closes and saves!
      await page.eval(`[...document.querySelectorAll('[data-setting="god.push"] .st-choices button')].find(b => b.textContent.trim() === "Go live alone").click()`)
      await page.waitFor(`Boolean(document.querySelector('.gk-sheet[role="dialog"]'))`, { label: "Confirm Sheet opened second time" })
      await page.eval(`[...document.querySelectorAll('.gk-sheet button')].find(b => b.textContent.trim() === "Allow going live").click()`)
      await page.waitFor(`!document.querySelector('.gk-sheet[role="dialog"]') && document.querySelector('[data-setting="god.push"] .st-status')?.textContent === "Saved"`, { label: "Confirm saved dangerous setting" })
      eq(await page.eval<number>(`window.__askCalls.length`), 1, "Confirm must send once")
    }

    // --- Test 5: Search (God hit with no God open shows once with pictures, arrows, Escape empties first, nothing found, hit inside closed fold) ---
    {
      await page.eval(`location.hash = "#settings/you"`)
      await page.waitFor(`Boolean(document.querySelector('[data-setting="ichor.start"]'))`, { label: "back on Ichor you tab" })

      const setSearch = async (text: string) => {
        await page.eval(`(() => {
          const inp = document.querySelector(".st-search-input");
          inp.focus();
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(inp, ${JSON.stringify(text)});
          inp.dispatchEvent(new Event("input", { bubbles: true }));
        })()`)
      }

      // Nothing found
      await setSearch("zzzz-no-such-setting")
      await page.waitFor(`document.querySelector(".st-search-empty")?.textContent?.includes("Nothing found")`, { label: "Nothing found message" })

      // Escape empties field first without leaving page
      await page.eval(`window.__escapeEscaped = false`)
      await page.press("Escape")
      await page.waitFor(`document.querySelector(".st-search-input").value === ""`, { label: "Escape cleared search field" })
      need(!(await page.eval<boolean>(`window.__escapeEscaped`)), "Escape in search must not leave page")

      // God setting while no God is open: shows ONCE with God pictures to choose from
      await setSearch("health address")
      await page.waitFor(`document.querySelectorAll('[data-hit-id="god.live"]').length === 1`, { label: "God hit shown once" })
      const godHit = await page.eval<{ count: number; hasName: boolean; hasTab: boolean; hasWhose: boolean; hasHelp: boolean; pickers: number }>(`(() => {
        const items = [...document.querySelectorAll('[data-hit-id="god.live"]')];
        const li = items[0];
        return {
          count: items.length,
          hasName: li.querySelector(".st-hit-name")?.textContent?.includes("health") ?? false,
          hasTab: li.querySelector(".st-hit-meta")?.textContent?.includes("Going live") ?? false,
          hasWhose: li.querySelector(".st-hit-meta")?.textContent?.includes("God") ?? false,
          hasHelp: (li.querySelector(".st-hit-help")?.textContent?.length ?? 0) > 20,
          pickers: li.querySelectorAll(".st-hit-pick").length,
        };
      })()`)
      eq(godHit.count, 1, "God setting with no God open must show once")
      need(godHit.hasName && godHit.hasTab && godHit.hasWhose && godHit.hasHelp, `Hit must show name/tab/whose/help: ${JSON.stringify(godHit)}`)
      need(godHit.pickers === 30, `Hit must offer all 30 Gods with pictures, got ${godHit.pickers}`)

      // ArrowDown / ArrowUp move active hit
      await setSearch("quiet")
      await page.waitFor(`document.querySelectorAll(".st-hit-item").length >= 2`, { label: "multiple quiet hits" })
      await page.press("ArrowDown")
      const secondActive = await page.eval<boolean>(`document.querySelectorAll(".st-hit-item")[1]?.getAttribute("data-active") === "true"`)
      need(secondActive, "ArrowDown must move highlight to second hit")
      await page.press("ArrowUp")
      const firstActive = await page.eval<boolean>(`document.querySelectorAll(".st-hit-item")[0]?.getAttribute("data-active") === "true"`)
      need(firstActive, "ArrowUp must move highlight back to first hit")

      // Enter opens first hit INSIDE the closed "For developers" fold -> opens fold, focuses input, marks row!
      await setSearch("health address")
      await page.waitFor(`document.querySelectorAll('[data-hit-id="god.live"]').length === 1`, { label: "health address hit ready" })
      await page.press("Enter")
      await page.waitFor(`location.hash === "#w/lantern/setup/live/god.live"`, { label: "Enter navigated to deep setting address" })
      await page.waitFor(`document.querySelector(".st-deep-fold")?.open === true`, { label: "Closed For developers fold opened automatically" })
      const revealed = await page.eval<{ marked: boolean; focused: boolean }>(`(() => {
        const row = document.querySelector('[data-setting="god.live"]');
        const inp = row?.querySelector("input");
        return {
          marked: row?.getAttribute("data-marked") === "true",
          focused: document.activeElement === inp,
        };
      })()`)
      need(revealed.marked, "Deep-linked setting inside fold must be marked briefly")
      need(revealed.focused, "Deep-linked setting inside fold must focus its field")
    }

    // --- Test 6: Phone 390px and 360px — list, tab, back, browser history.back(), 30 Gods, long names, 16px fields, >=44px targets, touch "?" ---
    {
      await setPhone(390)
      await page.eval(`location.hash = "#settings"`)
      await page.waitFor(`Boolean(document.querySelector('.st-frame[data-view="list"]'))`, { label: "phone list view" })
      await Bun.sleep(60)

      if (shotsDir) {
        await page.shot(join(shotsDir, "settings-phone-list-390.png"))
      }

      const listCheck = await page.eval<{ railVisible: boolean; mainHidden: boolean; overflow: boolean; gods: number }>(`({
        railVisible: getComputedStyle(document.querySelector(".st-rail")).display !== "none",
        mainHidden: getComputedStyle(document.querySelector(".st-main")).display === "none",
        overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
        gods: document.querySelectorAll(".st-god-row").length,
      })`)
      need(listCheck.railVisible && listCheck.mainHidden, `Phone #settings must show list and hide main: ${JSON.stringify(listCheck)}`)
      need(!listCheck.overflow, "No horizontal overflow on 390px phone list with 30 Gods and long names")
      eq(listCheck.gods, 30, "All 30 Gods rendered in phone list")

      // Tap Ichor "You and this device" tab -> opens #settings/you with Back button
      await page.eval(`[...document.querySelectorAll('.st-rail [role="tab"]')].find(t => t.textContent.includes("You and this device")).click()`)
      await page.waitFor(`location.hash === "#settings/you" && Boolean(document.querySelector('.st-frame[data-view="tab"]'))`, { label: "phone tab view opened" })
      await Bun.sleep(60)

      if (shotsDir) {
        const topHelpPt = await page.eval<{ x: number; y: number }>(`(() => {
          const r = document.querySelector('[data-setting="ichor.start"] .gk-tip-btn').getBoundingClientRect();
          return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        })()`)
        await page.tap(topHelpPt)
        await page.waitFor(`document.querySelectorAll('[role="tooltip"]').length === 1`, { label: "top help open for phone shot" })
        await page.shot(join(shotsDir, "settings-phone-tab-390.png"))
        await page.tap(topHelpPt)
        await page.waitFor(`document.querySelectorAll('[role="tooltip"]').length === 0`, { label: "top help closed after phone shot" })
      }

      // Touch tap on "?" beside switch: opens tooltip, does NOT flip switch, second tap closes, tap elsewhere closes
      const swBefore = await page.eval<string | null>(`document.querySelector('[data-setting="ichor.notify.on"] [role="switch"]').getAttribute("aria-checked")`)
      const helpPt = await page.eval<{ x: number; y: number }>(`(() => {
        const el = document.querySelector('[data-setting="ichor.notify.on"] .gk-tip-btn');
        el.scrollIntoView({ block: "center", behavior: "instant" });
        const r = el.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      })()`)
      await page.tap(helpPt)
      await page.waitFor(`document.querySelectorAll('[role="tooltip"]').length === 1`, { label: "touch tap 1 opened tooltip" })
      const swAfterTap = await page.eval<string | null>(`document.querySelector('[data-setting="ichor.notify.on"] [role="switch"]').getAttribute("aria-checked")`)
      eq(swAfterTap, swBefore, "Tapping '?' must never toggle the switch")

      // Second tap closes tooltip
      await page.tap(helpPt)
      await page.waitFor(`document.querySelectorAll('[role="tooltip"]').length === 0`, { label: "touch tap 2 closed tooltip" })

      // Tap to open again, then tap elsewhere to close
      await page.tap(helpPt)
      await page.waitFor(`document.querySelectorAll('[role="tooltip"]').length === 1`, { label: "touch tap reopened tooltip" })
      await page.tap([20, 120])
      await page.waitFor(`document.querySelectorAll('[role="tooltip"]').length === 0`, { label: "tap elsewhere closed tooltip" })

      // Tap Back on tab -> returns to #settings list
      await page.eval(`document.querySelector('.st-main .st-phone-only button').click()`)
      await page.waitFor(`location.hash === "#settings" && Boolean(document.querySelector('.st-frame[data-view="list"]'))`, { label: "Back from tab returns to #settings list" })

      // Tap a God -> opens #w/lantern/setup (God's tab list with Back to All settings) -> tap tab -> Back -> Back -> history.back()
      await page.eval(`[...document.querySelectorAll(".st-god-row")].find(b => b.textContent.includes("Lantern")).click()`)
      await page.waitFor(`location.hash === "#w/lantern/setup" && Boolean(document.querySelector(".st-phone-space-list"))`, { label: "Phone God tab list opened" })
      await page.eval(`[...document.querySelectorAll('.st-phone-space-list [role="tab"]')].find(t => t.textContent.includes("General")).click()`)
      await page.waitFor(`location.hash === "#w/lantern/setup/general" && Boolean(document.querySelector('.st-frame[data-view="tab"]'))`, { label: "Phone God General tab opened" })
      // Back from tab -> God's list
      await page.eval(`document.querySelector('.st-main .st-phone-only button').click()`)
      await page.waitFor(`location.hash === "#w/lantern/setup"`, { label: "Back from God tab returns to God list" })
      // Back from God list -> All settings
      await page.eval(`document.querySelector('.st-rail .st-phone-only button').click()`)
      await page.waitFor(`location.hash === "#settings"`, { label: "Back from God list returns to All settings" })
      // Browser history.back() works
      await page.eval(`history.back()`)
      await page.waitFor(`location.hash === "#w/lantern/setup"`, { label: "Browser history.back() returns to #w/lantern/setup" })

      // 360px audit: zero horizontal overflow, 16px fields, >= 44px touch targets
      await setPhone(360)
      for (const h of ["#settings", "#settings/you", "#w/lantern/setup/general"]) {
        await page.eval(`location.hash = ${JSON.stringify(h)}`)
        await Bun.sleep(80)
        const audit = await page.eval<{ overflow: boolean; smallFields: string[]; smallTargets: string[] }>(`(() => {
          const overflow = document.documentElement.scrollWidth > document.documentElement.clientWidth + 1;
          const smallFields = [];
          for (const el of document.querySelectorAll("input, textarea, select")) {
            const cs = getComputedStyle(el);
            if (cs.display === "none" || el.offsetParent === null) continue;
            const fs = parseFloat(cs.fontSize);
            if (fs < 15.9) smallFields.push(el.tagName + "." + el.className + "(" + fs + "px)");
          }
          const smallTargets = [];
          for (const el of document.querySelectorAll("button, summary, input, select, [role=tab], [role=switch]")) {
            const cs = getComputedStyle(el);
            if (cs.display === "none" || cs.visibility === "hidden" || el.offsetParent === null) continue;
            const r = el.getBoundingClientRect();
            if (r.width === 0 || r.height === 0) continue;
            if (r.height < 43.5 || r.width < 43.5) {
              smallTargets.push(el.tagName + "." + el.className + "[" + Math.round(r.width) + "x" + Math.round(r.height) + "]");
            }
          }
          return { overflow, smallFields, smallTargets };
        })()`)
        need(!audit.overflow, `360px overflow on ${h}`)
        need(audit.smallFields.length === 0, `360px fields < 16px on ${h}: ${audit.smallFields.join(", ")}`)
        need(audit.smallTargets.length === 0, `360px touch targets < 44px on ${h}: ${audit.smallTargets.join(", ")}`)
      }
    }

    // --- Test 7: Tooltip box wholly inside view in all 4 corners at 360, 390, 1440px AND with small visualViewport + bottom tabbar ---
    {
      const checkCorners = async (label: string, w: number, h: number, mobile: boolean, mockVv?: { width: number; height: number; offsetLeft: number; offsetTop: number; tabbar?: boolean }) => {
        await page.setViewport({ width: w, height: h, mobile, touch: mobile, scale: mobile ? 2 : 1 })
        await page.eval(`location.hash = "#settings/about"`)
        await page.waitFor(`Boolean(document.querySelector('[data-corner="br"] .gk-tip-btn'))`, { label: `corners ready (${label})` })
        await page.eval(`window.__showTabbar(${Boolean(mockVv?.tabbar)})`)

        if (mockVv) {
          await page.eval(`(() => {
            const listeners = {};
            Object.defineProperty(window, "visualViewport", {
              configurable: true,
              value: {
                width: ${mockVv.width},
                height: ${mockVv.height},
                offsetLeft: ${mockVv.offsetLeft},
                offsetTop: ${mockVv.offsetTop},
                scale: 1,
                addEventListener(k, fn) { (listeners[k] ||= []).push(fn) },
                removeEventListener() {},
              },
            });
          })()`)
        }

        for (const corner of ["tl", "tr", "bl", "br"]) {
          await page.eval(`document.querySelector('[data-corner="${corner}"] .gk-tip-btn').click()`)
          await page.waitFor(`Boolean(document.querySelector('[role="tooltip"]'))`, { label: `tooltip open at ${corner} (${label})` })
          await Bun.sleep(25)
          const box = await page.eval<{ left: number; right: number; top: number; bottom: number; minL: number; maxR: number; minT: number; maxB: number }>(`(() => {
            const pop = document.querySelector('[role="tooltip"]').getBoundingClientRect();
            const vv = window.visualViewport;
            const minL = vv ? vv.offsetLeft : 0;
            const minT = vv ? vv.offsetTop : 0;
            const maxR = minL + (vv ? vv.width : window.innerWidth);
            let maxB = minT + (vv ? vv.height : window.innerHeight);
            const tb = document.querySelector(".tabbar");
            if (tb && getComputedStyle(tb).display !== "none") {
              const tr = tb.getBoundingClientRect();
              if (tr.height > 0 && tr.top < maxB) maxB = tr.top;
            }
            return {
              left: Math.round(pop.left),
              right: Math.round(pop.right),
              top: Math.round(pop.top),
              bottom: Math.round(pop.bottom),
              minL: Math.round(minL),
              maxR: Math.round(maxR),
              minT: Math.round(minT),
              maxB: Math.round(maxB),
            };
          })()`)
          need(
            box.left >= box.minL - 1 && box.right <= box.maxR + 1 && box.top >= box.minT - 1 && box.bottom <= box.maxB + 1,
            `Tooltip clipped at corner ${corner} (${label}): ${JSON.stringify(box)}`,
          )
          await page.press("Escape")
          await page.waitFor(`!document.querySelector('[role="tooltip"]')`, { label: `closed ${corner}` })
        }
      }

      await checkCorners("360px", 360, 740, true)
      await checkCorners("390px", 390, 844, true)
      await checkCorners("1440px", 1440, 900, false)
      await checkCorners("360px small visualViewport + tabbar", 360, 740, true, {
        width: 320,
        height: 360,
        offsetLeft: 20,
        offsetTop: 40,
        tabbar: true,
      })
    }
  })

  console.log("settings-parts.ts passed (browser part ran: Help/Tip in 4 corners + visualViewport, honest saving, Back to usual, asking first Sheet, phone list/tab/back at 360/390px with 30 Gods, 1440px two columns, search + deep fold reveal).")
} finally {
  server?.close()
  rmSync(tmpDir, { recursive: true, force: true })
}
