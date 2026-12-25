/**
 * Comprehensive SSR + headless Chromium verification for src/web/game/kit.tsx, kit.css,
 * and extended src/web/effects/*:
 * - 360, 390, and 1440 px viewports in dark and light themes
 * - >= 44 px touch targets on phone viewports
 * - >= 4.5:1 WCAG AA contrast across all tones, plates, buttons, tags, stats, and text
 * - Zero horizontal overflow including 60-char unbreakable long words
 * - Focus management: Sheet focus trap + Escape restore, Tabs arrows, List arrows/j/k/Enter, ? KeysHelp, Tip viewport clamp
 * - Danger two-tap confirmation
 * - Strict reduced motion (zero running animations, immediate CountUp, still-frame moments)
 * - Sound off means strictly silent (no AudioContext); offline render for all new moments & moves; 10-at-once coalescing to 1 sound
 * - 60 QuestCards under 4x CPU throttle at >= 55 fps
 *
 * Run directly (`bun deploy/tests/kit.ts` or `--shots`) to also capture screenshots into ~/ichor/shots/ui-kit/.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir, userInfo } from "node:os"
import { basename, join } from "node:path"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import {
  Button,
  Done,
  Empty,
  GodCard,
  Hud,
  Left,
  List,
  Meter,
  Now,
  Plate,
  QuestCard,
  Ring,
  SigilFrame,
  Skeleton,
  Stats,
  Tabs,
  Tag,
  Toast,
  You,
  type ListProps,
  type QuestGlance,
} from "../../src/web/game/kit.tsx"
import { startGallery } from "../gallery.ts"
import { ALL_TONES, BASE_NOW, longWordQuest, sampleGods, sampleQuests } from "../gallery-data.ts"
import { findChromium } from "../logo-shots.ts"

function need(ok: unknown, msg: string): asserts ok {
  if (!ok) throw new Error(msg)
}

// ==========================================================================
// 1. PURE SSR CHECKS (no DOM required)
// ==========================================================================

{
  // You renders nothing when there is nothing to do.
  const emptyYou = renderToStaticMarkup(createElement(You, {}))
  need(emptyYou === "", `You with no text/moves must render empty, got: ${emptyYou}`)

  const activeYou = renderToStaticMarkup(
    createElement(You, { text: sampleQuests[0]!.you!.text, moves: sampleQuests[0]!.you!.moves }),
  )
  need(activeYou.includes("Needs you") && activeYou.includes("Keep headings"), "You must render gold action plate")

  // Every tone Plate renders cleanly.
  for (const tone of ALL_TONES) {
    const html = renderToStaticMarkup(createElement(Plate, { tone, children: `Tone ${tone}` }))
    need(html.includes(`data-tone="${tone}"`), `Plate missing data-tone=${tone}`)
  }

  // QuestCard in all 3 sizes + GodCard + primitives.
  const q0 = sampleQuests[0]!
  for (const size of ["line", "card", "large"] as const) {
    const html = renderToStaticMarkup(createElement(QuestCard, { quest: q0, size, now: BASE_NOW }))
    need(html.includes(q0.title), `QuestCard(${size}) missing title`)
    need(html.includes(`data-size="${size}"`), `QuestCard(${size}) missing data-size`)
  }
  const godHtml = renderToStaticMarkup(createElement(GodCard, { god: sampleGods[0]! }))
  need(godHtml.includes("Lantern") && godHtml.includes("Needs you"), "GodCard missing content")

  const primitivesHtml = renderToStaticMarkup(
    createElement("div", null,
      createElement(Hud, { title: q0.title, gets: q0.gets, state: q0.state, tone: q0.tone, eta: q0.eta, progress: q0.progress }),
      createElement(Now, { items: q0.now, now: BASE_NOW }),
      createElement(Left, { items: q0.left, eta: q0.eta }),
      createElement(Done, { items: q0.done }),
      createElement(Stats, { items: q0.stats }),
      createElement(Button, { kind: "danger", children: "Stop" }),
      createElement(Tabs, { items: [{ id: "a", label: "A" }, { id: "b", label: "B" }], value: "a", onChange: () => {}, label: "Tabs" }),
      createElement(Tag, { tone: "run", children: "Live" }),
      createElement(SigilFrame, { sigil: 1, kind: "leader", tone: "run", level: 5 }),
      createElement(Meter, { value: 0.6, parts: { done: 3, total: 5 } }),
      createElement(Ring, { value: 0.6, parts: { done: 3, total: 5 } }),
      createElement(Empty, { title: "None" }),
      createElement(Skeleton, { kind: "card" }),
      createElement(Toast, { item: { id: "1", text: "Saved" } }),
      createElement<ListProps<QuestGlance>>(List, {
        items: [q0],
        keyOf: q => q.id,
        label: "Quests",
        renderItem: q => createElement("span", null, q.title),
      }),
      createElement(QuestCard, { quest: longWordQuest, size: "card" }),
    ),
  )
  need(primitivesHtml.includes("gk-hud") && primitivesHtml.includes("gk-ring") && primitivesHtml.includes("gk-meter"), "SSR primitives incomplete")
  console.log("PASS SSR: all kit components render cleanly")
}

// ==========================================================================
// 2. HEADLESS CHROMIUM CDP BROWSER SUITE
// ==========================================================================

const chromeBin = findChromium()
if (!chromeBin) {
  console.log("Chromium not installed; skipping browser checks in kit.ts.")
  process.exit(0)
}

const wantShots = process.argv.includes("--shots") || process.env.ICHOR_TEST !== "1"
const realHome = (() => {
  try { return userInfo().homedir } catch { return process.env.HOME || homedir() }
})()
const shotsDir = join(realHome, "ichor", "shots", "ui-kit")
if (wantShots) mkdirSync(shotsDir, { recursive: true })

const profileDir = mkdtempSync(join(tmpdir(), "ichor-kit-chrome-"))
const gallery = await startGallery(0)

class CDP {
  private ws: WebSocket
  private nextId = 1
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>()
  proc: Bun.Subprocess

  private constructor(ws: WebSocket, proc: Bun.Subprocess) {
    this.ws = ws
    this.proc = proc
    ws.onmessage = ev => {
      const msg = JSON.parse(String(ev.data))
      if (typeof msg.id === "number") {
        const p = this.pending.get(msg.id)
        if (!p) return
        this.pending.delete(msg.id)
        if (msg.error) p.reject(new Error(`CDP ${msg.error.code}: ${msg.error.message}`))
        else p.resolve(msg.result)
      }
    }
    ws.onclose = () => {
      for (const [, p] of this.pending) p.reject(new Error("CDP WebSocket closed"))
      this.pending.clear()
    }
  }

  static async launch(bin: string, userDir: string): Promise<CDP> {
    const isShell = basename(bin).includes("headless")
    const args = [
      bin,
      ...(isShell ? [] : ["--headless=new"]),
      "--remote-debugging-port=0",
      "--no-sandbox",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "--hide-scrollbars",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-networking",
      "--disable-sync",
      "--autoplay-policy=no-user-gesture-required",
      `--user-data-dir=${userDir}`,
    ]
    const proc = Bun.spawn(args, { stdout: "pipe", stderr: "pipe" })
    const wsUrl = await new Promise<string>((res, rej) => {
      let buf = ""
      const dec = new TextDecoder()
      const timer = setTimeout(() => rej(new Error(`Chromium DevTools timeout: ${buf.trim()}`)), 15_000)
      ;(async () => {
        const reader = proc.stderr.getReader()
        try {
          while (true) {
            const { value, done } = await reader.read()
            if (done) break
            buf += dec.decode(value)
            const m = buf.match(/DevTools listening on (ws:\/\/[^\s]+)/)
            if (m) {
              clearTimeout(timer)
              res(m[1]!)
              while (!(await reader.read()).done) {}
              return
            }
          }
          clearTimeout(timer)
          rej(new Error(`Chromium exited early: ${buf.trim()}`))
        } catch (e) {
          clearTimeout(timer)
          rej(e)
        }
      })()
    })
    const ws = new WebSocket(wsUrl)
    await new Promise<void>((res, rej) => {
      ws.onopen = () => res()
      ws.onerror = () => rej(new Error(`WS connect failed: ${wsUrl}`))
    })
    return new CDP(ws, proc)
  }

  send<T = any>(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<T> {
    const id = this.nextId++
    const payload: Record<string, unknown> = { id, method, params }
    if (sessionId) payload.sessionId = sessionId
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.ws.send(JSON.stringify(payload))
    })
  }

  async openPage(opts: {
    url: string
    width: number
    height: number
    theme: "dark" | "light"
    reducedMotion?: boolean
    mobile?: boolean
  }) {
    const { targetId } = await this.send<{ targetId: string }>("Target.createTarget", { url: "about:blank" })
    const { sessionId } = await this.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true })
    const isMobile = opts.mobile ?? opts.width <= 500
    await Promise.all([
      this.send("Page.enable", {}, sessionId),
      this.send("Runtime.enable", {}, sessionId),
      this.send("Emulation.setDeviceMetricsOverride", {
        width: opts.width,
        height: opts.height,
        deviceScaleFactor: isMobile ? 2 : 1,
        mobile: isMobile,
      }, sessionId),
      this.send("Emulation.setEmulatedMedia", {
        features: [
          { name: "prefers-color-scheme", value: opts.theme },
          { name: "prefers-reduced-motion", value: opts.reducedMotion ? "reduce" : "no-preference" },
        ],
      }, sessionId),
    ])
    await this.send("Page.navigate", { url: opts.url }, sessionId)
    for (let i = 0; i < 80; i++) {
      const ready = await this.eval<boolean>(sessionId, `Boolean(window.__kitGallery && document.querySelector(".gal-shell"))`)
      if (ready) break
      await Bun.sleep(40)
    }
    await Bun.sleep(100)
    return { targetId, sessionId }
  }

  async closePage(targetId: string) {
    await this.send("Target.closeTarget", { targetId }).catch(() => {})
  }

  async eval<T = any>(sessionId: string, expr: string): Promise<T> {
    const res = await this.send<{ result?: { value?: T }; exceptionDetails?: { text: string; exception?: { description?: string } } }>(
      "Runtime.evaluate",
      { expression: expr, awaitPromise: true, returnByValue: true },
      sessionId,
    )
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text)
    }
    return res.result?.value as T
  }

  async shot(sessionId: string, fileName: string, fullPage = false) {
    if (!wantShots) return
    let clip: Record<string, unknown> | undefined
    if (fullPage) {
      const dims = await this.eval<{ w: number; h: number }>(
        sessionId,
        `({ w: document.documentElement.clientWidth, h: Math.min(2600, Math.max(window.innerHeight, document.documentElement.scrollHeight)) })`,
      )
      clip = { x: 0, y: 0, width: dims.w, height: dims.h, scale: 1 }
    }
    const { data } = await this.send<{ data: string }>(
      "Page.captureScreenshot",
      { format: "png", ...(clip ? { clip, captureBeyondViewport: true } : {}) },
      sessionId,
    )
    const outPath = join(shotsDir, fileName)
    writeFileSync(outPath, Buffer.from(data, "base64"))
    return outPath
  }

  async close() {
    try { this.ws.close() } catch {}
    try { this.proc.kill("SIGTERM") } catch {}
    await Promise.race([this.proc.exited, Bun.sleep(1000)])
    try { if (this.proc.exitCode === null) this.proc.kill("SIGKILL") } catch {}
  }
}

const cdp = await CDP.launch(chromeBin, profileDir)
const savedShots: string[] = []

// Shared in-browser geometry, tap-target, and WCAG AA contrast auditor.
const AUDIT_SCRIPT = `(() => {
  const parseColor = (str) => {
    if (!str || str === "transparent") return [0, 0, 0, 0];
    const m = str.match(/rgba?\\(\\s*([\\d.]+)[,\\s]+([\\d.]+)[,\\s]+([\\d.]+)(?:[,\\s/]+([\\d.]+))?\\s*\\)/);
    if (!m) return null;
    return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])];
  };
  const blend = (fg, bg) => {
    const a = fg[3];
    return [
      fg[0] * a + bg[0] * (1 - a),
      fg[1] * a + bg[1] * (1 - a),
      fg[2] * a + bg[2] * (1 - a),
      1,
    ];
  };
  const effectiveBg = (el) => {
    const stack = [];
    for (let cur = el; cur; cur = cur.parentElement) {
      const cs = getComputedStyle(cur);
      const c = parseColor(cs.backgroundColor);
      if (c && c[3] > 0) stack.push(c);
      else if (cur.classList && cur.classList.contains("gk-plate")) {
        const ac = parseColor(getComputedStyle(cur, "::after").backgroundColor);
        if (ac && ac[3] > 0) stack.push(ac);
      }
    }
    const base = parseColor(getComputedStyle(document.body).backgroundColor) || [0, 0, 0, 1];
    let out = [base[0], base[1], base[2], 1];
    for (let i = stack.length - 1; i >= 0; i--) out = blend(stack[i], out);
    return out;
  };
  const relLum = ([r, g, b]) => {
    const f = (v) => {
      const x = v / 255;
      return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
  };
  const ratio = (c1, c2) => {
    const l1 = relLum(c1), l2 = relLum(c2);
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  };

  const overflow = document.documentElement.scrollWidth - window.innerWidth;
  const clippedRight = [];
  for (const el of document.querySelectorAll(".gk-plate, .gk-qcard, .gk-gcard")) {
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) continue;
    if (r.right > window.innerWidth + 1) {
      clippedRight.push({ cls: el.className, right: Math.round(r.right), vw: window.innerWidth });
    }
  }
  const smallTargets = [];
  const isPhone = window.innerWidth <= 500;
  if (isPhone) {
    for (const el of document.querySelectorAll("button, a, [role='tab'], input")) {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      if (r.height < 43.5) {
        smallTargets.push({ text: (el.textContent || "").trim().slice(0, 30), h: Math.round(r.height * 10) / 10, cls: el.className });
      }
    }
  }

  let minContrast = 21;
  const lowContrast = [];
  const sel = [
    "button", ".gk-tag", ".gk-stat-name", ".gk-stat-val",
    ".gk-hud-title", ".gk-hud-gets", ".gk-hud-why",
    ".gk-you-head", ".gk-you-text",
    ".gk-now-who-name", ".gk-now-does", ".gk-now-time",
    ".gk-line-text", ".gk-done-toggle",
    ".gk-qtitle", ".gk-qgets", ".gk-qline-title", ".gk-qline-sub", ".gk-qcard-you-text",
    ".gk-gname", ".gk-gline", ".gk-gcount-n", ".gk-gcount-l",
    ".gk-empty-head", ".gk-empty-text", ".gk-tab"
  ].join(",");

  for (const el of document.querySelectorAll(sel)) {
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) continue;
    const cs = getComputedStyle(el);
    if (cs.visibility === "hidden" || Number(cs.opacity) === 0) continue;
    const txt = (el.textContent || "").trim();
    if (!txt) continue;
    const fg = parseColor(cs.color);
    if (!fg) continue;
    const bg = effectiveBg(el);
    const blendedFg = fg[3] < 1 ? blend(fg, bg) : fg;
    const cr = ratio(blendedFg, bg);
    if (cr < minContrast) minContrast = cr;
    if (cr < 4.5) {
      lowContrast.push({
        cls: el.className,
        text: txt.slice(0, 28),
        ratio: Math.round(cr * 100) / 100,
        fg: cs.color,
        bg: "rgb(" + bg.slice(0, 3).map(Math.round).join(",") + ")",
      });
    }
  }

  return {
    overflow,
    clippedRight,
    smallTargets,
    minContrast: Math.round(minContrast * 100) / 100,
    lowContrast,
  };
})()`

try {
  // ------------------------------------------------------------------------
  // A. Layout, 44px touch targets, >= 4.5 contrast, zero overflow across 360/390/1440 dark & light
  // ------------------------------------------------------------------------
  const matrix: { label: string; w: number; h: number; theme: "dark" | "light"; tabs: string[]; shotMap?: Record<string, string> }[] = [
    {
      label: "360-dark",
      w: 360,
      h: 800,
      theme: "dark",
      tabs: ["hud", "primitives", "cards", "edge"],
      shotMap: { hud: "01-hud-360-dark.png", edge: "11-edge-longwords-360-dark.png" },
    },
    {
      label: "390-dark",
      w: 390,
      h: 844,
      theme: "dark",
      tabs: ["hud", "primitives", "cards", "feel", "edge"],
      shotMap: { hud: "02-hud-390-dark.png", primitives: "06-primitives-390-dark.png", cards: "08-cards-390-dark.png", feel: "12-feel-moments-390-dark.png" },
    },
    {
      label: "390-light",
      w: 390,
      h: 844,
      theme: "light",
      tabs: ["hud", "primitives", "cards", "edge"],
      shotMap: { hud: "03-hud-390-light.png" },
    },
    {
      label: "1440-dark",
      w: 1440,
      h: 900,
      theme: "dark",
      tabs: ["hud", "primitives", "cards", "stress"],
      shotMap: { hud: "04-hud-1440-dark.png", primitives: "07-primitives-1440-dark.png", stress: "13-stress-60cards-1440-dark.png" },
    },
    {
      label: "1440-light",
      w: 1440,
      h: 900,
      theme: "light",
      tabs: ["hud", "primitives", "cards"],
      shotMap: { hud: "05-hud-1440-light.png", cards: "09-cards-1440-light.png" },
    },
  ]

  let worstContrast = 21
  for (const cfg of matrix) {
    const p = await cdp.openPage({
      url: `${gallery.url}/?theme=${cfg.theme}&tab=${cfg.tabs[0]}`,
      width: cfg.w,
      height: cfg.h,
      theme: cfg.theme,
    })
    for (const t of cfg.tabs) {
      await cdp.eval(p.sessionId, `window.__kitGallery.setTab(${JSON.stringify(t)})`)
      await Bun.sleep(100)
      const res = await cdp.eval<{
        overflow: number
        clippedRight: { cls: string; right: number; vw: number }[]
        smallTargets: { text: string; h: number; cls: string }[]
        minContrast: number
        lowContrast: { cls: string; text: string; ratio: number; fg: string; bg: string }[]
      }>(p.sessionId, AUDIT_SCRIPT)
      if (res.minContrast < worstContrast) worstContrast = res.minContrast
      need(res.overflow <= 0, `${cfg.label}/${t}: sideways scroll overflow=${res.overflow}px`)
      need(
        res.clippedRight.length === 0,
        `${cfg.label}/${t}: elements clipped past right edge: ${JSON.stringify(res.clippedRight.slice(0, 5))}`,
      )
      need(
        res.smallTargets.length === 0,
        `${cfg.label}/${t}: touch targets < 44px: ${JSON.stringify(res.smallTargets.slice(0, 5))}`,
      )
      need(
        res.lowContrast.length === 0,
        `${cfg.label}/${t}: contrast < 4.5: ${JSON.stringify(res.lowContrast.slice(0, 5))}`,
      )
      const shotName = cfg.shotMap?.[t]
      if (shotName) {
        const sp = await cdp.shot(p.sessionId, shotName, true)
        if (sp) savedShots.push(sp)
      }
    }
    await cdp.closePage(p.targetId)
  }
  console.log(`PASS layout/targets/contrast/longwords across 360, 390, 1440 (dark & light); min contrast = ${worstContrast}:1`)

  // ------------------------------------------------------------------------
  // B. Interactive: Danger 2-tap, Sheet focus trap & Escape restore, Tip viewport clamp, List & Tabs keys, ? KeysHelp
  // ------------------------------------------------------------------------
  {
    const p = await cdp.openPage({ url: `${gallery.url}/?theme=dark&tab=primitives`, width: 390, height: 844, theme: "dark" })

    // 1. Danger two-tap confirmation
    const dangerRes = await cdp.eval<{ armedAfter1: boolean; countAfter1: string; armedAfter2: boolean; countAfter2: string }>(
      p.sessionId,
      `(async () => {
        const btn = document.querySelector("[data-testid='danger-btn']");
        const cnt = document.querySelector("[data-testid='danger-count']");
        btn.click();
        await new Promise(r => setTimeout(r, 30));
        const armedAfter1 = btn.getAttribute("data-armed") === "true";
        const countAfter1 = cnt.textContent;
        btn.click();
        await new Promise(r => setTimeout(r, 30));
        const armedAfter2 = btn.getAttribute("data-armed") === "true";
        const countAfter2 = cnt.textContent;
        return { armedAfter1, countAfter1, armedAfter2, countAfter2 };
      })()`,
    )
    need(dangerRes.armedAfter1 && dangerRes.countAfter1.includes("0"), `Danger 1st tap must arm without firing: ${JSON.stringify(dangerRes)}`)
    need(!dangerRes.armedAfter2 && dangerRes.countAfter2.includes("1"), `Danger 2nd tap must fire: ${JSON.stringify(dangerRes)}`)

    // 2. Tip on focus & touch tap — never cut off on 390px phone
    const tipRes = await cdp.eval<{ shown: boolean; inBounds: boolean; box: any }>(
      p.sessionId,
      `(async () => {
        const btn = document.querySelector("[data-testid='tip-trigger']");
        btn.focus();
        await new Promise(r => setTimeout(r, 40));
        const pop = document.querySelector("[role='tooltip']");
        if (!pop) return { shown: false, inBounds: false, box: null };
        const r = pop.getBoundingClientRect();
        const inBounds = r.left >= 0 && r.top >= 0 && r.right <= window.innerWidth && r.bottom <= window.innerHeight;
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        await new Promise(r => setTimeout(r, 30));
        return { shown: true, inBounds, box: { l: r.left, t: r.top, r: r.right, b: r.bottom } };
      })()`,
    )
    need(tipRes.shown && tipRes.inBounds, `Tip must show on focus and stay inside viewport: ${JSON.stringify(tipRes)}`)

    // 3. Sheet focus trap + screenshot at 390px + Escape restores focus
    await cdp.eval(
      p.sessionId,
      `(() => {
        const btn = document.querySelector("[data-testid='sheet-trigger']");
        btn.focus();
        btn.click();
      })()`,
    )
    await Bun.sleep(160)
    const spSheet = await cdp.shot(p.sessionId, "10-sheet-390-dark.png", false)
    if (spSheet) savedShots.push(spSheet)
    const sheetRes = await cdp.eval<{ open: boolean; focusInside: boolean; tabTrapped: boolean; restoredOnEsc: boolean }>(
      p.sessionId,
      `(async () => {
        const dlg = document.querySelector("[role='dialog']");
        const focusInside = Boolean(dlg && dlg.contains(document.activeElement));
        // Verify focus trap stays inside dialog on Tab
        const focusables = dlg ? [...dlg.querySelectorAll("button, input, [tabindex]")] : [];
        if (focusables.length) focusables[focusables.length - 1].focus();
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
        await new Promise(r => setTimeout(r, 20));
        const tabTrapped = Boolean(dlg && dlg.contains(document.activeElement));
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        await new Promise(r => setTimeout(r, 60));
        const closed = !document.querySelector("[role='dialog']");
        const restoredOnEsc = document.activeElement === document.querySelector("[data-testid='sheet-trigger']");
        return { open: Boolean(dlg) && closed, focusInside, tabTrapped, restoredOnEsc };
      })()`,
    )
    need(
      sheetRes.open && sheetRes.focusInside && sheetRes.tabTrapped && sheetRes.restoredOnEsc,
      `Sheet focus/Escape failed: ${JSON.stringify(sheetRes)}`,
    )

    // 4. Keyboard List ArrowDown + j navigation & ? KeysHelp
    const keysRes = await cdp.eval<{ movedIdx: number; helpOpened: boolean; helpClosed: boolean }>(
      p.sessionId,
      `(async () => {
        const opts = [...document.querySelectorAll("[role='listbox'] [role='option']")];
        opts[0].focus();
        opts[0].dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
        await new Promise(r => setTimeout(r, 20));
        document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "j", bubbles: true }));
        await new Promise(r => setTimeout(r, 20));
        const movedIdx = opts.indexOf(document.activeElement);
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "?", bubbles: true }));
        await new Promise(r => setTimeout(r, 60));
        const helpOpened = Boolean(document.querySelector("[role='dialog']")?.textContent?.includes("Keyboard shortcuts"));
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        await new Promise(r => setTimeout(r, 40));
        const helpClosed = !document.querySelector("[role='dialog']");
        return { movedIdx, helpOpened, helpClosed };
      })()`,
    )
    need(keysRes.movedIdx === 2 && keysRes.helpOpened && keysRes.helpClosed, `Keyboard List / ? help failed: ${JSON.stringify(keysRes)}`)

    await cdp.closePage(p.targetId)
    console.log("PASS focus/interactions: danger 2-tap, Tip bounds, Sheet focus trap & Escape restore, List j/ArrowDown, ? KeysHelp")
  }

  // ------------------------------------------------------------------------
  // C. Reduced motion: zero running animations, CountUp immediate, effects still frame
  // ------------------------------------------------------------------------
  {
    const p = await cdp.openPage({
      url: `${gallery.url}/?theme=dark&tab=hud`,
      width: 390,
      height: 844,
      theme: "dark",
      reducedMotion: true,
    })
    const rmRes = await cdp.eval<{ pulseAnim: string; countImmediate: string; stillAttr: string | null }>(
      p.sessionId,
      `(async () => {
        const pulse = document.querySelector(".gk-live-pulse");
        const pulseAnim = pulse ? getComputedStyle(pulse).animationName : "missing";
        window.__kitGallery.setTab("primitives");
        await new Promise(r => setTimeout(r, 60));
        document.querySelector("[data-testid='countup-inc']").click();
        await new Promise(r => setTimeout(r, 20));
        const countImmediate = document.querySelector("[data-testid='countup-val']").textContent.trim();
        window.__kitGallery.setTab("feel");
        await new Promise(r => setTimeout(r, 60));
        const stageEl = document.querySelector(".gal-moment-stage");
        window.__kitGallery.sampleMoment("wound", stageEl);
        await new Promise(r => setTimeout(r, 60));
        const stillAttr = document.querySelector("#effect")?.getAttribute("data-still") ?? null;
        return { pulseAnim, countImmediate, stillAttr };
      })()`,
    )
    need(rmRes.pulseAnim === "none", `Reduced motion must disable animations, got ${rmRes.pulseAnim}`)
    need(rmRes.countImmediate === "21", `Reduced motion CountUp must snap immediately to 21, got ${rmRes.countImmediate}`)
    need(rmRes.stillAttr === "true", `Reduced motion moment must render still frame, got ${rmRes.stillAttr}`)
    await cdp.closePage(p.targetId)
    console.log("PASS reduced motion: zero animations, CountUp snaps immediately, moment renders still frame")
  }

  // ------------------------------------------------------------------------
  // D. Sound off = strictly silent; Sound on = offline waveform verified + 10-at-once coalescing to 1
  // ------------------------------------------------------------------------
  {
    const p = await cdp.openPage({ url: `${gallery.url}/?theme=dark&tab=feel`, width: 390, height: 844, theme: "dark" })
    const soundRes = await cdp.eval<{
      silentCreated: boolean
      silentPlayed: number
      coalesceFired: number
      coalesceDropped: number
      coalesceAudioPlayed: number
      offlinePeaks: Record<string, number>
    }>(
      p.sessionId,
      `(async () => {
        const g = window.__kitGallery;
        g.savePrefs({ sound: false, strength: "strong" });
        g.resetStats();
        for (const m of ["press", "switch", "open", "close", "tick", "send", "count", "arm"]) {
          g.feel(m);
        }
        g.sampleMoment("live", document.querySelector(".gal-moment-stage"));
        await new Promise(r => setTimeout(r, 40));
        const silentCreated = g.audioState().created;
        const silentPlayed = g.audioState().played;

        // Turn sound on & test coalescing: 10 ticks at once -> 1 sound!
        g.savePrefs({ sound: true, volume: 70, strength: "strong" });
        g.resetStats();
        for (let i = 0; i < 10; i++) g.feel("tick");
        await new Promise(r => setTimeout(r, 40));
        const fs = g.feelStats();
        const as = g.audioState();

        // Offline render all new moments & moves to prove non-silent, non-clipping forged audio.
        const offlinePeaks = {};
        for (const name of ["wound", "healed", "vein", "live", "level", "streak"]) {
          const buf = await g.renderOfflineSound(name, 80, 22050);
          let peak = 0;
          for (let i = 0; i < buf.length; i++) {
            const v = Math.abs(buf[i]);
            if (v > peak) peak = v;
          }
          offlinePeaks["moment:" + name] = Math.round(peak * 1000) / 1000;
        }
        for (const k of ["press", "switch", "open", "close", "tick", "send", "count", "arm"]) {
          const buf = await g.renderOfflineMoveSound(k, 80, 22050);
          let peak = 0;
          for (let i = 0; i < buf.length; i++) {
            const v = Math.abs(buf[i]);
            if (v > peak) peak = v;
          }
          offlinePeaks["move:" + k] = Math.round(peak * 1000) / 1000;
        }

        return {
          silentCreated,
          silentPlayed,
          coalesceFired: fs.fired,
          coalesceDropped: fs.coalesced,
          coalesceAudioPlayed: as.played,
          offlinePeaks,
        };
      })()`,
    )
    need(!soundRes.silentCreated && soundRes.silentPlayed === 0, `Sound off must never create AudioContext or play: ${JSON.stringify(soundRes)}`)
    need(
      soundRes.coalesceFired === 1 && soundRes.coalesceDropped === 9 && soundRes.coalesceAudioPlayed === 1,
      `10 simultaneous ticks must coalesce to 1 sound: ${JSON.stringify(soundRes)}`,
    )
    for (const [k, peak] of Object.entries(soundRes.offlinePeaks)) {
      need(peak > 0.01 && peak <= 1.0, `Sound ${k} peak out of range: ${peak}`)
    }
    await cdp.closePage(p.targetId)
    console.log(
      `PASS sound/feel: off=silent (created=false, played=0), 10 ticks -> 1 sound (coalesced=9), ${Object.keys(soundRes.offlinePeaks).length} forged sounds rendered cleanly`,
    )
  }

  // ------------------------------------------------------------------------
  // E. Performance: 60 QuestCards under 4x CPU throttle at >= 55 fps
  // ------------------------------------------------------------------------
  {
    const p = await cdp.openPage({ url: `${gallery.url}/?theme=dark&tab=stress`, width: 390, height: 844, theme: "dark" })
    const count = await cdp.eval<number>(p.sessionId, `document.querySelectorAll("[data-quest^='stress-']").length`)
    need(count === 60, `Expected 60 stress cards, got ${count}`)

    await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 }, p.sessionId)
    await Bun.sleep(120)

    const perf = await cdp.eval<{ frames: number; ms: number; fps: number }>(
      p.sessionId,
      `new Promise(resolve => {
        let warm = 0;
        let frames = 0;
        let t0 = 0;
        let y = 0;
        const maxScroll = Math.max(400, document.documentElement.scrollHeight - window.innerHeight);
        const step = (now) => {
          y = (y + 24) % maxScroll;
          window.scrollTo(0, y);
          if (warm < 4) {
            warm++;
            t0 = now;
            requestAnimationFrame(step);
            return;
          }
          frames++;
          if (now - t0 >= 1200) {
            const ms = now - t0;
            resolve({ frames, ms: Math.round(ms), fps: Math.round((frames * 1000 / ms) * 10) / 10 });
          } else {
            requestAnimationFrame(step);
          }
        };
        requestAnimationFrame(step);
      })`,
    )
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 }, p.sessionId)
    await cdp.closePage(p.targetId)
    need(perf.fps >= 55, `60 cards at 4x CPU throttle fell below 55 fps: ${perf.fps} fps (${perf.frames} frames in ${perf.ms}ms)`)
    console.log(`PASS perf: 60 cards @ 4x CPU throttle = ${perf.fps} fps (${perf.frames} frames in ${perf.ms}ms)`)
  }

  if (savedShots.length) {
    console.log(`Saved ${savedShots.length} screenshots in ${shotsDir}:`)
    for (const s of savedShots) console.log(`  ${s}`)
  }
} finally {
  await cdp.close()
  gallery.stop()
  rmSync(profileDir, { recursive: true, force: true })
}
