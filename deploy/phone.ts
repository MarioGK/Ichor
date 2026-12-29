/**
 * Phone test engine and `bun run phone` command.
 * Opens every routed page from `src/web/routes.ts` plus the short list of non-routed pages/panels
 * against real production bundles (no ICHOR_DEV) with real CSP, throwaway DBs (LITTLE, MUCH, EMPTY),
 * cookie auth (owner & member), 360x640 and 390x664 touch viewports, dark & light themes,
 * safe-area insets, reduced motion, open <details>, virtual keyboard height reduction,
 * first-page weight budget (+10% max), Chromium + WebKit (when available), and one proof sheet < 5 MB.
 * `--page NAME` is the short look for a small change: that one routed page, at both phone widths.
 */
import { serviceWorkerSource } from "../src/recovery-style.ts"
import { spawn, type ChildProcess } from "node:child_process"
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { homedir, userInfo } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { canSee, fillRoute, routes, type RouteDef } from "../src/web/routes.ts"
import { findChromium } from "./logo-shots.ts"
import { seedPhoneDb, type SeededDb } from "./phone-data.ts"
import {
  budgetLimits,
  budgetSummary,
  checkBudget,
  formatPhoneReport,
  type BudgetLimits,
  type BudgetSpec,
  type PhoneBudgetSummary,
  type PhoneCliReport,
  type PhoneReportInput,
} from "./phone-weight.ts"
import { interactionChecks, interactions } from "./phone-interactions.ts"
import { PhoneLifecycle, terminate, withPhoneLifecycle } from "./phone-lifecycle.ts"
import { auditMachineGroups, auditServers, betaCgroup, missingServerChecks, type ServerCheck } from "./phone-servers.ts"
import { measureSheet, type SheetLayout } from "./phone-sheet-layout.ts"
import { keyboardChecks } from "./phone-transitions.ts"
import { findWebKit, webKitEnv } from "./phone-webkit.ts"
import { freePort } from "./side.ts"

export const REPO = resolve(import.meta.dir, "..")
export const BUDGET_FILE = join(import.meta.dir, "phone-budget.json")
export const MAX_SHEET_BYTES = 5 * 1024 * 1024

export const NON_ROUTE_PAGES = [
  "locked",
  "no-god",
  "no-workspace",
  "sorry",
  "offline",
  "search",
  "share",
] as const
export type NonRoutePage = (typeof NON_ROUTE_PAGES)[number]

export type FaultKind =
  | "overflow"
  | "clipped"
  | "covered"
  | "target-size"
  | "field-font"
  | "contrast"
  | "keyboard"
  | "error"
  | "route"
  | "budget"

export type PhoneFault = {
  engine: "chromium" | "webkit" | "budget"
  page: string
  context: string
  kind: FaultKind
  detail: string
}

export type PhoneRunOptions = {
  writeSheet?: boolean
  sheetPath?: string
  budgetOverride?: BudgetSpec
  skipWebKit?: boolean
  quiet?: boolean
  /** The name of one route: only that page is checked and pictured. */
  page?: string
}

export type PhoneRunResult = {
  serverChecks: ServerCheck[]
  faults: PhoneFault[]
  sheetPath?: string
  sheetBytes?: number
  sheetTiles?: string[]
  sheetLayout?: SheetLayout
  chromiumRan: boolean
  webkitRan: boolean
  webkitNote: string
  budget: PhoneBudgetSummary
  pagesChecked: number
  elapsedMs: number
}

export { budgetLimits, budgetSummary, checkBudget, findChromium, findWebKit, formatPhoneReport }
export type { BudgetLimits, BudgetSpec, PhoneBudgetSummary, PhoneCliReport, PhoneReportInput }

// --- Server lifecycle (ICHOR_PORT=0, empty ICHOR_ORIGIN, real production bundle + CSP) ---

export type RunningIchor = {
  url: string
  host: string
  port: number
  proc: Bun.Subprocess
  seeded: SeededDb
  stop: () => Promise<void>
}

export async function startIchor(opts: {
  ichorHome: string
  homeDir: string
  seeded: SeededDb
}, life = new PhoneLifecycle()): Promise<RunningIchor> {
  life.check()
  const port = freePort()
  const proc = Bun.spawn([process.execPath, "src/main.ts"], {
    detached: true,
    cwd: REPO,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      PATH: process.env.PATH!,
      HOME: opts.homeDir,
      ICHOR_HOME: opts.ichorHome,
      ICHOR_HOST: "127.0.0.1",
      ICHOR_PORT: String(port),
      ICHOR_OWNER: opts.seeded.ownerEmail,
      ICHOR_EMPTY: "1",
      ...opts.seeded.ts.env,
      ...(opts.seeded.kind === "much" && { ICHOR_CGROUP: betaCgroup(opts.ichorHome) }),
      // No test asks the real quota page.
      QUOTA_URL: "http://127.0.0.1:9",
      // Deliberately leave ICHOR_ORIGIN empty so ours() validates against Host header.
    },
  })

  const stopProc = life.child(proc.pid, proc.exited)
  const closeTs = life.own(() => opts.seeded.ts.close())
  const stop = async () => {
    await stopProc()
    closeTs()
  }
  try {
    const url = await listening(proc)
    const parsed = new URL(url)
    const ok = await fetch(`${url}/health`).then(r => r.ok, () => false)
    if (!ok) throw new Error(`Ichor health check failed at ${url}/health`)
    return { url, host: parsed.hostname, port: Number(parsed.port), proc, seeded: opts.seeded, stop }
  } catch (error) {
    await stop()
    throw error
  }
}

function listening(proc: Bun.ReadableSubprocess) {
  let stderrBuf = ""
  const dec = new TextDecoder()
  ;(async () => {
    const r = proc.stderr.getReader()
    try {
      while (true) {
        const { value, done } = await r.read()
        if (done) break
        stderrBuf += dec.decode(value)
      }
    } catch {}
  })()

  return new Promise<string>((res, rej) => {
    let outBuf = ""
    const timer = setTimeout(() => rej(new Error(`Ichor start timeout. stderr: ${stderrBuf}`)), 60_000)
    ;(async () => {
      const r = proc.stdout.getReader()
      try {
        while (true) {
          const { value, done } = await r.read()
          if (done) break
          outBuf += dec.decode(value)
          const m = outBuf.match(/listens on (http:\/\/[^\s]+)/)
          if (m) {
            clearTimeout(timer)
            res(m[1]!.replace(/\/+$/, ""))
            while (!(await r.read()).done) {}
            return
          }
        }
        clearTimeout(timer)
        rej(new Error(`Ichor exited before listening (code ${proc.exitCode}). stdout: ${outBuf} stderr: ${stderrBuf}`))
      } catch (e) {
        clearTimeout(timer)
        rej(e)
      }
    })()
  })
}

/** Extracts `OFFLINE_HTML` and its CSP header from `src/web/sw.js` and serves it on an ephemeral port. */
export function startOfflineServer(life?: PhoneLifecycle): { url: string; stop: () => void } {
  life?.check()
  const swText = serviceWorkerSource()
  const markMatch = swText.match(/const MARK = `([\s\S]*?)`/)
  const htmlMatch = swText.match(/const OFFLINE_HTML = `([\s\S]*?)`/)
  const cspMatch = swText.match(/"content-security-policy":\s*"([^"]+)"/)
  if (!markMatch || !htmlMatch) throw new Error("Could not extract OFFLINE_HTML from src/web/sw.js")
  const html = htmlMatch[1]!.replace("${MARK}", markMatch[1]!)
  const csp = cspMatch?.[1] ?? "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'"

  const srv = Bun.serve({
    hostname: "127.0.0.1",
    port: freePort(),
    fetch(req) {
      const p = new URL(req.url).pathname
      if (p === "/health") return new Response("offline", { status: 503 })
      return new Response(html, {
        status: 503,
        headers: {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "content-security-policy": csp,
          "x-content-type-options": "nosniff",
          "referrer-policy": "same-origin",
        },
      })
    },
  })
  const close = () => srv.stop(true)
  const stop = life ? life.own(close) : close
  return { url: `http://127.0.0.1:${srv.port}`, stop }
}

// --- Shared bootstrap & in-page audit scripts ---

const BOOTSTRAP_SCRIPT = `(() => {
  if (window.__phoneBootstrapped) return;
  window.__phoneBootstrapped = true;
  window.__phoneURL = location.href;
  window.__phoneErrors = [];
  window.addEventListener("error", e => {
    const msg = e.message || (e.error && e.error.message) || "Script error";
    window.__phoneErrors.push("pageerror: " + msg);
  });
  window.addEventListener("unhandledrejection", e => {
    const r = e.reason;
    window.__phoneErrors.push("unhandledrejection: " + (r && r.message ? r.message : String(r)));
  });
  document.addEventListener("securitypolicyviolation", e => {
    window.__phoneErrors.push("csp: " + e.violatedDirective + " blocked " + (e.blockedURI || "inline"));
  });
  // Block service worker registration cleanly without console/network errors.
  try {
    if ("serviceWorker" in navigator && navigator.serviceWorker) {
      Object.defineProperty(navigator.serviceWorker, "register", {
        value: () => new Promise(() => {}),
        configurable: true,
      });
    }
  } catch {}
  // Helper for WebKit visualViewport height simulation (e.g. search.tsx visualViewport listener).
  window.__setFakeVV = h => {
    const vv = window.visualViewport;
    if (!vv) throw new Error("Missing visualViewport");
    if (h === null) delete vv.height;
    else Object.defineProperty(vv, "height", { configurable: true, value: h });
    vv.dispatchEvent(new Event("resize"));
  };
})();`

/**
 * Builds the in-page audit JS expression for a given theme ("dark" | "light") and viewport size.
 * Returns `{ faults: { kind, detail }[] }`.
 */
export function buildAuditScript(opts: {
  theme: "dark" | "light"
  width: number
  height: number
  openDetails?: boolean
  scrollQuestPane?: boolean
}): string {
  return `(() => {
    const theme = ${JSON.stringify(opts.theme)};
    const vw = window.innerWidth || ${opts.width};
    const vh = window.innerHeight || ${opts.height};
    const faults = [];
    const seen = new Set();
    const add = (kind, detail) => {
      const k = kind + "|" + detail;
      if (seen.has(k)) return;
      seen.add(k);
      faults.push({ kind, detail });
    };

    ${interactionChecks}
    if (${opts.openDetails ? "true" : "false"}) {
      for (const d of document.querySelectorAll("details")) d.open = true;
    }

    const inClosedDetails = el => {
      for (let cur = el; cur && cur.parentElement; cur = cur.parentElement) {
        const p = cur.parentElement;
        if (p.tagName === "DETAILS" && !p.open) {
          const s = p.querySelector(":scope > summary");
          if (!s || !s.contains(el)) return true;
        }
      }
      return false;
    };

    const isHidden = el => {
      if (!el || el.nodeType !== 1) return true;
      if (inClosedDetails(el) || el.closest(".sr-only, [hidden]")) return true;
      const cs = getComputedStyle(el);
      if (cs.display === "none" || cs.visibility === "hidden" || parseFloat(cs.opacity) === 0) return true;
      const r = el.getBoundingClientRect();
      if (r.width < 0.5 || r.height < 0.5) return true;
      return false;
    };

    const describeEl = el => {
      const tag = el.tagName.toLowerCase();
      const cls = typeof el.className === "string" && el.className.trim() ? "." + el.className.trim().split(/\\s+/).slice(0, 2).join(".") : "";
      const txt = (el.getAttribute("aria-label") || el.textContent || el.getAttribute("placeholder") || el.getAttribute("name") || "").trim().replace(/\\s+/g, " ").slice(0, 32);
      return tag + cls + (txt ? " (" + txt + ")" : "");
    };

    // --- (a) Sideways scrolling of page or main containers ---
    const mainSelectors = [
      "html", "body", ".app", "main", "aside", ".page", ".panel", ".mn-scroll", ".gq-scroll", ".ag-scroll", ".gb-panel", ".wd-page", ".sv-page", ".sched-page", ".ghist-column", ".sr-panel", ".sr-body", ".gt-share", ".gt-share-list", ".gt-screen",
      ".rail", ".rail-list", ".chat", ".stream", ".qp-scroll",
      ".search-panel", ".search-body", ".share", ".share-list", ".gate"
    ];
    for (const sel of mainSelectors) {
      for (const el of document.querySelectorAll(sel)) {
        const cs = getComputedStyle(el);
        if (cs.display === "none" || cs.visibility === "hidden") continue;
        if (el.clientWidth === 0) continue;
        if (el.scrollWidth > el.clientWidth + 1) {
          add("overflow", sel + " scrollWidth=" + el.scrollWidth + " > clientWidth=" + el.clientWidth);
        }
      }
    }

    // --- (b) Touch targets under 44px & (d) text fields under 16px ---
    const modalRoot = document.querySelector(".sr-back, .gt-share-back, .gk-sheet-backdrop, dialog[open]");
    const modalOpen = Boolean(modalRoot);
    const auditScope = modalRoot || document;

    const isProseLink = el => {
      if (el.tagName !== "A") return false;
      if (el.classList.contains("button") || el.classList.contains("open-note") || el.classList.contains("quest-title-link") || el.classList.contains("hist-qlink") || el.classList.contains("hist-quest-link") || el.classList.contains("attached") || el.classList.contains("shot") || el.classList.contains("md-quest-ref")) return false;
      if (el.closest(".gt-screen, .care-history, .gt-archive-list")) return false;
      if (el.classList.contains("thread")) return true;
      const proseParent = el.closest("p, small, blockquote, td, dd, .quest-details-threads, .leftover, .thinking, .meta");
      if (!proseParent) return false;
      // A standalone link that is the sole content of a <p> (e.g. sorry page "Sign in again") acts as a button, not running prose.
      const parentText = (proseParent.textContent || "").trim();
      const linkText = (el.textContent || "").trim();
      if (proseParent.tagName === "P" && parentText === linkText && !proseParent.classList.contains("meta")) return false;
      return true;
    };

    const isIconOnly = el => {
      if (el.classList.contains("icon-button") || el.classList.contains("send") || el.classList.contains("hist-back") || el.classList.contains("hist-toggle") || el.classList.contains("way-close") || el.classList.contains("search-clear")) return true;
      if ((el.tagName === "BUTTON" || el.classList.contains("button")) && el.querySelector("svg")) {
        const txt = (el.textContent || "").trim();
        if (!txt) return true;
      }
      return false;
    };

    const targetSel = "button, .button, summary, [role=tab], [role=button], [role=option], select, textarea, input:not([type=hidden]):not([type=range]):not([type=file]), a[href]";
    const interactive = [];
    for (const el of auditScope.querySelectorAll(targetSel)) {
      if (isHidden(el)) continue;
      if (el.tagName === "INPUT" && (el.type === "checkbox" || el.type === "radio")) {
        const lbl = el.closest("label");
        const box = lbl || el;
        const r = box.getBoundingClientRect();
        if (r.height < 43.5) {
          add("target-size", describeEl(box) + " [" + Math.round(r.width) + "x" + Math.round(r.height) + "] < 44px");
        }
        interactive.push(box);
        continue;
      }
      if (el.tagName === "A" && isProseLink(el)) continue;

      const r = el.getBoundingClientRect();
      const icon = isIconOnly(el);
      if (r.height < 43.5 || (icon && r.width < 43.5)) {
        add("target-size", describeEl(el) + " [" + Math.round(r.width) + "x" + Math.round(r.height) + "] < 44px");
      }
      interactive.push(el);

      // Text field font-size >= 16px (prevents iOS Safari auto-zoom)
      const isField = el.tagName === "TEXTAREA" || el.tagName === "SELECT" ||
        (el.tagName === "INPUT" && !["hidden", "checkbox", "radio", "range", "file", "button", "submit", "reset", "color"].includes((el.type || "text").toLowerCase()));
      if (isField) {
        const fs = parseFloat(getComputedStyle(el).fontSize);
        if (Number.isFinite(fs) && fs < 15.95) {
          add("field-font", describeEl(el) + " font-size=" + fs.toFixed(1) + "px < 16px");
        }
      }
    }

    // --- (c) Cut off, outside viewport, or covered (including by bottom bar) ---
    const inHorizScroller = el => Boolean(el.closest("pre, .md-table-wrap, .hist-table-wrap, .way-scroll"));

    const origScrolls = [];
    for (const sc of document.querySelectorAll(".page, .panel, .mn-scroll, .chat, .gq-scroll, .gb-panel, .wd-page, .sv-page, .sched-page, .sr-results, .gt-share-list")) {
      origScrolls.push([sc, sc.scrollTop]);
    }
    const origWinY = window.scrollY;

    const tabbar = document.querySelector(".tabbar");
    const tabbarRect = tabbar && getComputedStyle(tabbar).display !== "none" ? tabbar.getBoundingClientRect() : null;

    const checkHit = (el, label, retryChat = true) => {
      if (modalOpen && modalRoot && !modalRoot.contains(el)) return;
      const r = el.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) return;
      if (!inHorizScroller(el) && (r.left < -1.5 || r.right > vw + 1.5)) {
        add("clipped", label + " horizontal bounds [" + Math.round(r.left) + ".." + Math.round(r.right) + "] outside 0.." + vw);
        return;
      }
      if (r.top < -1.5 || r.bottom > vh + 1.5) {
        add("clipped", label + " vertical bounds [" + Math.round(r.top) + ".." + Math.round(r.bottom) + "] outside 0.." + vh);
        return;
      }
      if (tabbarRect && !tabbar.contains(el) && !el.closest(".sr-back, .gt-share-back, .gk-sheet-backdrop, dialog") && r.bottom > tabbarRect.top + 1.5) {
        add("covered", label + " bottom=" + Math.round(r.bottom) + " overlaps tabbar top=" + Math.round(tabbarRect.top));
        return;
      }
      const cx = Math.min(vw - 1, Math.max(1, r.left + r.width / 2));
      const cy = Math.min(vh - 1, Math.max(1, r.top + r.height / 2));
      const hit = document.elementFromPoint(cx, cy);
      if (hit && hit !== el && !el.contains(hit) && !hit.contains(el)) {
        // Allow label <-> input pairing.
        const lbl = el.closest("label");
        if (lbl && lbl.contains(hit)) return;
        // Both center and end alignment can put a chat action under the
        // floating jump button. Recheck once at the top of the scrollport.
        if (retryChat && el.closest(".chat") && hit.closest(".fresh-controls")) {
          el.scrollIntoView({ block: "start", inline: "nearest" });
          return checkHit(el, label, false);
        }
        add("covered", label + " covered at center by " + describeEl(hit));
      }
    };

    const safeBottom = tabbarRect ? tabbarRect.top - 1.5 : vh - 1.5;
    for (const el of interactive) {
      if (modalOpen && modalRoot && !modalRoot.contains(el)) continue;
      if (!el.closest(".tabbar, .bar-top")) {
        const r0 = el.getBoundingClientRect();
        const inView = r0.width >= 1 && r0.height >= 1 && r0.top >= 1.5 && r0.bottom <= safeBottom && r0.left >= -1.5 && r0.right <= vw + 1.5;
        if (inView) {
          const cx0 = Math.min(vw - 1, Math.max(1, r0.left + r0.width / 2));
          const cy0 = Math.min(vh - 1, Math.max(1, r0.top + r0.height / 2));
          const hit0 = document.elementFromPoint(cx0, cy0);
          // A control clipped by a nested scroller can still have screen
          // coordinates inside the viewport. An ancestor hit needs a scroll.
          if (hit0 && (el.contains(hit0) || el.closest("label")?.contains(hit0))) {
            continue;
          }
        }
        // WPE's scrollIntoView can move the outer shell too, centering
        // each successive control at y=0. Scroll the quest pane itself.
        const pane = ${!!opts.scrollQuestPane} && el.closest(".gq-scroll");
        if (pane && pane.scrollHeight > pane.clientHeight && ["auto", "scroll"].includes(getComputedStyle(pane).overflowY)) {
          const top = pane.getBoundingClientRect().top + pane.clientTop;
          pane.scrollTop += (r0.top + r0.bottom - Math.max(0, top) - Math.min(safeBottom, top + pane.clientHeight)) / 2;
        } else {
          el.scrollIntoView({ block: "center", inline: "nearest" });
        }
        // WebKit can center a control on the top edge after expanding details.
        // Try a real scroll within the visible pane before measuring again.
        const centered = el.getBoundingClientRect();
        if (centered.top < 0 || centered.bottom > vh) {
          for (let p = el.parentElement; p; p = p.parentElement) {
            if (p.scrollHeight <= p.clientHeight || !["auto", "scroll"].includes(getComputedStyle(p).overflowY)) continue;
            const top = p.getBoundingClientRect().top + p.clientTop;
            const start = Math.max(0, top), end = Math.min(safeBottom, top + p.clientHeight);
            if (end > start) p.scrollTop += (centered.top + centered.bottom - start - end) / 2;
            break;
          }
        }
      }
      checkHit(el, describeEl(el));
    }

    // Explicitly scroll the active scroll container to the very bottom and verify the last control against the bottom bar.
    const scrollers = [...document.querySelectorAll(".page, .panel, .mn-scroll, .chat, .gq-scroll, .gb-panel, .wd-page, .sv-page, .sched-page, .sr-results, .gt-share-list")].filter(el => {
      const cs = getComputedStyle(el);
      return cs.display !== "none" && cs.visibility !== "hidden" && el.clientHeight > 0;
    });
    for (const sc of scrollers) {
      if (modalOpen && modalRoot && !modalRoot.contains(sc)) continue;
      void sc.offsetHeight;
      sc.scrollTop = sc.scrollHeight;
      const scRect = sc.getBoundingClientRect();
      const inside = interactive.filter(el => sc.contains(el));
      let lowest = null;
      let lowestBottom = -Infinity;
      for (const el of inside) {
        const b = el.getBoundingClientRect().bottom;
        if (b > lowestBottom) { lowestBottom = b; lowest = el; }
      }
      if (lowest) {
        lowest.scrollIntoView({ block: "end", inline: "nearest" });
        const lr = lowest.getBoundingClientRect();
        // Only check bottom clearance if the lowest control sits within the visible scroll viewport (not scrolled far above in a long read-only tail).
        if (lr.bottom >= scRect.top + 1 && lr.top >= scRect.top - 1) {
          checkHit(lowest, "last control " + describeEl(lowest));
        }
      }
    }

    for (const [sc, top] of origScrolls) sc.scrollTop = top;
    if (origWinY !== window.scrollY) window.scrollTo(0, origWinY);

    // --- (c2) Text clipped by an overflow:hidden/clip parent without ellipsis or line-clamp ---
    const clipRoot = modalOpen && modalRoot ? modalRoot : document.body;
    const clipWalker = document.createTreeWalker(clipRoot, NodeFilter.SHOW_TEXT);
    const clipRange = document.createRange();
    const reportedClip = new Set();
    const clipMeta = new WeakMap();
    const getClipMeta = node => {
      let m = clipMeta.get(node);
      if (m) return m;
      const cs = getComputedStyle(node);
      const srHidden = cs.clip === "rect(0px, 0px, 0px, 0px)" || cs.clip === "rect(0px 0px 0px 0px)" || cs.clipPath === "inset(50%)";
      const ox = cs.overflowX;
      const oy = cs.overflowY;
      const clipsX = ox === "hidden" || ox === "clip";
      const clipsY = oy === "hidden" || oy === "clip";
      const scrollsX = ox === "auto" || ox === "scroll";
      const scrollsY = oy === "auto" || oy === "scroll";
      const fixed = cs.position === "fixed";
      const inline = cs.display === "inline";
      m = { srHidden, ox, oy, clipsX, clipsY, scrollsX, scrollsY, fixed, inline, edges: null, hasEllipsis: false, hasClamp: false };
      if (!srHidden && !inline && (clipsX || clipsY)) {
        const br = node.getBoundingClientRect();
        const bL = parseFloat(cs.borderLeftWidth) || 0;
        const bR = parseFloat(cs.borderRightWidth) || 0;
        const bT = parseFloat(cs.borderTopWidth) || 0;
        const bB = parseFloat(cs.borderBottomWidth) || 0;
        m.edges = { left: br.left + bL, right: br.right - bR, top: br.top + bT, bottom: br.bottom - bB };
        m.hasEllipsis = cs.textOverflow === "ellipsis";
        const clampVal = parseInt(cs.webkitLineClamp || cs.getPropertyValue("-webkit-line-clamp") || cs.lineClamp || "", 10);
        m.hasClamp = Number.isFinite(clampVal) && clampVal > 0;
      }
      clipMeta.set(node, m);
      return m;
    };
    let clipNode;
    while ((clipNode = clipWalker.nextNode())) {
      const txt = (clipNode.nodeValue || "").trim();
      if (!txt) continue;
      const el = clipNode.parentElement;
      if (!el || isHidden(el)) continue;
      if (el.closest("select, textarea, input, svg, script, style, noscript")) continue;

      clipRange.selectNodeContents(clipNode);
      const tr = clipRange.getBoundingClientRect();
      if (tr.width < 0.5 || tr.height < 0.5) continue;

      let checkX = true;
      let checkY = true;
      for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
        if (!checkX && !checkY) break;
        const m = getClipMeta(cur);
        if (m.srHidden) break;
        if (m.scrollsX) checkX = false;
        if (m.scrollsY) checkY = false;

        if (m.edges && ((checkX && m.clipsX) || (checkY && m.clipsY))) {
          if (checkX && m.clipsX) {
            if (m.hasEllipsis) {
              checkX = false;
            } else if (
              (tr.right > m.edges.right + 2 || tr.left < m.edges.left - 2) &&
              (cur.scrollWidth > cur.clientWidth + 1 || m.ox === "clip")
            ) {
              const key = "x|" + describeEl(cur);
              if (!reportedClip.has(key)) {
                reportedClip.add(key);
                add(
                  "clipped",
                  'text "' + txt.slice(0, 28) + '" clipped horizontally by ' + describeEl(cur) +
                  " (scrollWidth=" + cur.scrollWidth + " > clientWidth=" + cur.clientWidth + ")",
                );
              }
              checkX = false;
            }
          }

          if (checkY && m.clipsY) {
            if (m.hasClamp) {
              checkY = false;
            } else if (
              (tr.bottom > m.edges.bottom + 2.5 || tr.top < m.edges.top - 2.5) &&
              (cur.scrollHeight > cur.clientHeight + 1 || m.oy === "clip")
            ) {
              const key = "y|" + describeEl(cur);
              if (!reportedClip.has(key)) {
                reportedClip.add(key);
                add(
                  "clipped",
                  'text "' + txt.slice(0, 28) + '" clipped vertically by ' + describeEl(cur) +
                  " (scrollHeight=" + cur.scrollHeight + " > clientHeight=" + cur.clientHeight + ")",
                );
              }
              checkY = false;
            }
          }
        }

        if (m.fixed) break;
      }
    }

    // --- (e) Contrast >= 4.5:1 (or 3:1 for large text) with stacked backgrounds & opacity ---
    const rootBg = [0, 0, 0, 1]; // Always dark, also on a phone that is set to light.
    let ctx = null;
    const parseColor = str => {
      if (!str || str === "transparent" || str === "none") return [0, 0, 0, 0];
      const m = str.match(/^color\\(\\s*srgb\\s+([^\\s/]+)\\s+([^\\s/]+)\\s+([^\\s/]+)(?:\\s*\\/\\s*([^\\s)]+))?\\s*\\)$/i);
      if (m) {
        const ch = v => v.endsWith("%") ? parseFloat(v) / 100 : parseFloat(v);
        return [ch(m[1]), ch(m[2]), ch(m[3]), m[4] !== undefined ? ch(m[4]) : 1];
      }
      if (!ctx) {
        const c = document.createElement("canvas");
        c.width = 1; c.height = 1;
        ctx = c.getContext("2d", { willReadFrequently: true });
      }
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = "rgba(0,0,0,0)";
      ctx.fillStyle = str;
      ctx.fillRect(0, 0, 1, 1);
      const d = ctx.getImageData(0, 0, 1, 1).data;
      return [d[0] / 255, d[1] / 255, d[2] / 255, d[3] / 255];
    };
    const over = (fg, bg) => {
      const a = Math.max(0, Math.min(1, fg[3]));
      const outA = a + bg[3] * (1 - a);
      if (outA <= 0) return [0, 0, 0, 0];
      return [
        (fg[0] * a + bg[0] * bg[3] * (1 - a)) / outA,
        (fg[1] * a + bg[1] * bg[3] * (1 - a)) / outA,
        (fg[2] * a + bg[2] * bg[3] * (1 - a)) / outA,
        outA,
      ];
    };
    const lin = c => {
      const v = Math.max(0, Math.min(1, c));
      return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
    };
    const lum = rgb => 0.2126 * lin(rgb[0]) + 0.7152 * lin(rgb[1]) + 0.722 * 0 + 0.0722 * lin(rgb[2]);
    const ratio = (a, b) => {
      const l1 = lum(a), l2 = lum(b);
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    };
    const effBg = el => {
      const chain = [];
      for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) chain.push(cur);
      chain.reverse();
      let bg = rootBg, op = 1;
      for (const node of chain) {
        const cs = getComputedStyle(node);
        const localOp = Number.isFinite(parseFloat(cs.opacity)) ? parseFloat(cs.opacity) : 1;
        const c = parseColor(cs.backgroundColor);
        if (c[3] > 0) bg = over([c[0], c[1], c[2], c[3] * op * localOp], bg);
        op *= localOp;
      }
      return { bg, op };
    };

    const contrastRoot = modalOpen && modalRoot ? modalRoot : document.body;
    const walker = document.createTreeWalker(contrastRoot, NodeFilter.SHOW_TEXT);
    const checkedEls = new Set();
    let tn;
    let textCount = 0;
    while ((tn = walker.nextNode()) && textCount < 600) {
      const txt = (tn.nodeValue || "").trim();
      if (!txt) continue;
      const el = tn.parentElement;
      if (!el || checkedEls.has(el)) continue;
      checkedEls.add(el);
      if (isHidden(el)) continue;
      const cs = getComputedStyle(el);
      // Skip background-clip:text gradient numerals (transparent text painted via gradient).
      const bgClip = cs.backgroundClip || cs.webkitBackgroundClip || "";
      if (bgClip === "text") continue;
      textCount++;
      const { bg, op } = effBg(el);
      const rawFg = parseColor(cs.color);
      if (rawFg[3] === 0) continue;
      const fg = over([rawFg[0], rawFg[1], rawFg[2], rawFg[3] * op], bg);
      const cr = ratio(fg, bg);
      const fs = parseFloat(cs.fontSize) || 14;
      const fw = parseInt(cs.fontWeight, 10) || 400;
      const isLarge = fs >= 24 || (fs >= 18.66 && fw >= 700);
      const minCr = isLarge ? 3.0 : 4.5;
      if (cr < minCr) {
        add("contrast", describeEl(el) + ' "' + txt.slice(0, 28) + '" ratio=' + cr.toFixed(2) + " < " + minCr);
      }
    }

    return { faults };
  })()`
}

/** Finds up to 5 distinct visible text fields on the current page for keyboard testing. */
const FIND_FIELDS_SCRIPT = `(() => {
  const modalRoot = document.querySelector(".sr-back, .gt-share-back, .gk-sheet-backdrop, dialog[open]");
  const scope = modalRoot || document.body;
  const inClosed = el => {
    for (let cur = el; cur && cur.parentElement; cur = cur.parentElement) {
      const p = cur.parentElement;
      if (p.tagName === "DETAILS" && !p.open) {
        const s = p.querySelector(":scope > summary");
        if (!s || !s.contains(el)) return true;
      }
    }
    return false;
  };
  const out = [];
  const seenKeys = new Set();
  const els = scope.querySelectorAll("textarea, input:not([type=hidden]):not([type=checkbox]):not([type=radio]):not([type=range]):not([type=file]):not([type=button]):not([type=submit]):not([type=reset]):not([type=color])");
  let idx = 0;
  for (const el of els) {
    const myIdx = idx++;
    if (inClosed(el) || el.closest(".sr-only, [hidden]") || el.disabled || el.readOnly) continue;
    const cs = getComputedStyle(el);
    if (cs.display === "none" || cs.visibility === "hidden") continue;
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) continue;
    // Deduplicate repeating fields (e.g. multiple Leader cards with Name/Field inputs).
    const formCls = el.closest("form, .joined, .sr-head, .leader, .tier, section")?.className || "";
    const key = el.tagName + "|" + (el.getAttribute("name") || el.getAttribute("aria-label") || el.className || "") + "|" + formCls;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    out.push({ idx: myIdx, label: el.getAttribute("aria-label") || el.getAttribute("name") || el.getAttribute("placeholder") || el.tagName.toLowerCase() });
    if (out.length >= 6) break;
  }
  return out;
})()`

/** Focuses field `idx`, checks visibility inside remaining height `remH`, and checks its send/submit button. */
function buildKeyboardCheckScript(idx: number, remH: number, width: number): string {
  return `(() => {
    const modalRoot = document.querySelector(".sr-back, .gt-share-back, .gk-sheet-backdrop, dialog[open]");
    const scope = modalRoot || document.body;
    const els = scope.querySelectorAll("textarea, input:not([type=hidden]):not([type=checkbox]):not([type=radio]):not([type=range]):not([type=file]):not([type=button]):not([type=submit]):not([type=reset]):not([type=color])");
    const el = els[${idx}];
    if (!el) return { ok: true, faults: [] };
    el.focus();
    el.scrollIntoView({ block: "center", inline: "nearest" });
    // A box that sticks to the bottom moves while it is scrolled to; a browser keeps following the field.
    for (let i = 0; i < 3 && el.getBoundingClientRect().bottom > ${remH}; i++) el.scrollIntoView({ block: "end", inline: "nearest" });
    const faults = [];
    const vh = Math.min(window.innerHeight || ${remH}, ${remH});
    const vw = window.innerWidth || ${width};
    const desc = e => e.tagName.toLowerCase() + (e.className ? "." + String(e.className).trim().split(/\\s+/)[0] : "") + " (" + (e.getAttribute("aria-label") || e.textContent || e.getAttribute("placeholder") || e.getAttribute("name") || "").trim().slice(0, 28) + ")";

    const r = el.getBoundingClientRect();
    if (r.top < -1 || r.bottom > vh + 1 || r.left < -1 || r.right > vw + 1) {
      faults.push("field " + desc(el) + " bounds [" + Math.round(r.top) + ".." + Math.round(r.bottom) + "] outside remaining height 0.." + vh);
    } else {
      const cx = Math.min(vw - 1, Math.max(1, r.left + r.width / 2));
      const cy = Math.min(vh - 1, Math.max(1, r.top + r.height / 2));
      const hit = document.elementFromPoint(cx, cy);
      if (hit && hit !== el && !el.contains(hit) && !hit.contains(el)) {
        faults.push("field " + desc(el) + " covered with keyboard open by " + desc(hit));
      }
    }

    // Find the send/submit button associated with this field (same .write, .joined, .search-head, or form).
    const nearBox = el.closest(".write, .joined, .sr-head");
    const form = el.closest("form");
    let sendBtn = null;
    if (nearBox) {
      sendBtn = nearBox.querySelector("button.send, button.go, button[type=submit], button:not(.icon-button):not(.sr-clear), button:last-of-type");
    } else if (form) {
      sendBtn = form.querySelector("button.send, button.go, button[type=submit], button:not([type=button])");
    }
    if (sendBtn && getComputedStyle(sendBtn).display !== "none") {
      // A form can scroll inside the viewport (Quota). Only scroll containers
      // a person can scroll, then check the actual hit target as usual.
      if (!nearBox) {
        for (let p = sendBtn.parentElement; p; p = p.parentElement) {
          if (p.scrollHeight <= p.clientHeight || !["auto", "scroll"].includes(getComputedStyle(p).overflowY)) continue;
          const top = p.getBoundingClientRect().top + p.clientTop;
          const b = sendBtn.getBoundingClientRect();
          if (b.bottom > top + p.clientHeight) p.scrollTop += b.bottom - top - p.clientHeight;
          else if (b.top < top) p.scrollTop += b.top - top;
        }
      }
      const br0 = sendBtn.getBoundingClientRect();
      if (!nearBox && (br0.top < -1 || br0.bottom > vh + 1)) {
        sendBtn.scrollIntoView({ block: "nearest", inline: "nearest" });
      }
      const br = sendBtn.getBoundingClientRect();
      if (br.width > 0 && br.height > 0) {
        if (br.top < -1 || br.bottom > vh + 1 || br.left < -1 || br.right > vw + 1) {
          faults.push("send button " + desc(sendBtn) + " bounds [" + Math.round(br.top) + ".." + Math.round(br.bottom) + "] outside remaining height 0.." + vh);
        } else {
          const cx = Math.min(vw - 1, Math.max(1, br.left + br.width / 2));
          const cy = Math.min(vh - 1, Math.max(1, br.top + br.height / 2));
          const hit = document.elementFromPoint(cx, cy);
          if (hit && hit !== sendBtn && !sendBtn.contains(hit) && !hit.contains(sendBtn)) {
            faults.push("send button " + desc(sendBtn) + " covered with keyboard open by " + desc(hit));
          }
        }
      }
    }
    return { ok: faults.length === 0, faults };
  })()`
}

// --- Unified Page Handle for Chromium (CDP) and WebKit (inspector-pipe) ---

export type PageHandle = {
  engine: "chromium" | "webkit"
  touchTap?(x: number, y: number): Promise<void>
  desktopPage?: () => Promise<PageHandle>
  setCookie(name: string, value: string, url: string): Promise<void>
  clearCookies(): Promise<void>
  setViewport(width: number, height: number, theme: "dark" | "light", safeArea?: boolean, mobile?: boolean): Promise<void>
  navigate(url: string): Promise<void>
  eval<T = any>(expression: string): Promise<T>
  waitFor(expr: string, label: string, ms?: number): Promise<void>
  setFakeVisualViewport?(height: number | null): Promise<void>
  syncLayoutViewport?(keyboardHeight?: number): Promise<void>
  screenshot?(): Promise<Buffer>
  /** A picture in WebKit, for a test that asks for it. The sheet is made from Chromium alone. */
  picture?(): Promise<Buffer>
  takeErrors(): Promise<string[]>
  clearErrors(): Promise<void>
  close(): Promise<void>
}

// --- Chromium CDP Driver ---

export class ChromiumBrowser {
  private ws: WebSocket
  private nextId = 1
  private pending = new Map<number, { ok: (v: any) => void; fail: (e: Error) => void }>()
  private listeners = new Map<string, (method: string, params: any) => void>()

  private constructor(private stop: () => Promise<void>, ws: WebSocket) {
    this.ws = ws
    ws.onmessage = ev => {
      const m = JSON.parse(String(ev.data))
      if (typeof m.id === "number" && this.pending.has(m.id)) {
        const p = this.pending.get(m.id)!
        this.pending.delete(m.id)
        if (m.error) p.fail(new Error(m.error.message))
        else p.ok(m.result)
      } else if (m.method && m.sessionId) {
        this.listeners.get(m.sessionId)?.(m.method, m.params)
      }
    }
  }

  static async launch(chromeBin: string, tmpDir: string, life = new PhoneLifecycle()): Promise<ChromiumBrowser> {
    life.check()
    const profileDir = join(tmpDir, `chrome-${Math.random().toString(36).slice(2)}`)
    mkdirSync(profileDir, { recursive: true })
    let proc: Bun.ReadableSubprocess | undefined
    const stop = life.own(async () => {
      if (proc) await terminate(proc.pid, proc.exited)
      rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    })
    try {
      const isHeadlessShell = basename(chromeBin).includes("headless")
      proc = Bun.spawn([
        chromeBin,
        ...(isHeadlessShell ? [] : ["--headless=new"]),
        "--remote-debugging-port=0",
        "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage", "--hide-scrollbars",
        "--no-first-run", "--no-default-browser-check",
        `--user-data-dir=${profileDir}`,
      ], { detached: true, stdout: "pipe", stderr: "pipe" })
      return await ChromiumBrowser.connect(proc, stop)
    } catch (error) {
      await stop()
      throw error
    }
  }

  private static async connect(proc: Bun.ReadableSubprocess, stop: () => Promise<void>) {
    const wsUrl = await new Promise<string>((res, rej) => {
      let buf = ""
      const dec = new TextDecoder()
      const timer = setTimeout(() => rej(new Error("Chromium CDP startup timeout")), 15_000)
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
          rej(new Error(`Chromium exited early: ${buf}`))
        } catch (e) {
          clearTimeout(timer)
          rej(e)
        }
      })()
    })

    const ws = new WebSocket(wsUrl)
    await new Promise<void>((ok, fail) => {
      ws.onopen = () => ok()
      ws.onerror = () => fail(new Error("Chromium CDP WebSocket connection failed"))
    })
    return new ChromiumBrowser(stop, ws)
  }

  send<T = any>(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<T> {
    return new Promise((ok, fail) => {
      const id = this.nextId++
      this.pending.set(id, { ok, fail })
      this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }))
    })
  }

  async newPage(opts: { ignoreHttpErrors?: boolean } = {}): Promise<PageHandle> {
    const { browserContextId } = await this.send<{ browserContextId: string }>("Target.createBrowserContext", {})
    const { targetId } = await this.send<{ targetId: string }>("Target.createTarget", { url: "about:blank", browserContextId })
    const { sessionId } = await this.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true })
    const cdp = <T = any>(m: string, p: Record<string, unknown> = {}) => this.send<T>(m, p, sessionId)

    const errors: string[] = []
    this.listeners.set(sessionId, (method, params) => {
      if (method === "Runtime.exceptionThrown") {
        const ex = params.exceptionDetails
        errors.push(`exception: ${ex?.exception?.description ?? ex?.text ?? "unknown"}`)
      } else if (method === "Runtime.consoleAPICalled" && params.type === "error") {
        const msg = (params.args ?? []).map((a: any) => a.value ?? a.description ?? "").join(" ")
        if (opts.ignoreHttpErrors && /(?:status of|response code:)\s*(401|403|404|503)|Failed to load resource|WebSocket/.test(msg)) return
        errors.push(`console.error: ${msg}`)
      } else if (method === "Log.entryAdded" && params.entry?.level === "error") {
        const msg = String(params.entry.text ?? "")
        if (opts.ignoreHttpErrors && /(?:status of|response code:)\s*(401|403|404|503)|Failed to load resource|WebSocket/.test(msg)) return
        errors.push(`log.error: ${msg}`)
      }
    })

    await cdp("Page.enable")
    await cdp("Runtime.enable")
    await cdp("Log.enable")
    await cdp("Network.enable")
    await cdp("Page.addScriptToEvaluateOnNewDocument", { source: BOOTSTRAP_SCRIPT })

    const evalFn = async <T = any>(expression: string): Promise<T> => {
      const r = await cdp<any>("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text)
      return r.result?.value as T
    }

    return {
      engine: "chromium",
      async touchTap(x, y) {
        await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] })
        await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] })
      },
      async setCookie(name, value, url) {
        await cdp("Network.setCookie", { name, value, url, path: "/", httpOnly: true, sameSite: "Lax" })
      },
      async clearCookies() {
        await cdp("Network.clearBrowserCookies")
      },
      async setViewport(width, height, theme, safeArea = false, mobile = true) {
        await cdp("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile })
        await cdp("Emulation.setTouchEmulationEnabled", { enabled: mobile, maxTouchPoints: 5 })
        await cdp("Emulation.setEmulatedMedia", {
          features: [
            { name: "prefers-color-scheme", value: theme },
            { name: "prefers-reduced-motion", value: "reduce" },
          ],
        })
        try {
          await cdp("Emulation.setSafeAreaInsetsOverride", {
            insets: safeArea
              ? { top: 47, bottom: 34, left: 0, right: 0 }
              : { top: 0, bottom: 0, left: 0, right: 0 },
          })
        } catch {}
      },
      async navigate(url) {
        await cdp("Page.navigate", { url })
      },
      eval: evalFn,
      async waitFor(expr, label, ms = 25_000) {
        const end = Date.now() + ms
        while (Date.now() < end) {
          if (await evalFn<boolean>(`Boolean(${expr})`)) return
          await Bun.sleep(30)
        }
        throw new Error(`Chromium timed out waiting for: ${label}`)
      },
      async setFakeVisualViewport(height) {
        await evalFn(`window.__setFakeVV(${height === null ? "null" : height})`)
      },
      async screenshot() {
        const { data } = await cdp<{ data: string }>("Page.captureScreenshot", { format: "png" })
        return Buffer.from(data, "base64")
      },
      async takeErrors() {
        const pageErrs = await evalFn<string[]>(`(() => { const a = (window.__phoneErrors || []).slice(); window.__phoneErrors = []; return a; })()`).catch(() => [])
        const out = [...errors, ...pageErrs]
        errors.length = 0
        return out
      },
      async clearErrors() {
        errors.length = 0
        await evalFn(`window.__phoneErrors = []`).catch(() => {})
      },
      close: async () => {
        this.listeners.delete(sessionId)
        await this.send("Target.closeTarget", { targetId }).catch(() => {})
        await this.send("Target.disposeBrowserContext", { browserContextId }).catch(() => {})
      },
    }
  }

  async close() {
    try { this.ws.close() } catch {}
    await this.stop()
  }
}

// --- WebKit Inspector-Pipe Driver (zero npm dependencies!) ---

const WEBKIT_TIMEOUT = 45_000

export class WebKitBrowser {
  private writer: NodeJS.WritableStream
  private nextId = 1
  private pending = new Map<number, { ok: (v: any) => void; fail: (e: Error) => void; targetId?: string }>()
  private pageTargets = new Map<string, string>()
  private initializing = new Map<string, Promise<Error | undefined>>()
  private pageErrors = new Map<string, string[]>()
  private pageIgnoreHttp = new Map<string, boolean>()
  private pagePrefs = new Map<string, { width: number; height: number; mobile: boolean; theme: "dark" | "light" }>()

  private constructor(proc: ChildProcess, private stop: () => Promise<void>) {
    this.writer = proc.stdio[3] as NodeJS.WritableStream
    const reader = proc.stdio[4] as NodeJS.ReadableStream
    const disconnected = (error: Error) => {
      for (const call of this.pending.values()) call.fail(error)
      this.pending.clear()
    }
    this.writer.on("error", disconnected)
    reader.on("error", disconnected)
    let buf = Buffer.alloc(0)
    reader.on("data", (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk])
      for (;;) {
        const idx = buf.indexOf(0)
        if (idx === -1) break
        const raw = buf.subarray(0, idx).toString("utf8")
        buf = buf.subarray(idx + 1)
        const msg = JSON.parse(raw)
        if (msg.method === "Target.dispatchMessageFromTarget") {
          const inner = JSON.parse(msg.params.message)
          if (typeof inner.id === "number" && this.pending.has(inner.id)) {
            const p = this.pending.get(inner.id)!
            this.pending.delete(inner.id)
            if (inner.error) p.fail(new Error(inner.error.message))
            else p.ok(inner.result)
          } else if (inner.method === "Console.messageAdded" && inner.params?.message?.level === "error") {
            const ppid = msg.pageProxyId as string
            const text = String(inner.params.message.text ?? "")
            // Safari/WebKit logs a viewport warning for interactive-widget=resizes-content (intended for Chromium).
            if (text.includes('Viewport argument key "interactive-widget"')) continue
            if (this.pageIgnoreHttp.get(ppid) && /503|404|401|403|Failed to load resource|WebSocket/.test(text)) continue
            const arr = this.pageErrors.get(ppid)
            if (arr) arr.push(`console.error: ${text}`)
          }
          continue
        }
        if (typeof msg.id === "number" && this.pending.has(msg.id)) {
          const p = this.pending.get(msg.id)!
          this.pending.delete(msg.id)
          if (msg.error) p.fail(new Error(msg.error.message))
          else p.ok(msg.result)
        } else if (msg.method === "Target.targetCreated" && msg.params?.targetInfo?.type === "page") {
          const ppid = msg.pageProxyId as string
          const tid = msg.params.targetInfo.targetId as string
          const isProvisional = Boolean(msg.params.targetInfo.isProvisional)
          if (!isProvisional) this.pageTargets.set(ppid, tid)
          const ready = this.initTarget(ppid, tid, Boolean(msg.params.targetInfo.isPaused))
          this.initializing.set(tid, ready.then(() => undefined, e => new Error(`WebKit target ${tid}: ${e}`)))
        } else if (msg.method === "Target.didCommitProvisionalTarget") {
          const ppid = msg.pageProxyId as string
          const tid = msg.params.newTargetId as string
          const oldTid = msg.params.oldTargetId as string | undefined
          this.pageTargets.set(ppid, tid)
          if (oldTid) this.failTarget(oldTid, "WebKit target replaced by navigation")
          if (oldTid) this.initializing.delete(oldTid)
        } else if (msg.method === "Target.targetDestroyed") {
          const tid = msg.params?.targetId as string | undefined
          if (tid) {
            if (this.pageTargets.get(msg.pageProxyId) === tid) this.pageTargets.delete(msg.pageProxyId)
            this.initializing.delete(tid)
            this.failTarget(tid, "WebKit target destroyed")
          }
        }
      }
    })
  }

  private async initTarget(pageProxyId: string, targetId: string, paused: boolean) {
    const prefs = this.pagePrefs.get(pageProxyId) ?? { theme: "dark", mobile: true }
    try {
      await this.sendToTargetId(pageProxyId, targetId, "Page.enable")
      // Only Page.enable must precede Runtime. Queue the independent commands
      // together so a busy inspector can process them in one batch before resume.
      const send = (method: string, params = {}) => this.sendToTargetId(pageProxyId, targetId, method, params)
      await Promise.all([
        send("Runtime.enable"),
        send("Console.enable"),
        send("Page.setBootstrapScript", { source: BOOTSTRAP_SCRIPT }),
        send("Page.setTouchEmulationEnabled", { enabled: prefs.mobile }),
        send("Page.overrideUserPreference", {
          name: "PrefersColorScheme",
          value: prefs.theme === "light" ? "Light" : "Dark",
        }),
        send("Page.overrideUserPreference", { name: "PrefersReducedMotion", value: "Reduce" }),
      ])
    } finally {
      if (paused) await this.send("Target.resume", { targetId }, { pageProxyId })
    }
  }

  static async launch(webkitBin: string, life = new PhoneLifecycle()): Promise<WebKitBrowser> {
    life.check()
    const env = webKitEnv(webkitBin)
    // Nix puts playbin and wavparse outside GStreamer's core plugin directory.
    if (webkitBin.startsWith("/nix/store/") && !env.GST_PLUGIN_PATH_1_0 && !env.GST_PLUGIN_PATH) {
      const plugins = readdirSync("/nix/store")
        .filter(name => /-gst-plugins-(base|good)-[\d.]+$/.test(name))
        .map(name => join("/nix/store", name, "lib/gstreamer-1.0"))
        .filter(dir => existsSync(dir))
      if (plugins.length) env.GST_PLUGIN_PATH_1_0 = plugins.join(":")
    }
    const proc = spawn(webkitBin, ["--inspector-pipe", "--headless", "--no-startup-window"], {
      detached: true,
      // Only the inspector pipes are read. Media diagnostics must never block WebKit.
      stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"],
      env,
    })
    const exited = new Promise<void>(resolve => {
      proc.once("exit", () => resolve())
      proc.on("error", () => { if (!proc.pid) resolve() })
    })
    if (!proc.pid) throw new Error("WebKit failed to spawn")
    const pid = proc.pid
    const stop = life.own(async () => {
      try { (proc.stdio[3] as NodeJS.WritableStream | null)?.end() } catch {}
      try { (proc.stdio[4] as (NodeJS.ReadableStream & { destroy?: () => void }) | null)?.destroy?.() } catch {}
      await terminate(pid, exited)
    })
    try {
      const b = new WebKitBrowser(proc, stop)
      // send already bounds the inspector handshake by WEBKIT_TIMEOUT, including cold starts.
      await Promise.race([
        b.send("Playwright.enable"),
        exited.then(() => { throw new Error("WebKit exited during startup") }),
      ])
      return b
    } catch (error) {
      await stop()
      throw error
    }
  }

  private send<T = any>(method: string, params: Record<string, unknown> = {}, extra: Record<string, unknown> = {}): Promise<T> {
    return new Promise((ok, fail) => {
      const id = this.nextId++
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) fail(new Error(`WebKit ${method} timeout`))
      }, WEBKIT_TIMEOUT)
      timer.unref()
      this.pending.set(id, {
        ok: value => { clearTimeout(timer); ok(value) },
        fail: error => { clearTimeout(timer); fail(error) },
      })
      this.writer.write(JSON.stringify({ id, method, params, ...extra }) + "\0")
    })
  }

  private failTarget(targetId: string, reason: string) {
    for (const [id, p] of this.pending) {
      if (p.targetId === targetId) {
        this.pending.delete(id)
        p.fail(new Error(reason))
      }
    }
  }

  private sendToTargetId<T = any>(pageProxyId: string, targetId: string, method: string, params: Record<string, unknown> = {}): Promise<T> {
    return new Promise((ok, fail) => {
      const id = this.nextId++
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) fail(new Error(`WebKit ${method} timeout on ${pageProxyId}/${targetId} after ${WEBKIT_TIMEOUT}ms`))
      }, WEBKIT_TIMEOUT)
      this.pending.set(id, {
        targetId,
        ok: v => { clearTimeout(timer); ok(v) },
        fail: e => { clearTimeout(timer); fail(e) },
      })
      this.send("Target.sendMessageToTarget", {
        targetId, message: JSON.stringify({ id, method, params }),
      }, { pageProxyId }).catch(error => {
        if (this.pending.delete(id)) {
          clearTimeout(timer)
          fail(error)
        }
      })
    })
  }

  private async currentTarget(pageProxyId: string) {
    // Give a busy browser time to announce the target before setup begins.
    const end = Date.now() + WEBKIT_TIMEOUT
    while (Date.now() < end) {
      const id = this.pageTargets.get(pageProxyId)
      const ready = id && this.initializing.get(id)
      if (id && ready) {
        // The creation deadline only covers discovery. Each inspector command
        // already has its own bounded timeout naming the operation that stalled.
        const error = await ready
        if (this.pageTargets.get(pageProxyId) !== id) continue
        if (error) throw error
        return id
      }
      await Bun.sleep(20)
    }
    throw new Error(`WebKit targetCreated timeout for ${pageProxyId} after ${WEBKIT_TIMEOUT}ms`)
  }

  private async sendTarget<T = any>(pageProxyId: string, method: string, params: Record<string, unknown> = {}): Promise<T> {
    const id = await this.currentTarget(pageProxyId)
    const result = await this.sendToTargetId<T>(pageProxyId, id, method, params)
    if (this.pageTargets.get(pageProxyId) !== id) throw new Error(`WebKit target replaced during ${method}`)
    return result
  }

  async newPage(opts: { ignoreHttpErrors?: boolean; active?: boolean } = {}): Promise<PageHandle> {
    // Only retry an unused blank page. Never replay navigation or an audit action.
    try {
      return await this.openPage(opts)
    } catch (error) {
      if (!/WebKit .*timeout/.test(String(error))) throw error
      console.warn(`${error}. Retrying WebKit setup once in a fresh context.`)
      return this.openPage(opts)
    }
  }

  private async openPage(opts: { ignoreHttpErrors?: boolean; active?: boolean }): Promise<PageHandle> {
    const { browserContextId } = await this.send<{ browserContextId: string }>("Playwright.createContext", {})
    const discard = () => this.send("Playwright.deleteContext", { browserContextId }).catch(() => {})
    const { pageProxyId } = await this.send<{ pageProxyId: string }>("Playwright.createPage", { browserContextId })
      .catch(async error => { await discard(); throw error })
    this.pageErrors.set(pageProxyId, [])
    this.pageIgnoreHttp.set(pageProxyId, !!opts.ignoreHttpErrors)
    this.pagePrefs.set(pageProxyId, { width: 390, height: 664, mobile: true, theme: "dark" })

    const close = async () => {
      this.pageErrors.delete(pageProxyId)
      this.pageIgnoreHttp.delete(pageProxyId)
      this.initializing.delete(this.pageTargets.get(pageProxyId) ?? "")
      this.pageTargets.delete(pageProxyId)
      this.pagePrefs.delete(pageProxyId)
      await discard()
    }
    try {
      if (opts.active) await this.send("Emulation.setActiveAndFocused", { active: true }, { pageProxyId })
      await this.sendTarget(pageProxyId, "Runtime.evaluate", { expression: "1", returnByValue: true })
    } catch (error) {
      await close()
      throw error
    }

    const evalFn = async <T = any>(expression: string): Promise<T> => {
      const r = await this.sendTarget<any>(pageProxyId, "Runtime.evaluate", {
        expression,
        // WebKit requires user activation for the play() inside a simulated tap.
        emulateUserGesture: expression.includes(".click()"),
        returnByValue: true,
        doNotPauseOnExceptionsAndMuteConsole: false,
      })
      if (r.wasThrown) throw new Error(r.result?.description ?? r.result?.value ?? "WebKit eval error")
      return r.result?.value as T
    }

    const waitFor = async (expr: string, label: string, ms = 25_000) => {
      const end = Date.now() + ms
      let lastError: unknown
      while (Date.now() < end) {
        try {
          if (await evalFn<boolean>(`Boolean(${expr})`)) return
        } catch (error) {
          lastError = error
        }
        await Bun.sleep(40)
      }
      const state = await evalFn<unknown[]>(`[location.href, document.readyState, document.querySelector(".gt-screen")?.dataset.gate,
        ...(window.__phoneErrors || [])]`).catch(e => [String(e)])
      const errors = this.pageErrors.get(pageProxyId) ?? []
      throw new Error(`WebKit timed out waiting for: ${label} (target ${this.pageTargets.get(pageProxyId)}, ${state}` +
        `${lastError ? ", " + lastError : ""}${errors.length ? ", " + errors.join(", ") : ""})`)
    }

    const self = this
    return {
      engine: "webkit",
      desktopPage: () => self.newPage(),
      async touchTap(x, y) {
        await self.send("Input.dispatchTapEvent", { x, y, modifiers: 0 }, { pageProxyId })
      },
      async setCookie(name, value, url) {
        const u = new URL(url)
        await self.send("Playwright.setCookies", {
          browserContextId,
          cookies: [{
            name,
            value,
            domain: u.hostname,
            path: "/",
            httpOnly: true,
            secure: u.protocol === "https:",
            sameSite: "Lax",
            session: true,
          }],
        })
      },
      async clearCookies() {
        await self.send("Playwright.deleteAllCookies", { browserContextId })
        const end = Date.now() + 4000
        while ((await self.send("Playwright.getAllCookies", { browserContextId })).cookies.length) {
          if (Date.now() >= end) throw new Error("WebKit still has cookies after clearing the context")
          await Bun.sleep(40)
        }
      },
      async setViewport(width, height, theme, _safeArea, mobile = true) {
        const previous = self.pagePrefs.get(pageProxyId)
        self.pagePrefs.set(pageProxyId, { width, height, mobile, theme })
        const resize = (w: number, fixedLayout = mobile) => self.send("Emulation.setDeviceMetricsOverride", {
          width: w, height, fixedLayout, deviceScaleFactor: 1,
        }, { pageProxyId })
        await resize(width)
        // WPE can acknowledge a height-only change while retaining the old
        // visual viewport. Recompute it at the requested height in a fluid
        // layout, then restore mobile emulation before auditing any controls.
        // With chat or the folder editor focused, force reflow on both keyboard
        // transitions. The 100dvh shell can lag even after innerHeight changes.
        if (previous?.width === width && previous.height !== height &&
            await evalFn(`document.activeElement?.matches(".gchat textarea, .folder-editor textarea") ||
              (!!document.querySelector(".sr-panel") && Math.round(visualViewport.height) !== ${height})`)) {
          const dimensions = (w: number) => `innerWidth === ${w} && innerHeight === ${height} &&
            Math.round(visualViewport.width) === ${w} && Math.round(visualViewport.height) === ${height}`
          try {
            await resize(width + 1, false)
            await waitFor(dimensions(width + 1), "WebKit visual viewport reflow", 4000)
            // Restore both dimensions before switching layout modes. WPE can
            // otherwise leave the visual width one pixel wider than the page.
            await resize(width, false)
            await waitFor(dimensions(width), "WebKit visual viewport width", 4000)
          } finally {
            await resize(width)
          }
          await waitFor(dimensions(width), "WebKit mobile viewport", 4000)
        }
        await self.sendTarget(pageProxyId, "Page.setTouchEmulationEnabled", { enabled: mobile })
        await self.sendTarget(pageProxyId, "Page.overrideUserPreference", {
          name: "PrefersColorScheme",
          value: theme === "light" ? "Light" : "Dark",
        })
        await self.sendTarget(pageProxyId, "Page.overrideUserPreference", {
          name: "PrefersReducedMotion",
          value: "Reduce",
        })
      },
      async navigate(url) {
        // A reload after changing cookies can have the same URL and the same target.
        await evalFn("window.__phoneLeaving = true")
        await self.send("Playwright.navigate", { pageProxyId, url })
        const wanted = JSON.stringify(new URL(url).href)
        // Ichor rewrites deep links with replaceState. Use the address at bootstrap.
        await waitFor(`!window.__phoneLeaving && document.readyState !== "loading" &&
          (window.__phoneURL === ${wanted} || location.href === ${wanted})`, `new document ${url}`)
        await evalFn(BOOTSTRAP_SCRIPT)
        await waitFor("window.__phoneBootstrapped && typeof window.__setFakeVV === 'function'", "phone bootstrap")
        const prefs = self.pagePrefs.get(pageProxyId)!
        await self.send("Emulation.setDeviceMetricsOverride", {
          width: prefs.width, height: prefs.height, fixedLayout: prefs.mobile, deviceScaleFactor: 1,
        }, { pageProxyId })
      },
      eval: evalFn,
      waitFor,
      async syncLayoutViewport(keyboardHeight) {
        const { width, height, mobile } = self.pagePrefs.get(pageProxyId)!
        // While typing, WebKit can retain the pre-keyboard 100dvh or report
        // zero. Check both the layout and the actual keyboard-sized shell.
        // A visual-only keyboard leaves the layout at its original height.
        if (keyboardHeight !== undefined) {
          await waitFor(`(() => {
            const field = document.activeElement
            if (!field?.matches(".gchat textarea, .folder-editor textarea")) return false
            const shell = field.closest(".app")?.getBoundingClientRect()
            const visual = Math.round(visualViewport.height)
            return innerWidth === ${width} && innerHeight === ${height} &&
              document.documentElement.clientHeight === ${height} &&
              Math.round(visualViewport.width) === ${width} &&
              visual === ${keyboardHeight} &&
              shell && Math.round(shell.height) === visual && Math.round(shell.width) === ${width}
          })()`, `WebKit ${width}x${height} writing viewport`, 4000).catch(async error => {
            const sizes = await evalFn(`[innerWidth, innerHeight, document.documentElement.clientHeight,
              visualViewport.width, visualViewport.height, document.activeElement?.tagName,
              document.activeElement?.closest(".app")?.getBoundingClientRect().width,
              document.activeElement?.closest(".app")?.getBoundingClientRect().height]`)
            throw new Error(`${error} (layout, client height, visual viewport, focus, shell: ${sizes})`)
          })
          return
        }
        const ready = (w: number, h: number) => `(() => {
          if (innerWidth !== ${w} || innerHeight !== ${h}) return false;
          // After keyboard dismissal WPE can size a newly inserted fixed probe
          // differently from the 100dvh shell that contains Workspace options.
          const menu = document.querySelector(".gchat .fresh-phone-menu");
          if (menu?.getClientRects().length && !document.activeElement?.matches(".gchat textarea")) {
            const shell = menu.closest(".app").getBoundingClientRect();
            return document.documentElement.clientHeight === ${h} &&
              Math.round(visualViewport.width) === ${w} && Math.round(visualViewport.height) === ${h} &&
              Math.round(shell.width) === ${w} && Math.round(shell.height) === ${h};
          }
          const probe = document.createElement("div");
          probe.style.cssText = "all:initial;position:fixed;visibility:hidden;width:0;height:100dvh";
          document.body.append(probe);
          try { return Math.round(probe.getBoundingClientRect().height) === ${h}; }
          finally { probe.remove(); }
        })()`
        if (await evalFn(ready(width, height))) return
        // WPE can acknowledge the layout resize while keeping the previous
        // dynamic viewport. Force a distinct mobile size before restoring
        // the requested one using the metrics command supported by both WPE builds.
        const resize = (w: number, h: number, fixedLayout: boolean) => self.send("Emulation.setDeviceMetricsOverride", {
          width: w, height: h, fixedLayout, deviceScaleFactor: 1,
        }, { pageProxyId })
        try {
          await resize(width + 1, height + 1, false)
          await waitFor(`innerWidth === ${width + 1} && innerHeight === ${height + 1}`, "WebKit fluid reflow", 4000)
          await resize(width, height, false)
          await waitFor(`innerWidth === ${width} && innerHeight === ${height}`, "WebKit fluid size", 4000)
          // Re-enter fixed layout with a real size change, not just a mode flip.
          await resize(width + 1, height + 1, mobile)
          await waitFor(`innerWidth === ${width + 1} && innerHeight === ${height + 1}`, "WebKit viewport reset", 4000)
        } finally {
          await resize(width, height, mobile)
        }
        await waitFor(ready(width, height), `WebKit ${width}x${height} CSS viewport`, 4000).catch(async error => {
          const sizes = await evalFn(`[innerWidth, innerHeight, visualViewport.width, visualViewport.height,
            document.querySelector(".app")?.getBoundingClientRect().height]`)
          throw new Error(`${error} (layout, visual viewport, app height: ${sizes})`)
        })
      },
      async picture() {
        const { width, height } = self.pagePrefs.get(pageProxyId)!
        const r = await self.sendTarget<{ dataURL: string }>(pageProxyId, "Page.snapshotRect", { x: 0, y: 0, width, height, coordinateSystem: "Viewport" })
        return Buffer.from(r.dataURL.split(",")[1]!, "base64")
      },
      async setFakeVisualViewport(height) {
        await evalFn(`window.__setFakeVV(${height === null ? "null" : height})`)
      },
      async takeErrors() {
        const pageErrs = await evalFn<string[]>(`(() => { const a = (window.__phoneErrors || []).slice(); window.__phoneErrors = []; return a; })()`).catch(e => [`WebKit could not read page errors: ${e}`])
        const arr = self.pageErrors.get(pageProxyId) ?? []
        const out = [...arr, ...pageErrs]
        arr.length = 0
        return out
      },
      async clearErrors() {
        const arr = self.pageErrors.get(pageProxyId)
        if (arr) arr.length = 0
        await evalFn(`window.__phoneErrors = []`).catch(() => {})
      },
      close,
    }
  }

  async close() {
    try { await Promise.race([this.send("Playwright.close"), Bun.sleep(400)]) } catch {}
    await this.stop()
  }
}

// --- Route verification helpers ---

export function pageRoute(name: string): RouteDef | undefined {
  return routes.find(r => r.name === name)
}

function noPage(name: string): string {
  return `No page is named ${name}. Pages: ${routes.map(r => r.name).join(", ")}`
}

export function hashForRoute(def: RouteDef, seeded: SeededDb): string {
  const values: Record<string, string | undefined> = {
    workspace: seeded.placeholders.workspace,
    quest: seeded.placeholders.quest,
    thread: seeded.placeholders.thread,
    turn: seeded.placeholders.turn,
    file: seeded.placeholders.file,
    entry: seeded.placeholders.entry,
  }
  const filled = fillRoute(def.pattern, values)
  return filled ? `#${filled}` : "#"
}

export function waitExprForRoute(
  def: Pick<RouteDef, "page" | "view"> & { name: string },
  opts?: { folderEmpty?: boolean },
): string {
  const base = `document.querySelector(".app")?.getAttribute("data-page") === ${JSON.stringify(def.page)} && document.querySelector(".app")?.getAttribute("data-view") === ${JSON.stringify(def.view)}`
  switch (def.name) {
    case "home":
      return `Boolean(document.querySelector(".app[data-page=world] .wd-page")) || ${base} && Boolean(document.querySelector(".chatpane, .hello, .gt-inline-wrap"))`
    case "workspace-home":
    case "workspace-chat":
      return `${base} && Boolean(document.querySelector(".chatpane, .hello, .gt-inline-wrap"))`
    case "menu":
      return `${base} && Boolean(document.querySelector(".mn-rail .mn-row, .mn-rail .mn-foot"))`
    case "workspace-board":
      return `${base} && document.querySelector('.gb-topbar-tabs [role=tab][aria-selected=true]')?.textContent?.startsWith("Quests") === true`
    case "workspace-todo":
      return `${base} && document.querySelector('.gb-topbar-tabs [role=tab][aria-selected=true]')?.textContent?.startsWith("To-do") === true`
    case "workspace-leaders":
      return `${base} && document.querySelector('.gb-topbar-tabs [role=tab][aria-selected=true]')?.textContent?.startsWith("Heroes") === true`
    case "workspace-trophies":
      return `${base} && document.querySelector('.gb-topbar-tabs [role=tab][aria-selected=true]')?.textContent?.startsWith("Trophies") === true`
    case "workspace-history":
      return `${base} && Boolean(document.querySelector(".hist-page, .ghist-column"))`
    case "workspace-quest":
      return `${base} && Boolean(document.querySelector(".gq-page .gq-board"))`
    case "workspace-agent":
    case "room-agent":
    case "workspace-god":
      return `${base} && Boolean(document.querySelector(".agentpage [data-agent-view][data-role] .ag-scroll"))`
    case "workspace-setup":
      return `${base} && Boolean(document.querySelector(".st-side .st-tab"))`
    case "servers":
      return `${base} && Boolean(document.querySelector(".sv-page .sv-body"))`
    case "inbox":
    case "inbox-entry":
      return `${base} && Boolean(document.querySelector(".ib-page .ib-list, .ib-page .ib-empty"))`
    case "quota":
      return `${base} && Boolean(document.querySelector(".qf-page iframe[data-here], .qf-page [role=alert] button, .qf-left section, .qf-left .qf-dim + .qf-dim:not([role])"))`
    case "skills":
      return `${base} && !document.querySelector(".sk-loading") && Boolean(document.querySelector(".si-library, .sk-empty"))`
    case "folder":
      return opts?.folderEmpty
        ? `${base} && !document.querySelector(".folder-loading") && Boolean(document.querySelector(".folder-group, .folder-empty"))`
        : `${base} && !document.querySelector(".folder-loading") && Boolean(document.querySelector(".folder-group"))`
    case "folder-file":
      return opts?.folderEmpty
        ? `${base} && !document.querySelector(".folder-loading") && Boolean(document.querySelector(".folder-card, .folder-empty"))`
        : `${base} && !document.querySelector(".folder-loading") && Boolean(document.querySelector(".folder-card"))`
    case "schedules":
      return `${base} && Boolean(document.querySelector(".sched-page .sched-card"))`
    case "settings-effects":
      return `${base} && Boolean(document.querySelector(".fx-lists"))`
    case "settings":
      return `${base} && Boolean(document.querySelector(".st-side .st-tab"))`
    default:
      return base
  }
}

// --- First-page weight budget measurement ---

export async function measureFirstPageWeight(baseUrl: string): Promise<{ rawBytes: number; gzipBytes: number; files: string[] }> {
  const htmlRes = await fetch(`${baseUrl}/`)
  if (!htmlRes.ok) throw new Error(`GET / returned ${htmlRes.status}`)
  const htmlBytes = new Uint8Array(await htmlRes.arrayBuffer())
  const htmlText = new TextDecoder().decode(htmlBytes)

  // Collect every initial asset referenced directly by the first page HTML (scripts, stylesheets, icon).
  const urls = new Set<string>(["/"])
  for (const m of htmlText.matchAll(/<(?:script[^>]+src|link[^>]+rel="(?:stylesheet|icon)"[^>]+href)="([^"]+)"/gi)) {
    const u = m[1]!
    if (u.startsWith("/")) urls.add(u)
  }

  let rawBytes = htmlBytes.byteLength
  let gzipBytes = Bun.gzipSync(htmlBytes).byteLength
  const files = ["/"]
  for (const u of urls) {
    if (u === "/") continue
    const r = await fetch(`${baseUrl}${u}`)
    if (!r.ok) throw new Error(`First-page asset ${u} returned ${r.status}`)
    const bytes = new Uint8Array(await r.arrayBuffer())
    rawBytes += bytes.byteLength
    gzipBytes += Bun.gzipSync(bytes).byteLength
    files.push(u)
  }
  return { rawBytes, gzipBytes, files }
}

export function loadBudget(): BudgetSpec {
  if (!existsSync(BUDGET_FILE)) {
    throw new Error(`Missing ${BUDGET_FILE}. Run with --update-budget or create it.`)
  }
  return JSON.parse(readFileSync(BUDGET_FILE, "utf8")) as BudgetSpec
}

// --- Audit runner for one page state ---

export async function auditPage(
  page: PageHandle,
  opts: {
    pageName: string
    context: string
    width: number
    height: number
    theme: "dark" | "light"
    safeArea?: boolean
    openDetails?: boolean
    checkKeyboard?: boolean
    testVisualViewport?: boolean
    keyboardHeight?: number
  },
): Promise<PhoneFault[]> {
  const faults: PhoneFault[] = []
  await page.syncLayoutViewport?.(opts.keyboardHeight)
  const res = await page.eval<{ faults: { kind: FaultKind; detail: string }[] }>(
    buildAuditScript({
      theme: opts.theme, width: opts.width, height: opts.height, openDetails: opts.openDetails,
      scrollQuestPane: page.engine === "webkit" && opts.openDetails && opts.pageName.startsWith("golive-"),
    }),
  )
  for (const f of res.faults) {
    faults.push({ engine: page.engine, page: opts.pageName, context: opts.context, kind: f.kind, detail: f.detail })
  }

  if (opts.checkKeyboard || opts.testVisualViewport) {
    const fields = opts.checkKeyboard ? await page.eval<{ idx: number; label: string }[]>(FIND_FIELDS_SCRIPT) : []
    faults.push(...await keyboardChecks(page, opts, fields, buildKeyboardCheckScript))
  }

  const errs = await page.takeErrors()
  for (const e of errs) {
    faults.push({ engine: page.engine, page: opts.pageName, context: opts.context, kind: "error", detail: e })
  }
  return faults
}

// --- Proof sheet composer ---

type SheetPanel = { label: string; png: Buffer; viewport?: { width: number; height: number } }

async function composeSheet(browser: ChromiumBrowser, panels: SheetPanel[], tmpDir: string, outPath: string, shown = "owner &amp; member, dark &amp; light") {
  const cols = Math.min(8, panels.length)
  const focused = !!panels[0]?.viewport
  const gap = 12
  const pad = 20
  const widths = Array.from({ length: cols }, (_, i) => panels[i]!.viewport?.width ?? 210)
  const totalW = pad * 2 + widths.reduce((sum, w) => sum + w, 0) + (cols - 1) * gap

  const imgPaths: { label: string; href: string }[] = []
  for (let i = 0; i < panels.length; i++) {
    const p = join(tmpDir, `tile-${i}.png`)
    writeFileSync(p, panels[i]!.png)
    imgPaths.push({ label: panels[i]!.label, href: pathToFileURL(p).href })
  }

  const esc = (s: string) => s.replace(/[&<>"]/g, c => `&#${c.charCodeAt(0)};`)
  const html = `<!doctype html><meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1"><style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    html, body { background: #101217; color: #eceef3; font: 12px/1.3 system-ui, sans-serif; overflow: hidden; }
    body { width: ${totalW}px; padding: ${pad}px; display: grid; gap: 10px; align-content: start; }
    h1 { font-size: 16px; font-weight: 650; height: 32px; display: flex; align-items: center; }
    .grid { display: grid; grid-template-columns: ${widths.map(w => w + "px").join(" ")}; gap: ${gap}px; }
    figure { display: grid; grid-template-columns: minmax(0, 1fr); align-content: start; min-width: 0; gap: 4px; }
    ${focused ? `
    figcaption { font: 600 15px/21px system-ui, sans-serif; overflow-wrap: anywhere; }
    img { display: block; width: 100%; height: auto; }
    ` : `
    figcaption { font-size: 11px; color: #b5bac7; font-weight: 600; height: 18px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    img { width: 210px; height: 358px; object-fit: contain; object-position: top; border-radius: 10px; border: 1px solid #2b2f3a; display: block; background: #000; }
    `}
  </style><body><h1>Ichor Phone Proof Sheet (${shown}, ${panels.length} tiles)</h1><div class="grid">${
    imgPaths.map(p => `<figure><figcaption>${esc(p.label)}</figcaption><img src="${p.href}"></figure>`).join("")
  }</div></body>`

  const htmlFile = join(tmpDir, "phone-sheet.html")
  writeFileSync(htmlFile, html)

  const page = await browser.newPage()
  try {
    // This tab uses mobile emulation too. The viewport meta tag prevents shrink-to-fit.
    await page.setViewport(totalW, panels[0]?.viewport?.height ?? 800, "dark")
    await page.navigate(pathToFileURL(htmlFile).href)
    await page.waitFor(`document.images.length === ${panels.length} && Array.from(document.images).every(i => i.complete && i.naturalWidth > 0)`, "sheet images loaded", 10_000)
    const height = await page.eval<number>(`(async () => {
      await Promise.all(Array.from(document.images, i => i.decode()))
      await document.fonts.ready
      return Math.ceil(document.body.getBoundingClientRect().height)
    })()`)
    await page.setViewport(totalW, height, "dark")
    const sheetLayout = await measureSheet(page)
    const png = await page.screenshot!()
    mkdirSync(dirname(outPath), { recursive: true })
    writeFileSync(outPath, png)
    return { sheetBytes: statSync(outPath).size, sheetLayout }
  } finally {
    await page.close()
  }
}

// --- Full Phone Check Runner ---

function defaultSheetPath(): string {
  let home = process.env.HOME || homedir()
  try {
    // If HOME is a temp dir (e.g. during deploy/tests.ts), keep output inside HOME so tests never pollute real home.
    if (!home) home = userInfo().homedir
  } catch {}
  return join(home, "ichor", "shots", "phone-sheet.png")
}

async function runRoutedMatrix(opts: {
  page: PageHandle
  server: RunningIchor
  role: "owner" | "member"
  datasetLabel: string
  width: number
  height: number
  theme: "dark" | "light"
  safeArea: boolean
  openDetails: boolean
  checkKeyboard: boolean
  capturePanels?: SheetPanel[]
  interactionPanels?: SheetPanel[]
  verifyMemberBlocks?: boolean
  only?: string
  serverChecks?: ServerCheck[]
}): Promise<{ faults: PhoneFault[]; checked: number }> {
  const { page, server, role, datasetLabel, width, height, theme, safeArea, openDetails, checkKeyboard, capturePanels, verifyMemberBlocks, only } = opts
  const faults: PhoneFault[] = []
  let checked = 0
  const member = role === "member"
  const token = member ? server.seeded.memberToken : server.seeded.ownerToken

  await page.clearCookies()
  await page.setCookie("ichor", token, server.url)
  await page.setViewport(width, height, theme, safeArea)
  await page.navigate(`${server.url}/`)
  await page.waitFor(`document.querySelector(".app") && document.querySelector(".tabbar")`, `${datasetLabel} ${role} shell`)
  // Ensure WebSocket connection was accepted (empty ICHOR_ORIGIN check).
  await page.waitFor(`!document.querySelector(".notices p[role=alert]")`, `${datasetLabel} ${role} socket open`)
  await page.clearErrors()

  const allowedRoutes = routes.filter(r => canSee(r.name, false, member) && (!only || r.name === only))
  let afterWriting = false
  for (const def of allowedRoutes) {
    const hash = hashForRoute(def, server.seeded)
    // WPE can retain keyboard geometry even after the visual height override
    // is gone. Start the next route in a new document after writing or editing.
    if (page.engine === "webkit" && (afterWriting ||
        await page.eval('Object.hasOwn(visualViewport, "height")'))) {
      const href = new URL("/", server.url)
      href.searchParams.set("phone-route", def.name)
      href.hash = hash
      await page.navigate(href.href)
    } else {
      await page.eval(`location.hash = ${JSON.stringify(hash)}`)
    }
    afterWriting = false
    const ctx = `${datasetLabel} ${role} ${width}x${height} ${theme}${openDetails ? " +details" : ""}`
    const waitExpr = waitExprForRoute(def, { folderEmpty: !server.seeded.hasFolder })
    try {
      await page.waitFor(waitExpr, `${def.name} (${ctx})`, 20_000)
    } catch (e) {
      faults.push({
        engine: page.engine,
        page: def.name,
        context: ctx,
        kind: "route",
        detail: e instanceof Error ? e.message : String(e),
      })
      continue
    }
    await Bun.sleep(20)
    if (def.name === "folder" || def.name === "folder-file") {
      const stillLoading = await page.eval<boolean>(`Boolean(document.querySelector(".folder-loading"))`)
      if (stillLoading) {
        faults.push({
          engine: page.engine,
          page: def.name,
          context: ctx,
          kind: "route",
          detail: `${def.name} is still showing .folder-loading when audited`,
        })
      }
    }
    if (def.name === "home" && datasetLabel === "much") {
      const hasNews = await page.eval<boolean>(`Boolean(document.querySelector("[data-news] .nw-row"))`)
      if (!hasNews) {
        faults.push({
          engine: page.engine,
          page: def.name,
          context: ctx,
          kind: "route",
          detail: "All Gods shows no Since you left card",
        })
      }
    }
    checked++
    if (def.name === "servers" && opts.serverChecks) {
      faults.push(...await auditServers(opts, opts.serverChecks))
    }

    if (capturePanels && page.screenshot) {
      // Reset scroll and wait two animation frames so the tile is fully painted before capturing.
      await page.eval(`(() => { for (const s of document.querySelectorAll(".page, .panel, .mn-scroll, .gq-scroll, .ag-scroll, .gb-panel, .wd-page, .sv-page, .stream")) s.scrollTop = 0; return new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))); })()`)
      capturePanels.push({ label: `${role}: ${def.name} (${theme})`, png: await page.screenshot() })
    }

    const res = await auditPage(page, {
      pageName: def.name,
      context: ctx,
      width,
      height,
      theme,
      safeArea,
      openDetails,
      checkKeyboard,
    })
    faults.push(...res)
    if (!member && datasetLabel === "much" && ["workspace-chat", "folder-file", "quota"].includes(def.name)) {
      const extra = await interactions({
        ...opts, capturePanels: only ? capturePanels : opts.interactionPanels,
      }, def.name, auditPage)
      faults.push(...extra.faults)
      checked += extra.checked
      // Both interactions simulate a keyboard even when checkKeyboard is off.
      afterWriting = def.name === "workspace-chat" || def.name === "folder-file"
    }
  }

  // Open and audit the made-up pre-"Go live" quests (harmless, payments, data, unsure, reading, long).
  if (!only && role === "owner" && server.seeded.goLiveQuests?.length) {
    const ws = server.seeded.placeholders.workspace
    for (const item of server.seeded.goLiveQuests) {
      const hash = `#w/${ws}/quest/${item.id}`
      const pageName = `golive-${item.key}`
      const ctx = `${datasetLabel} ${role} ${width}x${height} ${theme}${openDetails ? " +details" : ""}`
      await page.eval(`location.hash = ${JSON.stringify(hash)}`)
      try {
        await page.waitFor(
          `document.querySelector(".gq-page")?.getAttribute("data-quest") === ${JSON.stringify(item.id)} && Boolean(document.querySelector('[data-golive-card="true"]'))`,
          `${pageName} (${ctx})`,
          20_000,
        )
        if (page.engine === "webkit" && openDetails) {
          // Opening proof details changes the height of the card. Measure
          // after layout settles, including lazy content mounted on toggle.
          await page.eval(`window.__questLayout = null;
            for (const d of document.querySelectorAll(".gq-scroll details")) d.open = true`)
          await page.syncLayoutViewport?.()
          await page.waitFor(`(() => {
            const pane = document.querySelector(".gq-scroll")
            if (!pane?.clientHeight) return false
            const previous = window.__questLayout
            window.__questLayout = JSON.stringify([pane.getBoundingClientRect(), pane.scrollHeight])
            return previous === window.__questLayout
          })()`, `expanded ${pageName} layout`, 4000)
        } else await Bun.sleep(20)
      } catch (e) {
        faults.push({
          engine: page.engine,
          page: pageName,
          context: ctx,
          kind: "route",
          detail: e instanceof Error ? e.message : String(e),
        })
        continue
      }
      checked++
      if (capturePanels && page.screenshot && (item.key === "harmless" || item.key === "payments" || item.key === "data")) {
        await page.eval(`(() => { for (const s of document.querySelectorAll(".gq-scroll")) s.scrollTop = 0; return new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))); })()`)
        capturePanels.push({ label: `${role}: ${pageName} (${theme})`, png: await page.screenshot() })
      }
      faults.push(...await auditPage(page, {
        pageName,
        context: ctx,
        width,
        height,
        theme,
        safeArea,
        openDetails,
        checkKeyboard: false,
      }))
    }
  }

  // A member cannot open the pages that are only the owner's.
  if (member && verifyMemberBlocks) {
    const ownerOnly = routes.filter(r => !canSee(r.name, false, true))
    for (const def of ownerOnly) {
      const hash = hashForRoute(def, server.seeded)
      await page.eval(`location.hash = ${JSON.stringify(hash)}`)
      await Bun.sleep(80)
      const state = await page.eval<{ page: string | null; view: string | null; hasLogo: boolean; hasServers: boolean; hasFolder: boolean; hasInbox: boolean; hasQuestPage: boolean; hasAgentPage: boolean; hasHistory: boolean; hasChat: boolean }>(`({
        page: document.querySelector(".app")?.getAttribute("data-page") ?? null,
        view: document.querySelector(".app")?.getAttribute("data-view") ?? null,
        hasLogo: Boolean(document.querySelector(".logo-section")),
        hasServers: Boolean(document.querySelector(".sv-body")),
        hasInbox: Boolean(document.querySelector(".ib-page, .ib-item, .mn-inbox")),
        hasFolder: Boolean(document.querySelector(".folder-group, .folder-card, .folder-off")),
        hasQuestPage: Boolean(document.querySelector(".gq-page")),
        hasAgentPage: Boolean(document.querySelector(".agentpage, [data-agent-view]")),
        hasHistory: Boolean(document.querySelector(".hist-page, .ghist-column")),
        hasChat: Boolean(document.querySelector(".chatpane")),
      })`)
      const leaked =
        ((def.name === "workspace-home" || def.name === "workspace-chat") && state.hasChat) ||
        (def.name === "servers" && (state.page === "servers" || state.hasServers)) ||
        (def.page === "inbox" && (state.page === "inbox" || state.hasInbox)) ||
        ((def.name === "folder" || def.name === "folder-file") && (state.page === "folder" || state.hasFolder)) ||
        (def.name === "workspace-setup" && (state.page === "setup" || state.hasLogo)) ||
        (def.name === "workspace-history" && (state.page === "history" || state.hasHistory)) ||
        (def.name === "workspace-quest" && (state.view === "quest" || state.hasQuestPage)) ||
        ((def.name === "workspace-agent" || def.name === "workspace-god") && state.hasAgentPage) ||
        ((def.name === "workspace-board" || def.name === "workspace-todo" || def.name === "workspace-leaders" || def.name === "workspace-trophies") && state.view === "board") ||
        ((def.page !== "chat" || def.view !== "chat") && state.page === def.page && state.view === def.view)
      if (leaked) {
        faults.push({
          engine: page.engine,
          page: def.name,
          context: `${datasetLabel} member block check`,
          kind: "route",
          detail: `member opened owner-only route ${def.name} (${JSON.stringify(state)})`,
        })
      }
    }
  }

  return { faults, checked }
}

async function runNonRouteChecks(opts: {
  page: PageHandle
  httpErrorsPage: PageHandle
  much: RunningIchor
  empty: RunningIchor
  offlineUrl: string
  width: number
  height: number
  theme: "dark" | "light"
  safeArea: boolean
  capturePanels?: SheetPanel[]
}): Promise<{ faults: PhoneFault[]; checked: number }> {
  const { page, httpErrorsPage, much, empty, offlineUrl, width, height, theme, safeArea, capturePanels } = opts
  const faults: PhoneFault[] = []
  let checked = 0
  const ctx = `${width}x${height} ${theme}`

  // 1. locked (sign-in gate)
  await httpErrorsPage.clearCookies()
  await httpErrorsPage.setViewport(width, height, theme, safeArea)
  await httpErrorsPage.clearErrors()
  await httpErrorsPage.navigate(`${much.url}/`)
  await httpErrorsPage.waitFor(`document.querySelector('.gt-screen[data-gate="locked"] a.gk-btn')?.getBoundingClientRect().height > 0
    && innerWidth === ${width} && innerHeight === ${height}`, `locked gate (${ctx})`)
  checked++
  if (capturePanels && httpErrorsPage.screenshot) capturePanels.push({ label: `locked (${theme})`, png: await httpErrorsPage.screenshot() })
  faults.push(...await auditPage(httpErrorsPage, { pageName: "locked", context: ctx, width, height, theme, safeArea }))

  // 2. no-god (signed in, but nobody has added this person to a God)
  await httpErrorsPage.clearCookies()
  await httpErrorsPage.setCookie("ichor", much.seeded.noGodToken, much.url)
  await httpErrorsPage.navigate(`${much.url}/`)
  await httpErrorsPage.waitFor(`document.querySelector(".gt-stage h2")?.textContent?.includes("No God yet")`, `no-god gate (${ctx})`)
  await Bun.sleep(40)
  await httpErrorsPage.clearErrors()
  checked++
  if (capturePanels && httpErrorsPage.screenshot) capturePanels.push({ label: `no-god (${theme})`, png: await httpErrorsPage.screenshot() })
  faults.push(...await auditPage(httpErrorsPage, { pageName: "no-god", context: ctx, width, height, theme, safeArea }))

  // 3. sorry page (src/auth.ts)
  await httpErrorsPage.clearCookies()
  await httpErrorsPage.navigate(`${much.url}/join/invalid-phone-token`)
  await httpErrorsPage.waitFor(`document.querySelector("h1")?.textContent === "Ichor" && document.querySelector('a[href="/auth/login"]')`, `sorry page (${ctx})`)
  await Bun.sleep(40)
  await httpErrorsPage.clearErrors()
  checked++
  if (capturePanels && httpErrorsPage.screenshot) capturePanels.push({ label: `sorry (${theme})`, png: await httpErrorsPage.screenshot() })
  faults.push(...await auditPage(httpErrorsPage, { pageName: "sorry", context: ctx, width, height, theme, safeArea }))

  // 4. offline page (src/web/sw.js)
  await httpErrorsPage.navigate(`${offlineUrl}/`)
  await httpErrorsPage.waitFor(`document.querySelector("button#try")`, `offline page (${ctx})`)
  await Bun.sleep(40)
  await httpErrorsPage.clearErrors()
  checked++
  if (capturePanels && httpErrorsPage.screenshot) capturePanels.push({ label: `offline (${theme})`, png: await httpErrorsPage.screenshot() })
  faults.push(...await auditPage(httpErrorsPage, { pageName: "offline", context: ctx, width, height, theme, safeArea }))

  // 5. no-workspace (owner with empty DB)
  await page.clearCookies()
  await page.setCookie("ichor", empty.seeded.ownerToken, empty.url)
  await page.setViewport(width, height, theme, safeArea)
  await page.navigate(`${empty.url}/`)
  await page.waitFor(`document.querySelector(".gt-stage h2")?.textContent?.includes("Wake your first God")`, `no-workspace (${ctx})`)
  await Bun.sleep(40)
  await page.clearErrors()
  checked++
  if (capturePanels && page.screenshot) capturePanels.push({ label: `no-workspace (${theme})`, png: await page.screenshot() })
  faults.push(...await auditPage(page, { pageName: "no-workspace", context: ctx, width, height, theme, safeArea, checkKeyboard: true }))

  // 6. search panel (with real results in MUCH)
  await page.clearCookies()
  await page.setCookie("ichor", much.seeded.ownerToken, much.url)
  await page.setViewport(width, height, theme, safeArea)
  await page.navigate(`${much.url}/#w/${much.seeded.placeholders.workspace}/chat`)
  await page.waitFor(`document.querySelector(".chatpane")`, `lantern chat before search (${ctx})`)
  await page.eval(`location.hash = "#menu"`)
  await page.waitFor(`document.querySelector(".sr-trigger")`, `menu before search (${ctx})`)
  await page.clearErrors()
  await page.eval(`document.querySelector(".sr-trigger").click()`)
  await page.waitFor(`document.querySelector(".sr-input")`, `search panel open (${ctx})`)
  await page.eval(`(() => {
    const inp = document.querySelector(".sr-input");
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
    set.call(inp, "phone");
    inp.dispatchEvent(new Event("input", { bubbles: true }));
  })()`)
  await page.waitFor(`document.querySelector(".sr-hit")`, `search hits (${ctx})`)
  await Bun.sleep(50)
  checked++
  if (capturePanels && page.screenshot) capturePanels.push({ label: `search (${theme})`, png: await page.screenshot() })
  faults.push(...await auditPage(page, {
    pageName: "search",
    context: ctx,
    width,
    height,
    theme,
    safeArea,
    checkKeyboard: true,
    testVisualViewport: page.engine === "webkit",
  }))
  await page.eval(`[...document.querySelectorAll(".sr-back button")].find(b => b.textContent.trim() === "Close")?.click()`)
  await page.waitFor('!document.querySelector(".sr-back")', "search closed before Share")

  if (page.engine === "webkit") await page.waitFor("document.hasFocus() && !document.hidden", "active Share document")
  // WebKit has one non-route pass. Keep the same signed-in owner for both Share widths.
  const sizes = [{ width, height }]
  if (page.engine === "webkit") sizes.push({ width: 360, height: 640 })
  for (const size of sizes) {
    await page.setViewport(size.width, size.height, theme, safeArea)
    if (page.engine === "webkit") {
      // Search exercises both keyboard modes. Start Share at its own native
      // size, without carrying a visual viewport override across widths.
      for (const detail of await page.takeErrors()) {
        faults.push({ engine: page.engine, page: "share", context: ctx, kind: "error", detail })
      }
      await page.navigate(`${much.url}/?share-width=${size.width}#menu`)
      await page.waitFor('document.hasFocus() && !document.hidden && document.querySelector(".sr-trigger")', "active Share document")
      await page.syncLayoutViewport?.()
    }
    const share = await interactions({ ...opts, ...size }, "share", auditPage)
    faults.push(...share.faults)
    checked += share.checked
  }

  return { faults, checked }
}

async function writeProofSheet(
  browser: ChromiumBrowser,
  panels: SheetPanel[],
  tmpDir: string,
  faults: PhoneFault[],
  outPath = defaultSheetPath(),
  shown?: string,
): Promise<Pick<PhoneRunResult, "sheetPath" | "sheetBytes" | "sheetTiles" | "sheetLayout">> {
  if (panels.length === 0) return {}
  const { sheetBytes, sheetLayout } = await composeSheet(browser, panels, tmpDir, outPath, shown)
  if (sheetBytes > MAX_SHEET_BYTES) {
    faults.push({
      engine: "chromium",
      page: "sheet",
      context: "proof sheet",
      kind: "budget",
      detail: `proof sheet ${outPath} is ${(sheetBytes / 1048576).toFixed(2)} MB (> 5 MB limit)`,
    })
  }
  return { sheetPath: outPath, sheetBytes, sheetLayout, sheetTiles: panels.map(p => p.label) }
}

/** The short check for a small change: one page as the owner, with much data, dark, at both phone widths, in Chromium. */
async function runOnePage(name: string, chromeBin: string, opts: PhoneRunOptions): Promise<PhoneRunResult> {
  const started = Date.now()
  return withPhoneLifecycle(async life => {
    const tmp = life.temp()
    const muchHome = join(tmp, "ichor-much")
    const fakeHome = join(tmp, "home")
    mkdirSync(fakeHome, { recursive: true })
    const much = await startIchor({ ichorHome: muchHome, homeDir: fakeHome, seeded: seedPhoneDb(muchHome, "much") }, life)

    const measured = await measureFirstPageWeight(much.url)
    const spec = opts.budgetOverride ?? loadBudget()
    const faults: PhoneFault[] = [...checkBudget(measured, spec)]
    const serverChecks: ServerCheck[] = []

    const chromium = await ChromiumBrowser.launch(chromeBin, tmp, life)
    const page = await chromium.newPage()
    const panels: SheetPanel[] = []
    const wantSheet = opts.writeSheet !== false
    let checked = 0
    for (const size of [{ width: 390, height: 664, safeArea: true }, { width: 360, height: 640, safeArea: false }]) {
      const captures: SheetPanel[] = []
      const res = await runRoutedMatrix({
        ...size, page, server: much, role: "owner", datasetLabel: "much", only: name, serverChecks,
        theme: "dark", openDetails: true, checkKeyboard: true,
        capturePanels: wantSheet ? captures : undefined,
      })
      const { width, height } = size
      for (const capture of captures) {
        panels.push({ ...capture, viewport: { width, height }, label: `${capture.label} · ${width} px` })
      }
      faults.push(...res.faults)
      checked += res.checked
    }
    await page.close()

    if (name === "servers") {
      faults.push(...missingServerChecks(serverChecks, "chromium"))
      faults.push(...await auditMachineGroups())
    }
    const sheet = wantSheet ? await writeProofSheet(chromium, panels, tmp, faults, opts.sheetPath, "owner, dark") : {}

    return {
      faults,
      ...sheet,
      serverChecks,
      chromiumRan: true,
      webkitRan: false,
      webkitNote: "WebKit skipped: one page only; the whole check runs it.",
      budget: budgetSummary(measured, spec),
      pagesChecked: checked,
      elapsedMs: Date.now() - started,
    }
  })
}

export async function runPhoneCheck(opts: PhoneRunOptions = {}): Promise<PhoneRunResult> {
  const started = Date.now()
  if (opts.page !== undefined && !pageRoute(opts.page)) throw new Error(noPage(opts.page))
  const chromeBin = findChromium()
  if (!chromeBin) {
    throw new Error(
      "Chromium is not installed. Install Playwright Chromium with `bunx playwright install chromium` or point ICHOR_CHROME to a Chromium executable.",
    )
  }

  if (opts.page !== undefined) return runOnePage(opts.page, chromeBin, opts)

  const wkInfo = opts.skipWebKit ? { bin: undefined, why: "WebKit skipped by option." } : findWebKit()
  return withPhoneLifecycle(async life => {
    const tmp = life.temp()
    const offline = startOfflineServer(life)

    const littleHome = join(tmp, "ichor-little")
    const muchHome = join(tmp, "ichor-much")
    const emptyHome = join(tmp, "ichor-empty")
    const fakeHome = join(tmp, "home")
    mkdirSync(fakeHome, { recursive: true })

    const littleSeed = seedPhoneDb(littleHome, "little")
    const muchSeed = seedPhoneDb(muchHome, "much")
    const emptySeed = seedPhoneDb(emptyHome, "empty")

    const [little, much, empty] = await Promise.all([
      startIchor({ ichorHome: littleHome, homeDir: fakeHome, seeded: littleSeed }, life),
      startIchor({ ichorHome: muchHome, homeDir: fakeHome, seeded: muchSeed }, life),
      startIchor({ ichorHome: emptyHome, homeDir: fakeHome, seeded: emptySeed }, life),
    ])

    // 1. Measure first-page weight budget against real production bundle.
    const measured = await measureFirstPageWeight(much.url)
    const spec = opts.budgetOverride ?? loadBudget()
    const faults: PhoneFault[] = [...checkBudget(measured, spec)]
    const serverChecks: ServerCheck[] = []

    // 2. Launch Chromium (and WebKit if available) in parallel.
    const [ch, wk] = await Promise.all([
      ChromiumBrowser.launch(chromeBin, tmp, life),
      wkInfo.bin ? WebKitBrowser.launch(wkInfo.bin, life) : Promise.resolve(undefined),
    ])

    const ownerDarkPanels: SheetPanel[] = []
    const ownerLightPanels: SheetPanel[] = []
    const interactions360: SheetPanel[] = []
    const interactions390: SheetPanel[] = []
    const memberDarkPanels: SheetPanel[] = []
    const memberLightPanels: SheetPanel[] = []
    const nonRouteDarkPanels: SheetPanel[] = []
    const nonRouteLightPanels: SheetPanel[] = []
    const wantSheet = opts.writeSheet !== false

    // Run Chromium passes in parallel tabs (MUCH owner 390 dark & light + sheet, MUCH owner 360 dark+light, LITTLE owner, MUCH+LITTLE member + sheet, non-routes dark+light + sheet).
    const chromiumTasks = async (): Promise<{ faults: PhoneFault[]; checked: number }> => {
      const [pMuch390Dark, pMuch390Light, pMuch360, pLittle, pMember, pNonRoute, pNonRouteErr] = await Promise.all([
        ch.newPage(),
        ch.newPage(),
        ch.newPage(),
        ch.newPage(),
        ch.newPage(),
        ch.newPage(),
        ch.newPage({ ignoreHttpErrors: true }),
      ])
      try {
        const results = await Promise.all([
          // MUCH owner: 390x664 dark + safe area + open <details> + keyboard + proof sheet panels
          runRoutedMatrix({
            page: pMuch390Dark, server: much, role: "owner", datasetLabel: "much", serverChecks,
            width: 390, height: 664, theme: "dark", safeArea: true, openDetails: true, checkKeyboard: true,
            capturePanels: wantSheet ? ownerDarkPanels : undefined,
          }),
          // MUCH owner: 390x664 light + safe area + open <details> + proof sheet panels
          runRoutedMatrix({
            page: pMuch390Light, server: much, role: "owner", datasetLabel: "much", serverChecks,
            width: 390, height: 664, theme: "light", safeArea: true, openDetails: true, checkKeyboard: false,
            capturePanels: wantSheet ? ownerLightPanels : undefined,
            interactionPanels: wantSheet ? interactions390 : undefined,
          }),
          // MUCH owner: 360x640 dark & light + open <details> + keyboard
          (async () => {
            const a = await runRoutedMatrix({
              page: pMuch360, server: much, role: "owner", datasetLabel: "much", serverChecks,
              width: 360, height: 640, theme: "dark", safeArea: false, openDetails: true, checkKeyboard: true,
              interactionPanels: wantSheet ? interactions360 : undefined,
            })
            const b = await runRoutedMatrix({
              page: pMuch360, server: much, role: "owner", datasetLabel: "much", serverChecks,
              width: 360, height: 640, theme: "light", safeArea: false, openDetails: false, checkKeyboard: false,
            })
            return { faults: [...a.faults, ...b.faults], checked: a.checked + b.checked }
          })(),
          // LITTLE owner: 360x640 dark & 390x664 light + keyboard
          (async () => {
            const a = await runRoutedMatrix({
              page: pLittle, server: little, role: "owner", datasetLabel: "little",
              width: 360, height: 640, theme: "dark", safeArea: false, openDetails: false, checkKeyboard: true,
            })
            const b = await runRoutedMatrix({
              page: pLittle, server: little, role: "owner", datasetLabel: "little",
              width: 390, height: 664, theme: "light", safeArea: true, openDetails: false, checkKeyboard: false,
            })
            return { faults: [...a.faults, ...b.faults], checked: a.checked + b.checked }
          })(),
          // Member: MUCH (360 dark + 390 light + owner-route block checks, both captured for sheet) & LITTLE (390 dark)
          (async () => {
            const a = await runRoutedMatrix({
              page: pMember, server: much, role: "member", datasetLabel: "much",
              width: 360, height: 640, theme: "dark", safeArea: false, openDetails: true, checkKeyboard: true,
              capturePanels: wantSheet ? memberDarkPanels : undefined,
              verifyMemberBlocks: true,
            })
            const b = await runRoutedMatrix({
              page: pMember, server: much, role: "member", datasetLabel: "much",
              width: 390, height: 664, theme: "light", safeArea: true, openDetails: true, checkKeyboard: false,
              capturePanels: wantSheet ? memberLightPanels : undefined,
            })
            const c = await runRoutedMatrix({
              page: pMember, server: little, role: "member", datasetLabel: "little",
              width: 390, height: 664, theme: "dark", safeArea: true, openDetails: false, checkKeyboard: false,
            })
            return { faults: [...a.faults, ...b.faults, ...c.faults], checked: a.checked + b.checked + c.checked }
          })(),
          // Non-routed pages & panels: 390x664 light + 360x640 dark (both captured for sheet)
          (async () => {
            const a = await runNonRouteChecks({
              page: pNonRoute, httpErrorsPage: pNonRouteErr, much, empty, offlineUrl: offline.url,
              width: 390, height: 664, theme: "light", safeArea: true,
              capturePanels: wantSheet ? nonRouteLightPanels : undefined,
            })
            const b = await runNonRouteChecks({
              page: pNonRoute, httpErrorsPage: pNonRouteErr, much, empty, offlineUrl: offline.url,
              width: 360, height: 640, theme: "dark", safeArea: false,
              capturePanels: wantSheet ? nonRouteDarkPanels : undefined,
            })
            return { faults: [...a.faults, ...b.faults], checked: a.checked + b.checked }
          })(),
        ])
        return {
          faults: results.flatMap(r => r.faults),
          checked: results.reduce((s, r) => s + r.checked, 0),
        }
      } finally {
        await Promise.all([pMuch390Dark.close(), pMuch390Light.close(), pMuch360.close(), pLittle.close(), pMember.close(), pNonRoute.close(), pNonRouteErr.close()])
      }
    }

    // Keep WPE target creation clear of the seven Chromium tabs and other WPE passes.
    const webkitTasks = async (): Promise<{ faults: PhoneFault[]; checked: number }> => {
      if (!wk) return { faults: [], checked: 0 }
      const workerA = async () => {
        // Each size starts with its own viewport and storage, as in Chromium.
        // A failed edit must still fail its pass without restoring a draft in the next.
        const audit = async (width: number, height: number, theme: "dark" | "light", checkKeyboard: boolean) => {
          const page = await wk.newPage({ active: true })
          try {
            return await runRoutedMatrix({
              page, server: much, role: "owner", datasetLabel: "much", serverChecks,
              width, height, theme, safeArea: false, openDetails: true, checkKeyboard,
            })
          } finally {
            await page.close()
          }
        }
        const a = await audit(360, 640, "dark", true)
        const b = await audit(390, 664, "light", false)
        return { faults: [...a.faults, ...b.faults], checked: a.checked + b.checked }
      }
      const workerB = async () => {
        const wLittle = await wk.newPage()
        const a = await runRoutedMatrix({
          page: wLittle, server: little, role: "owner", datasetLabel: "little",
          width: 390, height: 664, theme: "dark", safeArea: false, openDetails: false, checkKeyboard: false,
        }).finally(() => wLittle.close())

        const wMember = await wk.newPage()
        const b = await runRoutedMatrix({
          page: wMember, server: much, role: "member", datasetLabel: "much",
          width: 360, height: 640, theme: "light", safeArea: false, openDetails: true, checkKeyboard: true,
          verifyMemberBlocks: true,
        }).finally(() => wMember.close())

        const wNonRouteErr = await wk.newPage({ ignoreHttpErrors: true })
        // Share checks the actual :focus outline. Keep its page active alongside the error tab.
        const wNonRoute = await wk.newPage({ active: true })
        const c = await runNonRouteChecks({
          page: wNonRoute, httpErrorsPage: wNonRouteErr, much, empty, offlineUrl: offline.url,
          width: 390, height: 664, theme: "dark", safeArea: false,
        }).finally(async () => { await wNonRoute.close(); await wNonRouteErr.close() })

        return { faults: [...a.faults, ...b.faults, ...c.faults], checked: a.checked + b.checked + c.checked }
      }
      const results = [await workerA(), await workerB()]
      return {
        faults: results.flatMap(r => r.faults),
        checked: results.reduce((s, r) => s + r.checked, 0),
      }
    }

    const chRes = await chromiumTasks()
    const wkRes = await webkitTasks()
    const groupFaults = await auditMachineGroups()
    faults.push(...chRes.faults, ...wkRes.faults, ...groupFaults, ...missingServerChecks(serverChecks, "chromium"))
    if (wkInfo.bin) faults.push(...missingServerChecks(serverChecks, "webkit"))

    const pairThemes = (dark: SheetPanel[], light: SheetPanel[]): SheetPanel[] => {
      const out: SheetPanel[] = []
      const n = Math.max(dark.length, light.length)
      for (let i = 0; i < n; i++) {
        if (dark[i]) out.push(dark[i]!)
        if (light[i]) out.push(light[i]!)
      }
      return out
    }
    const sheetPanels = [
      ...pairThemes(ownerDarkPanels, ownerLightPanels),
      ...pairThemes(interactions360, interactions390),
      ...pairThemes(memberDarkPanels, memberLightPanels),
      ...pairThemes(nonRouteDarkPanels, nonRouteLightPanels),
    ]
    const sheet = wantSheet ? await writeProofSheet(ch, sheetPanels, tmp, faults, opts.sheetPath) : {}

    const webkitNote = wk
      ? `${wkInfo.why}. Note: Linux WPE WebKit tests Safari's layout/CSS/JS engine and simulated visualViewport resize (search and folder editing), but cannot prove physical iOS Safari software-keyboard panning, iOS auto-zoom heuristics, or real iPhone notch/home-indicator safe-area insets.`
      : wkInfo.why

    return {
      faults,
      ...sheet,
      serverChecks,
      chromiumRan: true,
      webkitRan: !!wk,
      webkitNote,
      budget: budgetSummary(measured, spec),
      pagesChecked: chRes.checked + wkRes.checked,
      elapsedMs: Date.now() - started,
    }
  })
}

// --- CLI entrypoint (`bun run phone`) ---

if (import.meta.main) {
  let outPath: string | undefined
  let writeSheet = true
  let updateBudget = false
  let skipWebKit = false
  let onePage: string | undefined
  for (let i = 2; i < process.argv.length; i++) {
    const a = process.argv[i]!
    if (a === "--out" && process.argv[i + 1]) outPath = process.argv[++i]
    else if (a.startsWith("--out=")) outPath = a.slice(6)
    else if (a === "--no-sheet") writeSheet = false
    else if (a === "--update-budget") updateBudget = true
    else if (a === "--no-webkit") skipWebKit = true
    else if (a === "--page") onePage = process.argv[i + 1]?.startsWith("--") === false ? process.argv[++i]! : ""
    else if (a.startsWith("--page=")) onePage = a.slice(7)
  }

  // Before any server or browser is started.
  if (onePage !== undefined && !pageRoute(onePage)) {
    console.error(noPage(onePage || "(none given)"))
    process.exit(2)
  }

  if (updateBudget) {
    await withPhoneLifecycle(async life => {
      const tmp = life.temp("ichor-phone-budget-")
      const h = join(tmp, "ichor"), fh = join(tmp, "home")
      mkdirSync(fh, { recursive: true })
      const s = await startIchor({ ichorHome: h, homeDir: fh, seeded: seedPhoneDb(h, "little") }, life)
      const m = await measureFirstPageWeight(s.url)
      const spec: BudgetSpec = { rawBytes: m.rawBytes, gzipBytes: m.gzipBytes, maxIncreasePct: 10 }
      writeFileSync(BUDGET_FILE, JSON.stringify(spec, null, 2) + "\n")
      console.log(`Updated ${BUDGET_FILE}:`, spec)
    })
    process.exit(0)
  }

  const res = await runPhoneCheck({ writeSheet, sheetPath: outPath, skipWebKit, page: onePage })
  for (const check of res.serverChecks) console.log("Servers", JSON.stringify(check))
  const report = formatPhoneReport(res)
  for (const line of report.stdout) console.log(line)
  for (const line of report.stderr) console.error(line)
  if (report.exitCode !== 0) process.exit(report.exitCode)
}
