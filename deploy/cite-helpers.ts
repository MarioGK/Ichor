/**
 * Shared helpers for cite browser tests (`deploy/tests/cite-page.ts` and `deploy/tests/cite-places.ts`).
 * Lives in deploy/ (outside deploy/tests/) so `bun run check` does not run it as a standalone test.
 */
import { Database } from "bun:sqlite"
import { mkdirSync } from "node:fs"
import { join, resolve } from "node:path"
import type { BrowserPage } from "./page.ts"

export function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

export function eq<T>(actual: T, expected: T, what: string) {
  if (actual !== expected) {
    throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
  }
}

export function parseShotsDir(argv: readonly string[] = process.argv): string | undefined {
  const idx = argv.indexOf("--shots")
  const dir = idx >= 0 && argv[idx + 1] ? resolve(argv[idx + 1]!) : undefined
  if (dir) mkdirSync(dir, { recursive: true })
  return dir
}

/** Browser script that checks WCAG AA (>= 4.5) text contrast inside every element matching `selector`. */
export const contrastScript = (selector: string) => `(() => {
  const rootBg = [0,0,0,1];
  let ctx = null;
  function parse(s) {
    if (!s || s === "transparent" || s === "none") return [0,0,0,0];
    const m = s.match(/^color\\(\\s*srgb\\s+([^\\s/]+)\\s+([^\\s/]+)\\s+([^\\s/]+)(?:\\s*\\/\\s*([^\\s)]+))?\\s*\\)$/i);
    if (m) { const ch = v => v.endsWith("%") ? parseFloat(v)/100 : parseFloat(v); return [ch(m[1]), ch(m[2]), ch(m[3]), m[4] !== undefined ? ch(m[4]) : 1]; }
    if (!ctx) { const c = document.createElement("canvas"); c.width = 1; c.height = 1; ctx = c.getContext("2d", { willReadFrequently: true }); }
    ctx.clearRect(0,0,1,1); ctx.fillStyle = s; ctx.fillRect(0,0,1,1);
    const d = ctx.getImageData(0,0,1,1).data; return [d[0]/255, d[1]/255, d[2]/255, d[3]/255];
  }
  function over(fg, bg) {
    const a = Math.max(0, Math.min(1, fg[3])), o = a + bg[3]*(1-a);
    if (o <= 0) return [0,0,0,0];
    return [(fg[0]*a + bg[0]*bg[3]*(1-a))/o, (fg[1]*a + bg[1]*bg[3]*(1-a))/o, (fg[2]*a + bg[2]*bg[3]*(1-a))/o, o];
  }
  const lin = c => { const v = Math.max(0, Math.min(1, c)); return v <= 0.04045 ? v/12.92 : Math.pow((v+0.055)/1.055, 2.4); };
  const lum = rgb => 0.2126*lin(rgb[0]) + 0.7152*lin(rgb[1]) + 0.0722*lin(rgb[2]);
  const ratio = (a, b) => { const l1 = lum(a), l2 = lum(b); return (Math.max(l1,l2)+0.05)/(Math.min(l1,l2)+0.05); };
  function effBg(el) {
    const chain = []; for (let c = el; c && c.nodeType === 1; c = c.parentElement) chain.push(c);
    chain.reverse(); let bg = rootBg;
    for (const n of chain) { const c = parse(getComputedStyle(n).backgroundColor); if (c[3] > 0) bg = over(c, bg); }
    return bg;
  }
  const fails = [];
  for (const root of document.querySelectorAll(${JSON.stringify(selector)})) {
    if (root.getClientRects().length === 0) continue;
    const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let n;
    while ((n = w.nextNode())) {
      const txt = (n.nodeValue || "").trim();
      if (!txt) continue;
      const el = n.parentElement;
      if (!el || getComputedStyle(el).display === "none") continue;
      const bg = effBg(el), fg = over(parse(getComputedStyle(el).color), bg), cr = ratio(fg, bg);
      if (cr < 4.5) fails.push({ text: txt.slice(0, 32), ratio: Number(cr.toFixed(2)) });
    }
  }
  return fails;
})()`

/** Selects a substring inside the first VISIBLE element matching `selector` via DOM Range (fires real selectionchange). */
export async function selectSubstring(page: BrowserPage, selector: string, needle: string) {
  const ok = await page.eval<boolean>(`(() => {
    const els = [...document.querySelectorAll(${JSON.stringify(selector)})].filter(e => e.getClientRects().length > 0);
    for (const el of els) {
      if (!el.textContent || !el.textContent.includes(${JSON.stringify(needle)})) continue;
      if (document.activeElement && document.activeElement.matches?.("input, textarea, select") && !el.contains(document.activeElement)) {
        document.activeElement.blur();
      }
      el.scrollIntoView({ block: "center" });
      const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      let n;
      while ((n = w.nextNode())) {
        const idx = n.data.indexOf(${JSON.stringify(needle)});
        if (idx >= 0) {
          const r = document.createRange();
          r.setStart(n, idx);
          r.setEnd(n, idx + ${needle.length});
          const sel = window.getSelection();
          sel.removeAllRanges();
          sel.addRange(r);
          return true;
        }
      }
    }
    return false;
  })()`)
  need(ok, `Could not select ${JSON.stringify(needle)} inside ${selector}`)
}

/** Reads a text as soon as it is there. What is lit or selected can be gone again a moment later, so waiting first and reading then may miss it. */
export async function seen(page: BrowserPage, expression: string, label: string): Promise<string> {
  for (const end = Date.now() + 15_000; Date.now() < end; await Bun.sleep(40)) {
    const text = await page.eval<string>(expression)
    if (text) return text
  }
  throw new Error(`Never seen: ${label}`)
}

/** What is measured, once it stays the same: while a page still settles its text moves, and a drag would take the letters beside it. */
export async function still<T>(measure: () => Promise<T>): Promise<T> {
  let was = await measure()
  for (let same = 0, n = 0; same < 3 && n < 60; n++) {
    await Bun.sleep(60)
    const now = await measure()
    same = now && JSON.stringify(now) === JSON.stringify(was) ? same + 1 : 0
    was = now
  }
  return was
}

/** Performs a real mouse drag over the first visible element matching `selector` containing `needle`. */
export async function mouseDragSubstring(page: BrowserPage, selector: string, needle: string) {
  type Points = { x1: number; y1: number; x2: number; y2: number } | null
  const measure = () => page.eval<Points>(`(() => {
    const els = [...document.querySelectorAll(${JSON.stringify(selector)})].filter(e => e.getClientRects().length > 0);
    for (const el of els) {
      if (!el.textContent || !el.textContent.includes(${JSON.stringify(needle)})) continue;
      if (document.activeElement && document.activeElement.matches?.("input, textarea, select") && !el.contains(document.activeElement)) {
        document.activeElement.blur();
      }
      el.scrollIntoView({ block: "center" });
      const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      let n;
      while ((n = w.nextNode())) {
        const idx = n.data.indexOf(${JSON.stringify(needle)});
        if (idx >= 0) {
          const r = document.createRange();
          r.setStart(n, idx);
          r.setEnd(n, idx + ${needle.length});
          const rects = [...r.getClientRects()].filter(b => b.width > 0 && b.height > 0);
          if (!rects.length) continue;
          const first = rects[0];
          const last = rects[rects.length - 1];
          return {
            x1: Math.round(first.left + 1),
            y1: Math.round(first.top + first.height / 2),
            // A little past the end, else the last letter is left out where letters are narrow.
            x2: Math.ceil(last.right + 2),
            y2: Math.round(last.top + last.height / 2),
          };
        }
      }
    }
    return null;
  })()`)
  const pts = await still(measure)
  need(pts, `Could not measure drag points for ${JSON.stringify(needle)} inside ${selector}`)
  await page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: pts.x1, y: pts.y1 })
  await page.cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: pts.x1, y: pts.y1, button: "left", buttons: 1, clickCount: 1 })
  await page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: Math.round((pts.x1 + pts.x2) / 2), y: Math.round((pts.y1 + pts.y2) / 2), button: "left", buttons: 1 })
  await page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: pts.x2, y: pts.y2, button: "left", buttons: 1 })
  await page.cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: pts.x2, y: pts.y2, button: "left", buttons: 0, clickCount: 1 })
}

/** Installs an error / CSP / console.error recorder before navigation so tests catch every runtime issue. */
export async function installErrorGuard(page: BrowserPage) {
  await page.cdp("Page.addScriptToEvaluateOnNewDocument", {
    source: `(() => {
      const errs = (window.__citeTestErrors = []);
      window.addEventListener("error", e => errs.push("error: " + (e.message || String(e.error))));
      window.addEventListener("unhandledrejection", e => errs.push("rejection: " + String(e.reason)));
      document.addEventListener("securitypolicyviolation", e => errs.push("csp: " + e.violatedDirective + " " + e.blockedURI));
      const origErr = console.error.bind(console);
      console.error = (...args) => {
        errs.push("console.error: " + args.map(a => typeof a === "string" ? a : String(a)).join(" "));
        origErr(...args);
      };
    })()`,
  })
}

export async function assertNoPageErrors(page: BrowserPage, label: string) {
  const errs = await page.eval<string[]>(`window.__citeTestErrors || []`)
  need(errs.length === 0, `${label}: console/runtime/CSP errors: ${JSON.stringify(errs)}`)
}

/** Checks that the document (and any visible scroll containers) have zero sideways overflow. */
export async function assertNoOverflow(page: BrowserPage, label: string) {
  const ov = await page.eval<number>(`(() => {
    let max = document.documentElement.scrollWidth - document.documentElement.clientWidth;
    for (const el of document.querySelectorAll(".gq-scroll, .chat, .cite-away-bar, .cite-touch-bar")) {
      if (el.getClientRects().length === 0) continue;
      max = Math.max(max, el.scrollWidth - el.clientWidth);
    }
    return Math.round(max);
  })()`)
  need(ov <= 0, `${label}: horizontal overflow of ${ov}px`)
}

/** Deletes a document directly in an Ichor test server's SQLite store (used before restart to test gone places). */
export function deleteSeedDoc(homeDir: string, kind: string, id: string) {
  const db = new Database(join(homeDir, "ichor.db"))
  db.run("DELETE FROM docs WHERE kind = ? AND id = ?", [kind, id])
  db.close()
}

/** Replaces a document directly in an Ichor test server's SQLite store (used before restart to test changed places). */
export function replaceSeedDoc(homeDir: string, kind: string, doc: { id: string } & Record<string, unknown>) {
  const db = new Database(join(homeDir, "ichor.db"))
  db.run("INSERT OR REPLACE INTO docs VALUES (?, ?, ?)", [kind, doc.id, JSON.stringify(doc)])
  db.close()
}
