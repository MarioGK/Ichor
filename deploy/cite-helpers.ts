/**
 * Shared helpers for cite browser tests (`deploy/tests/cite-page.ts` and `deploy/tests/cite-places.ts`).
 * Lives in deploy/ (outside deploy/tests/) so `bun run check` does not run it as a standalone test.
 */
import { mkdirSync } from "node:fs"
import { resolve } from "node:path"
import type { FakeTs } from "./fake-ts.ts"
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

type DiffDrag = { end: string; startCol?: string; endCol?: string }
type DragPoints = { x1: number; y1: number; x2: number; y2: number; wanted: string }

export function measureDrag(page: BrowserPage, selector: string, needle: string, diff?: DiffDrag) {
  return page.eval<DragPoints>(`(async () => {
    const { selector, needle, diff } = ${JSON.stringify({ selector, needle, diff })};
    const root = () => diff ? document.querySelector(selector)?.shadowRoot : document;
    // Highlighted diff words can span multiple syntax tokens.
    function letter(text, column, last) {
      const scope = column ? root()?.querySelector(column) : root();
      for (const el of scope?.querySelectorAll(diff ? "[data-line]" : selector) ?? []) {
        if (!diff && !el.getClientRects().length) continue;
        const index = el.textContent.indexOf(text);
        if (index < 0) continue;
        let offset = index + (last ? text.length - 1 : 0);
        const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        let node;
        while ((node = walker.nextNode())) {
          if (offset < node.length) {
            const range = document.createRange();
            range.setStart(node, offset);
            range.setEnd(node, offset + 1);
            return range;
          }
          offset -= node.length;
        }
      }
    }
    if (document.activeElement?.matches("input, textarea, select")) document.activeElement.blur();
    const start = () => letter(needle, diff?.startCol, false);
    start()?.startContainer.parentElement.scrollIntoView({ block: "center" });
    let previous, count = 0;
    const timeout = new Promise((_, reject) => setTimeout(() => {
      reject(new Error("No stable drag points for " + needle + " in " + selector + ": " + previous));
    }, 5000));
    await Promise.race([document.fonts.ready, timeout]);
    for (;;) {
      await Promise.race([new Promise(resolve => requestAnimationFrame(resolve)), timeout]);
      const first = start();
      const last = letter(diff?.end ?? needle, diff?.endCol, true);
      const a = first?.getBoundingClientRect();
      const b = last?.getBoundingClientRect();
      if (!a?.width || !a.height || !b?.width || !b.height) {
        count = 0;
        continue;
      }
      const points = {
        x1: a.left + Math.min(1, a.width / 4), y1: a.top + a.height / 2,
        x2: b.right - Math.min(1, b.width / 4), y2: b.top + b.height / 2,
      };
      const key = JSON.stringify(points);
      count = key === previous ? count + 1 : 1;
      previous = key;
      if (count < 3) continue;
      // For cross-column and multiline drags compare the full DOM range before
      // the product filters the starting side or expands to whole patch lines.
      first.setEnd(last.endContainer, last.endOffset);
      const wanted = diff && diff.end !== needle ? first.toString() : needle;
      if (wanted) return { ...points, wanted };
    }
  })()`)
}

export function shadowSelectionText(page: BrowserPage, selector: string) {
  return page.eval<string>(`(() => {
    const sr = document.querySelector(${JSON.stringify(selector)})?.shadowRoot;
    if (!sr) return "";
    const sel = window.getSelection();
    const r = sel.getComposedRanges?.({ shadowRoots: [sr] })[0];
    if (!r || r.collapsed) return sr.getSelection?.()?.toString() || "";
    const live = document.createRange();
    live.setStart(r.startContainer, r.startOffset);
    live.setEnd(r.endContainer, r.endOffset);
    return live.toString();
  })()`)
}

/** Drag with real mouse events. For diffs, selector names the shadow host. */
export async function mouseDragSubstring(page: BrowserPage, selector: string, needle: string, diff?: DiffDrag) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    const { wanted, ...pts } = await measureDrag(page, selector, needle, diff)
    await page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: pts.x1, y: pts.y1 })
    await page.cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: pts.x1, y: pts.y1, button: "left", buttons: 1, clickCount: 1 })
    await page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: (pts.x1 + pts.x2) / 2, y: (pts.y1 + pts.y2) / 2, button: "left", buttons: 1 })
    await page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: pts.x2, y: pts.y2, button: "left", buttons: 1 })
    await page.cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: pts.x2, y: pts.y2, button: "left", buttons: 0, clickCount: 1 })
    const selected = diff
      ? await shadowSelectionText(page, selector)
      : await page.eval<string>(`window.getSelection().toString()`)
    if (selected === wanted) return
    if (attempt === 3) throw new Error(`Drag failed in ${selector}: ${JSON.stringify({ wanted, selected, pts })}`)
    await page.eval(`window.getSelection().removeAllRanges()`)
  }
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

/** Deletes a document directly in an Ichor test server's fake TerraScale store (used before restart to test gone places). */
export function deleteSeedDoc(target: FakeTs | string, kind: string, id: string) {
  if (typeof target === "string") {
    throw new Error(`deleteSeedDoc requires ichor.ts (fakeTs) instead of legacy homeDir ${target}`)
  }
  target.remove(kind, id)
}

/** Replaces a document directly in an Ichor test server's fake TerraScale store (used before restart to test changed places). */
export function replaceSeedDoc(target: FakeTs | string, kind: string, doc: { id: string } & Record<string, unknown>) {
  if (typeof target === "string") {
    throw new Error(`replaceSeedDoc requires ichor.ts (fakeTs) instead of legacy homeDir ${target}`)
  }
  target.seed(kind, doc)
}
