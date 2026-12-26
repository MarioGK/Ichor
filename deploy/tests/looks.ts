/**
 * Audits Ichor's candidate design looks under /looks (server, static checks, and headless Chromium).
 * Run: `bun deploy/tests/looks.ts [server|first|second|third|compare]` (no arg runs all).
 */
import { Database } from "bun:sqlite"
import { createHash } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { LOOKS } from "../../src/looks/all.ts"
import { artReady } from "../../src/looks/art.ts"
import { comparePage } from "../../src/looks/compare.ts"
import { data } from "../../src/looks/data.ts"
import { ratio, weigh } from "../../src/looks/measure.ts"
import { PAGE_IDS, PAGE_NAMES, type Look, type LookId, type PageId } from "../../src/looks/types.ts"
import { WEAK } from "../../src/looks/weak.ts"
import { findChromium, startIchor, withPage, type IchorServer, type Page } from "../page-kit.ts"

const REPO = resolve(import.meta.dir, "../..")
const MAX_GZIP_BYTES = 90 * 1024
const LIGHT_STYLE = /prefers-color-scheme:\s*light|data-theme=["']?light|color-scheme:\s*light|content="dark light"/i
const EMOJI_RE = /\p{Extended_Pictographic}|[\u{1F1E6}-\u{1F1FF}]|\uFE0F/u
const BAD_TEXT_RE = /undefined|\[object|\$\{/

type Scope = "server" | LookId | "compare"
const VALID_SCOPES: readonly Scope[] = ["server", "first", "second", "third", "compare"]

type Fault = {
  scope: string
  page: string
  width: string
  element: string
  value: string
}

type TableRow = {
  look: string
  page: string
  minContrast: string
  minTarget: string
  gzipKb: string
}

type PageAuditResult = {
  errors: string[]
  overflow: string[]
  targets: { element: string; value: string }[]
  fields: { element: string; value: string }[]
  contrastFaults: { element: string; value: string }[]
  lowestContrast: number | null
  smallestTarget: string | null
  overPicture: number
}

function need(ok: unknown, words: string): asserts ok {
  if (!ok) throw new Error(words)
}

const arg = process.argv[2]
if (arg !== undefined && !(VALID_SCOPES as readonly string[]).includes(arg)) {
  console.error(`Usage: bun deploy/tests/looks.ts [${VALID_SCOPES.join("|")}]`)
  process.exit(1)
}
const scopes: readonly Scope[] = arg ? [arg as Scope] : VALID_SCOPES

const faults: Fault[] = []
const rows: TableRow[] = []
const overPicNotes: string[] = []

function addFault(scope: string, page: string, width: string, element: string, value: string) {
  faults.push({ scope, page, width, element, value })
}

function decodeEntities(s: string): string {
  return s
    .replaceAll("&amp;", "&")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&#x27;", "'")
    .replaceAll("&apos;", "'")
    .replaceAll("&nbsp;", " ")
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h: string) => String.fromCodePoint(parseInt(h, 16)))
}

function stripHtml(html: string): string {
  const withoutBlocks = html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
  return decodeEntities(withoutBlocks.replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ")
    .trim()
}

function norm(s: string): string {
  return s.replace(/\s+/g, " ").trim()
}

function checkNoBadTextOrEmoji(scope: string, page: string, label: string, text: string) {
  const bad = text.match(BAD_TEXT_RE)?.[0]
  if (bad) addFault(scope, page, "static", label, `forbidden text "${bad}"`)
  const emo = text.match(EMOJI_RE)?.[0]
  if (emo) addFault(scope, page, "static", label, `emoji "${emo}" (U+${emo.codePointAt(0)?.toString(16).toUpperCase()})`)
}

// --- Static (no-browser) checks for a candidate look ---

async function checkLookStatic(look: Look): Promise<Record<PageId, { raw: number; gzip: number }>> {
  const id = look.id
  if (!look.name.trim()) addFault(id, "meta", "static", "look.name", "empty")
  const better = look.better.trim()
  if (!better) addFault(id, "meta", "static", "look.better", "empty")
  else if (better.length > 140) addFault(id, "meta", "static", "look.better", `${better.length} chars > 140`)
  if (!Array.isArray(look.answers) || !look.answers.length || look.answers.some(a => !a.trim())) {
    addFault(id, "meta", "static", "look.answers", "missing or contains empty entry")
  }

  // Unique look names across all looks
  const myName = look.name.trim().toLowerCase()
  const dup = LOOKS.find(other => other.id !== look.id && other.name.trim().toLowerCase() === myName)
  if (dup) addFault(id, "meta", "static", "look.name", `shares name "${look.name}" with ${dup.id}`)

  checkNoBadTextOrEmoji(id, "meta", "look.name", look.name)
  checkNoBadTextOrEmoji(id, "meta", "look.better", look.better)
  for (const [i, a] of look.answers.entries()) checkNoBadTextOrEmoji(id, "meta", `look.answers[${i}]`, a)
  for (const [i, e] of look.extras.entries()) checkNoBadTextOrEmoji(id, "meta", `look.extras[${i}]`, e)

  // Contrast pairs in look.contrast >= 4.5
  if (!look.contrast.length) {
    addFault(id, "contrast", "static", "look.contrast", "empty")
  } else {
    for (const pair of look.contrast) {
      try {
        const r = ratio(pair.ink, pair.ground)
        if (r < 4.5) addFault(id, "contrast", "static", pair.what, `${pair.ink} on ${pair.ground} = ${r.toFixed(2)}:1 < 4.5`)
      } catch (e) {
        addFault(id, "contrast", "static", pair.what, e instanceof Error ? e.message : String(e))
      }
    }
  }

  // look.css: reduced motion and no light style
  const cssPath = join(REPO, "src/looks", id, "look.css")
  if (!existsSync(cssPath)) {
    addFault(id, "look.css", "static", cssPath, "missing file")
  } else {
    const css = readFileSync(cssPath, "utf8")
    if (!css.includes("prefers-reduced-motion")) {
      addFault(id, "look.css", "static", "look.css", "missing prefers-reduced-motion rule")
    }
    const light = css.match(LIGHT_STYLE)?.[0]
    if (light) addFault(id, "look.css", "static", "look.css", `light style found: "${light}"`)
  }

  // Render every page and check required content, no bad tokens, no emoji
  await artReady()
  const rendered: Partial<Record<PageId, string>> = {}
  for (const page of PAGE_IDS) {
    const html = look.pages[page](data)
    rendered[page] = html
    const text = stripHtml(html)
    checkNoBadTextOrEmoji(id, page, "text", text)
    if (!BAD_TEXT_RE.test(text)) {
      const badHtml = html.match(BAD_TEXT_RE)?.[0]
      if (badHtml) addFault(id, page, "static", "html", `forbidden text "${badHtml}"`)
    }
    if (!EMOJI_RE.test(text)) {
      const emoHtml = html.match(EMOJI_RE)?.[0]
      if (emoHtml) addFault(id, page, "static", "html", `emoji "${emoHtml}"`)
    }
  }

  const startText = stripHtml(rendered.start ?? "")
  for (const city of data.cities) {
    if (!startText.includes(norm(city.name))) {
      addFault(id, "start", "static", `city "${city.name}"`, "missing from start page")
    }
  }

  const chatText = stripHtml(rendered.chat ?? "")
  for (const msg of data.messages) {
    if (!msg.ask) continue
    for (const choice of msg.ask.choices) {
      if (!chatText.includes(norm(choice))) {
        addFault(id, "chat", "static", `choice "${choice}"`, "missing from chat page")
      }
    }
  }

  const questText = stripHtml(rendered.quest ?? "")
  if (!questText.includes(norm(data.quest.goal))) {
    addFault(id, "quest", "static", "quest.goal", "missing from quest page")
  }
  for (const task of data.quest.tasks) {
    if (!questText.includes(norm(task.title))) {
      addFault(id, "quest", "static", `task #${task.n}`, `missing "${task.title}"`)
    }
  }

  const boardText = stripHtml(rendered.board ?? "")
  for (const q of data.quests) {
    if (!boardText.includes(norm(q.title))) {
      addFault(id, "board", "static", `quest #${q.n}`, `missing "${q.title}"`)
    }
  }

  const settingsText = stripHtml(rendered.settings ?? "")
  for (const s of data.settings) {
    if (!settingsText.includes(norm(s.name))) {
      addFault(id, "settings", "static", `setting "${s.name}"`, "missing from settings page")
    }
  }

  const teachText = stripHtml(rendered.teach ?? "")
  for (const job of data.jobs) {
    if (!teachText.includes(norm(job.name))) {
      addFault(id, "teach", "static", `job "${job.name}"`, "missing from teach page")
    }
    for (const ex of job.examples) {
      if (!teachText.includes(norm(ex))) {
        addFault(id, "teach", "static", `example (${job.name})`, `missing "${ex}"`)
      }
    }
  }
  for (const m of data.models) {
    if (!teachText.includes(norm(m.name))) {
      addFault(id, "teach", "static", `model "${m.name}"`, "missing from teach page")
    }
  }

  // Weight <= 90 KB gzip per page
  const weights = await weigh(look)
  for (const page of PAGE_IDS) {
    const gz = weights[page].gzip
    if (gz > MAX_GZIP_BYTES) {
      addFault(id, page, "static", "weight", `${(gz / 1024).toFixed(1)} KB gzip > 90 KB`)
    }
  }
  return weights
}

// --- Static checks for compare (/looks) ---

async function checkCompareStatic(): Promise<void> {
  if (!WEAK.length || WEAK.length > 12) {
    addFault("compare", "weak.ts", "static", "WEAK", `length ${WEAK.length} must be 1..12`)
  }
  for (const [i, w] of WEAK.entries()) {
    checkNoBadTextOrEmoji("compare", "weak.ts", `WEAK[${i}]`, `${w.page} ${w.what}`)
  }

  const cssPath = join(REPO, "src/looks/compare.css")
  if (!existsSync(cssPath)) {
    addFault("compare", "compare.css", "static", cssPath, "missing file")
  } else {
    const css = readFileSync(cssPath, "utf8")
    if (!css.includes("prefers-reduced-motion")) {
      addFault("compare", "compare.css", "static", "compare.css", "missing prefers-reduced-motion rule")
    }
    const light = css.match(LIGHT_STYLE)?.[0]
    if (light) addFault("compare", "compare.css", "static", "compare.css", `light style found: "${light}"`)
  }

  const jsPath = join(REPO, "src/looks/compare.js")
  if (!existsSync(jsPath)) {
    addFault("compare", "compare.js", "static", jsPath, "missing file")
  }

  await artReady()
  const weights = {} as Record<LookId, number>
  for (const look of LOOKS) weights[look.id] = (await weigh(look)).start.gzip
  const html = comparePage({ looks: LOOKS, weight: weights })
  checkNoBadTextOrEmoji("compare", "/looks", "html", html)
  if (/<script\b/i.test(html)) addFault("compare", "/looks", "static", "html", "inline <script> is forbidden")
  const text = stripHtml(html)
  const wantAsk = "Tell your God which one you want. You can also mix, such as: the first, with the cards of the third."
  if (!text.includes(wantAsk)) addFault("compare", "/looks", "static", "owner prompt", "missing exact closing sentence")
  for (const page of PAGE_IDS) {
    if (!text.includes(PAGE_NAMES[page])) addFault("compare", "/looks", "static", `page "${page}"`, `missing "${PAGE_NAMES[page]}"`)
  }
}

// --- Server route, auth, content-type, status, and frame-ancestors checks ---

async function startLooksServer(): Promise<IchorServer> {
  return startIchor({
    docs: [
      { kind: "user", id: "owner", doc: { id: "owner", name: "Owner", email: "owner@example.invalid", role: "owner", at: 1 } },
      { kind: "user", id: "mem", doc: { id: "mem", name: "Member", email: "mem@example.invalid", role: "guest", at: 1 } },
      {
        kind: "project",
        id: "lantern",
        doc: {
          id: "lantern",
          name: "Lantern",
          url: "",
          branch: "main",
          rule: "any",
          servers: [],
          push: "ask",
          models: { god: "a/b", leader: "a/b", party: "a/b", judge: "a/b", helper: "a/b" },
          members: ["mem"],
        },
      },
    ],
    env: { ICHOR_OWNER: "owner@example.invalid", ICHOR_TEST: "1" },
    beforeStart(home) {
      const db = new Database(join(home, "auth.db"), { create: true })
      db.run("CREATE TABLE IF NOT EXISTS sessions (hash TEXT PRIMARY KEY, user TEXT, email TEXT, via TEXT, until INTEGER)")
      const until = Date.now() + 3_600_000
      for (const [u, e] of [
        ["owner", "owner@example.invalid"],
        ["mem", "mem@example.invalid"],
      ] as const) {
        db.run("INSERT INTO sessions VALUES (?, ?, ?, 'ts', ?)", [
          createHash("sha256").update(u).digest("hex"),
          u,
          e,
          until,
        ])
      }
      db.close()
    },
  })
}

async function checkServer(srv: IchorServer): Promise<void> {
  const req = (path: string, who?: "owner" | "mem") =>
    fetch(`${srv.url}${path}`, {
      redirect: "manual",
      headers: who ? { cookie: `ichor=${who}` } : {},
    })

  // Root / must keep frame-ancestors 'none'
  {
    const r = await req("/", "owner")
    const csp = r.headers.get("content-security-policy") ?? ""
    if (!csp.includes("frame-ancestors 'none'")) {
      addFault("server", "/", "http", "content-security-policy", `expected frame-ancestors 'none', got "${csp}"`)
    }
    await r.arrayBuffer()
  }

  // Every valid owner route: 200 (or 303 for /looks/ID), right content-type, frame-ancestors 'self'
  const expectedOk: Array<{ path: string; type: RegExp }> = [
    { path: "/looks", type: /^text\/html\b/i },
    { path: "/looks/compare.css", type: /^text\/css\b/i },
    { path: "/looks/compare.js", type: /javascript\b/i },
  ]
  for (const look of LOOKS) {
    expectedOk.push({ path: `/looks/${look.id}/look.css`, type: /^text\/css\b/i })
    expectedOk.push({ path: `/looks/${look.id}/look.js`, type: /javascript\b/i })
    for (const page of PAGE_IDS) {
      expectedOk.push({ path: `/looks/${look.id}/${page}`, type: /^text\/html\b/i })
    }
  }

  for (const item of expectedOk) {
    const r = await req(item.path, "owner")
    const ct = r.headers.get("content-type") ?? ""
    const csp = r.headers.get("content-security-policy") ?? ""
    if (r.status !== 200) addFault("server", item.path, "http", "status (owner)", `${r.status} !== 200`)
    if (!item.type.test(ct)) addFault("server", item.path, "http", "content-type", `"${ct}" did not match ${item.type}`)
    if (!csp.includes("frame-ancestors 'self'")) {
      addFault("server", item.path, "http", "content-security-policy", `expected frame-ancestors 'self', got "${csp}"`)
    }
    await r.arrayBuffer()
  }

  // /looks/ID redirects 303 to /looks/ID/start
  for (const look of LOOKS) {
    const path = `/looks/${look.id}`
    const r = await req(path, "owner")
    const loc = r.headers.get("location") ?? ""
    const csp = r.headers.get("content-security-policy") ?? ""
    if (r.status !== 303 || loc !== `/looks/${look.id}/start`) {
      addFault("server", path, "http", "redirect", `status=${r.status} location="${loc}" (want 303 -> /looks/${look.id}/start)`)
    }
    if (!csp.includes("frame-ancestors 'self'")) {
      addFault("server", path, "http", "content-security-policy", `expected frame-ancestors 'self', got "${csp}"`)
    }
    await r.arrayBuffer()
  }

  // Without a session: 303 to /; as member: 403
  const guarded = ["/looks", "/looks/compare.css", "/looks/compare.js", "/looks/first", "/looks/first/start", "/looks/first/look.css"]
  for (const path of guarded) {
    const anon = await req(path)
    const loc = anon.headers.get("location") ?? ""
    if (anon.status !== 303 || loc !== "/") {
      addFault("server", path, "http", "no session", `status=${anon.status} location="${loc}" (want 303 -> /)`)
    }
    await anon.arrayBuffer()

    const mem = await req(path, "mem")
    if (mem.status !== 403) {
      addFault("server", path, "http", "member", `status=${mem.status} (want 403)`)
    }
    await mem.arrayBuffer()
  }

  // Unknown look or page: 404 for owner
  for (const bad of ["/looks/fourth", "/looks/fourth/start", "/looks/first/unknown", "/looks/first/start/extra"]) {
    const r = await req(bad, "owner")
    if (r.status !== 404) addFault("server", bad, "http", "unknown path", `status=${r.status} (want 404)`)
    await r.arrayBuffer()
  }
}

// --- Browser audit scripts (same measuring principles as deploy/phone.ts) ---

const BOOTSTRAP_ERRORS_SCRIPT = `(() => {
  if (window.__lookBootstrapped) return;
  window.__lookBootstrapped = true;
  window.__lookErrors = [];
  const origErr = console.error;
  console.error = function(...args) {
    try {
      window.__lookErrors.push("console.error: " + args.map(a => typeof a === "string" ? a : (a && a.message) ? a.message : String(a)).join(" "));
    } catch {}
    return origErr.apply(this, args);
  };
  window.addEventListener("error", e => {
    if (e.target && e.target !== window) {
      const tag = e.target.tagName || "resource";
      const src = e.target.src || e.target.href || "";
      window.__lookErrors.push("load: " + tag + " " + src);
      return;
    }
    const msg = e.message || (e.error && e.error.message) || "Script error";
    window.__lookErrors.push("pageerror: " + msg);
  }, true);
  window.addEventListener("unhandledrejection", e => {
    const r = e.reason;
    window.__lookErrors.push("unhandledrejection: " + (r && r.message ? r.message : String(r)));
  });
  document.addEventListener("securitypolicyviolation", e => {
    window.__lookErrors.push("csp: " + e.violatedDirective + " blocked " + (e.blockedURI || "inline"));
  });
})();`

function buildLookAuditScript(isPhone: boolean): string {
  return `(() => {
    const isPhone = ${isPhone ? "true" : "false"};
    const vw = window.innerWidth;
    const errors = Array.isArray(window.__lookErrors) ? window.__lookErrors.splice(0) : [];
    const overflow = [];
    const targets = [];
    const fields = [];
    const contrastFaults = [];
    let lowestContrast = null;
    let smallestTargetVal = Infinity;
    let smallestTarget = null;
    let overPicture = 0;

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
      if (inClosedDetails(el) || el.closest(".sr-only, .atlas-sr-only, [hidden]")) return true;
      for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
        const cs = getComputedStyle(cur);
        if (cs.display === "none" || cs.visibility === "hidden" || parseFloat(cs.opacity) === 0) return true;
        if (cs.clip === "rect(0px, 0px, 0px, 0px)" || cs.clip === "rect(0px 0px 0px 0px)" || cs.clipPath === "inset(50%)") return true;
      }
      const r = el.getBoundingClientRect();
      if (r.width < 0.5 || r.height < 0.5) return true;
      return false;
    };

    const describeEl = el => {
      const tag = el.tagName.toLowerCase();
      const cls = typeof el.className === "string" && el.className.trim()
        ? "." + el.className.trim().split(/\\s+/).slice(0, 2).join(".")
        : "";
      const txt = (el.getAttribute("aria-label") || el.textContent || el.getAttribute("placeholder") || el.getAttribute("name") || "")
        .trim().replace(/\\s+/g, " ").slice(0, 32);
      return tag + cls + (txt ? ' "' + txt + '"' : "");
    };

    // 1. Sideways scrolling of the page itself
    const docEl = document.documentElement;
    if (docEl.scrollWidth > vw + 1) {
      overflow.push("html scrollWidth=" + docEl.scrollWidth + " > innerWidth=" + vw);
    }
    if (document.body && document.body.scrollWidth > vw + 1) {
      const bcs = getComputedStyle(document.body);
      if (bcs.overflowX !== "hidden" && bcs.overflowX !== "clip") {
        overflow.push("body scrollWidth=" + document.body.scrollWidth + " > innerWidth=" + vw);
      }
    }

    // 2. Touch targets (>= 44x44 on phone widths) and field font size (>= 16px on phone widths)
    const isProseLink = el => {
      if (el.tagName !== "A") return false;
      if (el.classList.contains("button") || el.classList.contains("btn") || el.classList.contains("cmp-try")) return false;
      const proseParent = el.closest("p, li, small, blockquote, td, dd, figcaption");
      if (!proseParent) return false;
      const parentText = (proseParent.textContent || "").trim();
      const linkText = (el.textContent || "").trim();
      if (parentText === linkText) return false;
      return true;
    };

    const unionRect = (a, b) => ({
      left: Math.min(a.left, b.left),
      top: Math.min(a.top, b.top),
      right: Math.max(a.right, b.right),
      bottom: Math.max(a.bottom, b.bottom),
      width: Math.max(a.right, b.right) - Math.min(a.left, b.left),
      height: Math.max(a.bottom, b.bottom) - Math.min(a.top, b.top),
    });

    const labelFor = el => {
      const wrap = el.closest("label");
      if (wrap) return wrap;
      if (el.id) {
        try {
          const linked = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
          if (linked) return linked;
        } catch {}
      }
      return null;
    };

    const targetSel = "button, summary, [role=tab], [role=button], [role=option], [role=switch], select, textarea, input:not([type=hidden]):not([type=range]):not([type=file]), a[href]";
    const seenTargets = new Set();
    for (const el of document.querySelectorAll(targetSel)) {
      const isCheck = el.tagName === "INPUT" && (el.type === "checkbox" || el.type === "radio");
      const lbl = (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT") ? labelFor(el) : null;

      if (isCheck && lbl) {
        if (isHidden(lbl) || seenTargets.has(lbl)) continue;
        seenTargets.add(lbl);
        if (isPhone) {
          const r = lbl.getBoundingClientRect();
          const minDim = Math.min(r.width, r.height);
          if (minDim < smallestTargetVal) {
            smallestTargetVal = minDim;
            smallestTarget = Math.round(r.width) + "x" + Math.round(r.height);
          }
          if (r.width < 43.5 || r.height < 43.5) {
            targets.push({ element: describeEl(lbl), value: Math.round(r.width) + "x" + Math.round(r.height) + " < 44x44" });
          }
        }
        continue;
      }

      if (isHidden(el) || seenTargets.has(el)) continue;
      if (el.tagName === "A" && isProseLink(el)) continue;
      seenTargets.add(el);

      const isField = el.tagName === "TEXTAREA" || el.tagName === "SELECT" ||
        (el.tagName === "INPUT" && !["hidden", "checkbox", "radio", "range", "file", "button", "submit", "reset", "color"].includes((el.type || "text").toLowerCase()));

      if (isPhone) {
        let box = el.getBoundingClientRect();
        if (lbl && !isHidden(lbl)) box = unionRect(box, lbl.getBoundingClientRect());
        const minDim = Math.min(box.width, box.height);
        if (minDim < smallestTargetVal) {
          smallestTargetVal = minDim;
          smallestTarget = Math.round(box.width) + "x" + Math.round(box.height);
        }
        if (box.width < 43.5 || box.height < 43.5) {
          targets.push({ element: describeEl(el), value: Math.round(box.width) + "x" + Math.round(box.height) + " < 44x44" });
        }
        if (isField) {
          const fs = parseFloat(getComputedStyle(el).fontSize);
          if (Number.isFinite(fs) && fs < 15.95) {
            fields.push({ element: describeEl(el), value: fs.toFixed(1) + "px < 16px" });
          }
        }
      }
    }

    // 3. Contrast of every visible text node through semi-transparent layers; count text over pictures
    const rootBg = [0, 0, 0, 1];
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
    const lum = rgb => 0.2126 * lin(rgb[0]) + 0.7152 * lin(rgb[1]) + 0.0722 * lin(rgb[2]);
    const contrastRatio = (a, b) => {
      const l1 = lum(a), l2 = lum(b);
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    };

    // Collect large visible picture elements (img, canvas, video, picture, large svg) to detect text over pictures
    const picRects = [];
    for (const media of document.querySelectorAll("img, canvas, video, picture, svg")) {
      if (isHidden(media)) continue;
      const r = media.getBoundingClientRect();
      if (media.tagName.toLowerCase() === "svg" && (r.width < 48 || r.height < 48)) continue;
      picRects.push({ el: media, r });
    }
    const intersects = (a, b) => a.left < b.right - 1 && a.right > b.left + 1 && a.top < b.bottom - 1 && a.bottom > b.top + 1;

    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    const checkedEls = new Set();
    let tn;
    while ((tn = walker.nextNode())) {
      const txt = (tn.nodeValue || "").trim();
      if (!txt) continue;
      const el = tn.parentElement;
      if (!el || checkedEls.has(el)) continue;
      if (el.closest("script, style, noscript, template, option")) continue;
      checkedEls.add(el);
      if (isHidden(el)) continue;

      if (el.closest("svg")) {
        overPicture++;
        continue;
      }

      const cs = getComputedStyle(el);
      const bgClip = cs.backgroundClip || cs.webkitBackgroundClip || "";
      if (bgClip === "text") {
        overPicture++;
        continue;
      }
      const rawFg = parseColor(cs.color);
      if (rawFg[3] === 0) continue;

      // Walk bottom-up for exact group-opacity & semi-transparent layer compositing
      let fgLayer = rawFg.slice();
      let bgLayer = [0, 0, 0, 0];
      let hitPicture = false;
      let opaqueAncestor = null;

      for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
        const ccs = getComputedStyle(cur);
        if (bgLayer[3] < 0.92 && ccs.backgroundImage && /url\\(/i.test(ccs.backgroundImage)) {
          hitPicture = true;
          break;
        }
        const nodeBg = parseColor(ccs.backgroundColor);
        if (nodeBg[3] > 0) {
          fgLayer = over(fgLayer, nodeBg);
          bgLayer = over(bgLayer, nodeBg);
          if (!opaqueAncestor && bgLayer[3] >= 0.92) opaqueAncestor = cur;
        }
        const localOp = Number.isFinite(parseFloat(ccs.opacity)) ? parseFloat(ccs.opacity) : 1;
        if (localOp < 1) {
          fgLayer = [fgLayer[0], fgLayer[1], fgLayer[2], fgLayer[3] * localOp];
          bgLayer = [bgLayer[0], bgLayer[1], bgLayer[2], bgLayer[3] * localOp];
        }
      }

      if (!hitPicture && picRects.length) {
        range.selectNodeContents(tn);
        const tr = range.getBoundingClientRect();
        if (tr.width > 0.5 && tr.height > 0.5) {
          for (const pic of picRects) {
            if (pic.el.contains(el) || el.contains(pic.el)) continue;
            if (!intersects(tr, pic.r)) continue;
            // If an opaque container strictly inside the picture's parent covers the text, text is on that solid card, not on the picture.
            if (opaqueAncestor && opaqueAncestor !== document.body && opaqueAncestor !== document.documentElement && !opaqueAncestor.contains(pic.el)) {
              continue;
            }
            hitPicture = true;
            break;
          }
        }
      }

      if (hitPicture) {
        overPicture++;
        continue;
      }

      const finalFg = over(fgLayer, rootBg);
      const finalBg = over(bgLayer, rootBg);
      const cr = contrastRatio(finalFg, finalBg);
      if (lowestContrast === null || cr < lowestContrast) lowestContrast = cr;

      const fs = parseFloat(cs.fontSize) || 14;
      const fw = parseInt(cs.fontWeight, 10) || 400;
      const isLarge = fs >= 24 || (fs >= 18.66 && fw >= 700);
      const minCr = isLarge ? 3.0 : 4.5;
      if (cr < minCr) {
        contrastFaults.push({
          element: describeEl(el),
          value: '"' + txt.slice(0, 28) + '" ' + cr.toFixed(2) + ":1 < " + minCr,
        });
      }
    }

    return {
      errors,
      overflow,
      targets,
      fields,
      contrastFaults,
      lowestContrast,
      smallestTarget,
      overPicture,
    };
  })()`
}

async function setReducedMotion(page: Page, reduce: boolean) {
  await page.cdp("Emulation.setEmulatedMedia", {
    features: [
      { name: "prefers-color-scheme", value: "dark" },
      { name: "prefers-reduced-motion", value: reduce ? "reduce" : "no-preference" },
    ],
  })
}

async function checkReducedMotion(page: Page, scope: string, pageName: string, width: string) {
  await setReducedMotion(page, true)
  await Bun.sleep(70)
  const running = await page.eval<string[]>(`(() => {
    const out = [];
    for (const a of document.getAnimations({ subtree: true })) {
      if (a.playState !== "running") continue;
      const target = a.effect && a.effect.target;
      const name = target && target.tagName
        ? target.tagName.toLowerCase() + (target.className ? "." + String(target.className).trim().split(/\\s+/)[0] : "")
        : "animation";
      out.push(name);
    }
    return out;
  })()`)
  await setReducedMotion(page, false)
  if (running.length) {
    addFault(scope, pageName, width, running[0]!, `${running.length} animation(s) running under prefers-reduced-motion`)
  }
}

async function checkSystemDialog(page: Page, lookId: LookId) {
  const triggerFound = await page.eval<{ ok: boolean; desc: string }>(`(() => {
    const isVis = el => {
      const cs = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      return cs.display !== "none" && cs.visibility !== "hidden" && r.width > 0.5 && r.height > 0.5;
    };
    const byAttr = [...document.querySelectorAll("[data-open-dialog], [data-dialog-open], [aria-haspopup='dialog'], button[aria-controls]")]
      .find(el => {
        if (!isVis(el)) return false;
        const ctrl = el.getAttribute("aria-controls");
        if (ctrl && !el.hasAttribute("data-open-dialog") && !el.hasAttribute("data-dialog-open") && el.getAttribute("aria-haspopup") !== "dialog") {
          const target = document.getElementById(ctrl);
          return Boolean(target && (target.tagName === "DIALOG" || target.getAttribute("role") === "dialog"));
        }
        return true;
      });
    const byText = [...document.querySelectorAll("button, [role='button']")]
      .find(el => isVis(el) && /\\b(dialog|modal|sheet)\\b/i.test((el.textContent || "") + " " + (el.getAttribute("aria-label") || "")));
    const btn = byAttr || byText;
    if (!btn) return { ok: false, desc: "no dialog trigger button found" };
    btn.click();
    return { ok: true, desc: (btn.textContent || btn.tagName).trim().slice(0, 40) };
  })()`)

  if (!triggerFound.ok) {
    addFault(lookId, "system", "1440x900", "dialog", triggerFound.desc)
    return
  }

  const isDialogOpenExpr = `(() => {
    const nat = document.querySelector("dialog[open]");
    if (nat) {
      const r = nat.getBoundingClientRect();
      if (r.width > 1 && r.height > 1) return true;
    }
    for (const el of document.querySelectorAll("[role='dialog'], [aria-modal='true']")) {
      if (el.hasAttribute("hidden") || el.getAttribute("aria-hidden") === "true") continue;
      const cs = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      if (cs.display !== "none" && cs.visibility !== "hidden" && parseFloat(cs.opacity) > 0 && r.width > 1 && r.height > 1) return true;
    }
    return false;
  })()`

  let opened = false
  try {
    await page.waitFor(isDialogOpenExpr, { timeout: 2_000, interval: 40, label: `${lookId} system dialog open` })
    opened = true
  } catch {
    addFault(lookId, "system", "1440x900", `dialog (${triggerFound.desc})`, "did not open on click")
  }
  if (!opened) return

  await page.press("Escape")
  try {
    await page.waitFor(`!(${isDialogOpenExpr})`, { timeout: 2_000, interval: 40, label: `${lookId} system dialog close` })
  } catch {
    addFault(lookId, "system", "1440x900", "dialog", "Escape did not close dialog")
  }
}

const VIEWPORTS = [
  { label: "360x640", width: 360, height: 640, scale: 2, mobile: true, touch: true },
  { label: "390x844", width: 390, height: 844, scale: 2, mobile: true, touch: true },
  { label: "1440x900", width: 1440, height: 900, scale: 1, mobile: false, touch: false },
] as const

async function auditCurrentPage(page: Page, scope: string, pageName: string, vp: (typeof VIEWPORTS)[number]): Promise<PageAuditResult> {
  await page.setViewport(vp)
  await Bun.sleep(40)
  const res = await page.eval<PageAuditResult>(buildLookAuditScript(vp.mobile))
  for (const err of res.errors) addFault(scope, pageName, vp.label, "console", err)
  for (const ov of res.overflow) addFault(scope, pageName, vp.label, "overflow", ov)
  for (const t of res.targets) addFault(scope, pageName, vp.label, t.element, `target ${t.value}`)
  for (const f of res.fields) addFault(scope, pageName, vp.label, f.element, `field font ${f.value}`)
  for (const c of res.contrastFaults) addFault(scope, pageName, vp.label, c.element, `contrast ${c.value}`)
  return res
}

async function checkLookBrowser(
  page: Page,
  srv: IchorServer,
  look: Look,
  weights: Record<PageId, { raw: number; gzip: number }>,
): Promise<void> {
  let lookMin: { ratio: number; page: PageId } | undefined
  for (const pageId of PAGE_IDS) {
    await page.setViewport(VIEWPORTS[0])
    await page.goto(`${srv.url}/looks/${look.id}/${pageId}`)
    await Bun.sleep(40)

    let minCr: number | null = null
    let minTargetStr: string | null = null
    let minTargetVal = Infinity
    let maxOverPic = 0

    for (const vp of VIEWPORTS) {
      const res = await auditCurrentPage(page, look.id, pageId, vp)
      if (res.lowestContrast !== null && (minCr === null || res.lowestContrast < minCr)) {
        minCr = res.lowestContrast
      }
      if (res.smallestTarget) {
        const [w = 0, h = 0] = res.smallestTarget.split("x").map(Number)
        const m = Math.min(w, h)
        if (m < minTargetVal) {
          minTargetVal = m
          minTargetStr = res.smallestTarget
        }
      }
      if (res.overPicture > maxOverPic) maxOverPic = res.overPicture
      if (vp.label === "390x844") {
        await checkReducedMotion(page, look.id, pageId, vp.label)
      }
    }

    if (pageId === "system") {
      await checkSystemDialog(page, look.id)
    }

    if (maxOverPic > 0) {
      overPicNotes.push(`${look.id}/${pageId}: ${maxOverPic} text node(s) over pictures (not measured)`)
    }

    if (minCr !== null && (!lookMin || minCr < lookMin.ratio)) lookMin = { ratio: minCr, page: pageId }

    rows.push({
      look: look.id,
      page: pageId,
      minContrast: minCr !== null ? `${minCr.toFixed(1)}:1` : "n/a",
      minTarget: minTargetStr ?? "n/a",
      gzipKb: (weights[pageId].gzip / 1024).toFixed(1),
    })
  }
  if (lookMin) checkShownContrast(look.id, lookMin.ratio, lookMin.page)
}

/** The number /looks shows for a look must be the lowest one measured on its pages. */
function checkShownContrast(id: LookId, measured: number, page: PageId) {
  const html = comparePage({ looks: LOOKS, weight: { first: 0, second: 0, third: 0 } })
  const card = html.split("<article").find(part => part.includes(`data-look="${id}"`))
  const shown = card?.match(/<strong class="cmp-num">([^<]*):1<\/strong>/)?.[1]
  if (shown !== measured.toFixed(1)) {
    addFault(id, "/looks", "all", "lowest contrast", `/looks shows ${shown ?? "n/a"}:1, measured ${measured.toFixed(1)}:1 on ${page}`)
  }
}

async function checkCompareBrowser(page: Page, srv: IchorServer): Promise<void> {
  // 1. Desktop 1440x900: three frames load, switching page updates all three, and page passes audits
  await page.setViewport(VIEWPORTS[2])
  await page.goto(`${srv.url}/looks`)
  await page.waitFor(
    `(() => {
      const fs = [...document.querySelectorAll("iframe.cmp-frame")];
      return fs.length === 3 && fs.every(f =>
        f.contentDocument &&
        f.contentDocument.readyState === "complete" &&
        f.contentDocument.body &&
        f.contentDocument.body.dataset.page === "start" &&
        (f.contentDocument.body.innerText || "").trim().length > 0
      );
    })()`,
    { timeout: 10_000, label: "all three /looks frames loaded" },
  )

  const frameInfo = await page.eval<{ count: number; titlesOk: boolean; allVisible: boolean; bottoms: number[] }>(`(() => {
    const fs = [...document.querySelectorAll("iframe.cmp-frame")];
    const cards = [...document.querySelectorAll(".cmp-card")];
    const bottoms = cards.map(c => Math.round(c.getBoundingClientRect().bottom));
    return {
      count: fs.length,
      titlesOk: fs.every(f => Boolean((f.getAttribute("title") || "").trim())),
      allVisible: cards.length === 3 && bottoms.every(b => b <= window.innerHeight + 2),
      bottoms,
    };
  })()`)
  if (frameInfo.count !== 3) addFault("compare", "/looks", "1440x900", "iframe", `found ${frameInfo.count} frames, want 3`)
  if (!frameInfo.titlesOk) addFault("compare", "/looks", "1440x900", "iframe[title]", "missing screen-reader title")
  if (!frameInfo.allVisible) {
    addFault("compare", "/looks", "1440x900", ".cmp-card", `bottoms [${frameInfo.bottoms.join(", ")}] exceed 900px viewport`)
  }

  const deskRes = await auditCurrentPage(page, "compare", "/looks", VIEWPORTS[2])
  await checkReducedMotion(page, "compare", "/looks", VIEWPORTS[2].label)

  // Choosing another page ("Teach models") changes all three frames
  const switched = await page.eval<boolean>(`(() => {
    const btn = document.querySelector(".cmp-page-btn[data-page='teach']");
    if (!btn) return false;
    btn.click();
    return true;
  })()`)
  if (!switched) {
    addFault("compare", "/looks", "1440x900", ".cmp-page-btn[data-page='teach']", "button not found")
  } else {
    try {
      await page.waitFor(
        `(() => {
          const fs = [...document.querySelectorAll("iframe.cmp-frame")];
          return fs.length === 3 && fs.every(f =>
            (f.getAttribute("src") || "").endsWith("/teach") &&
            f.contentDocument &&
            f.contentDocument.readyState === "complete" &&
            f.contentDocument.body &&
            f.contentDocument.body.dataset.page === "teach"
          );
        })()`,
        { timeout: 10_000, label: "all three frames switched to /teach" },
      )
    } catch {
      const srcs = await page.eval<string[]>(`[...document.querySelectorAll("iframe.cmp-frame")].map(f => f.getAttribute("src") || "")`)
      addFault("compare", "/looks", "1440x900", "page switch", `frames did not all load /teach: ${srcs.join(", ")}`)
    }
  }

  // Wide-screen Phone / Desktop switch works cleanly
  const modeOk = await page.eval<boolean>(`(() => {
    const root = document.querySelector(".cmp-root");
    const desk = document.querySelector(".cmp-mode-btn[data-mode='desktop']");
    const phone = document.querySelector(".cmp-mode-btn[data-mode='phone']");
    if (!root || !desk || !phone) return false;
    desk.click();
    const isDesk = root.getAttribute("data-mode") === "desktop";
    phone.click();
    const isPhone = root.getAttribute("data-mode") === "phone";
    return isDesk && isPhone;
  })()`)
  if (!modeOk) addFault("compare", "/looks", "1440x900", ".cmp-mode", "Phone/Desktop switch did not toggle data-mode")

  // 2. Phone 390x844 (touch): reload cleanly at 390px and audit
  await page.setViewport(VIEWPORTS[1])
  await page.goto(`${srv.url}/looks`)
  await Bun.sleep(100)
  const phoneRes = await auditCurrentPage(page, "compare", "/looks", VIEWPORTS[1])
  await checkReducedMotion(page, "compare", "/looks", VIEWPORTS[1].label)

  const jumpOk = await page.eval<boolean>(`(() => {
    const second = document.querySelector(".cmp-jump-btn[data-jump='second']");
    if (!second) return false;
    second.click();
    return second.getAttribute("aria-pressed") === "true";
  })()`)
  if (!jumpOk) addFault("compare", "/looks", "390x844", ".cmp-jump", "First/Second/Third jump button did not activate")

  const minCr =
    deskRes.lowestContrast !== null && phoneRes.lowestContrast !== null
      ? Math.min(deskRes.lowestContrast, phoneRes.lowestContrast)
      : deskRes.lowestContrast ?? phoneRes.lowestContrast

  const compareHtmlBytes = Bun.gzipSync(
    new TextEncoder().encode(
      comparePage({
        looks: LOOKS,
        weight: { first: 0, second: 0, third: 0 },
      }),
    ),
  ).byteLength
  const compareCssBytes = Bun.gzipSync(new Uint8Array(readFileSync(join(REPO, "src/looks/compare.css")))).byteLength
  const compareJsBytes = Bun.gzipSync(new Uint8Array(readFileSync(join(REPO, "src/looks/compare.js")))).byteLength

  rows.push({
    look: "compare",
    page: "/looks",
    minContrast: minCr !== null ? `${minCr.toFixed(1)}:1` : "n/a",
    minTarget: phoneRes.smallestTarget ?? "n/a",
    gzipKb: ((compareHtmlBytes + compareCssBytes + compareJsBytes) / 1024).toFixed(1),
  })
}

function printTable(tableRows: TableRow[]) {
  if (!tableRows.length) return
  const headers = ["look", "page", "min contrast", "min target", "gzip KB"] as const
  const widths = headers.map((h, i) => {
    const vals = tableRows.map(r => [r.look, r.page, r.minContrast, r.minTarget, r.gzipKb][i]!)
    return Math.max(h.length, ...vals.map(v => v.length))
  })
  const fmt = (cols: readonly string[]) => cols.map((c, i) => c.padEnd(widths[i]!)).join("  ")
  console.log(fmt(headers))
  console.log(widths.map(w => "-".repeat(w)).join("  "))
  for (const r of tableRows) {
    console.log(fmt([r.look, r.page, r.minContrast, r.minTarget, r.gzipKb]))
  }
}

// --- Main run ---

const lookScopes = scopes.filter((s): s is LookId => s === "first" || s === "second" || s === "third")
const needServer = scopes.includes("server") || lookScopes.length > 0 || scopes.includes("compare")
const needBrowser = lookScopes.length > 0 || scopes.includes("compare")
const weightsByLook = new Map<LookId, Record<PageId, { raw: number; gzip: number }>>()

// 1. Static checks (always run, even without Chromium)
for (const id of lookScopes) {
  const look = LOOKS.find(l => l.id === id)
  if (!look) {
    addFault(id, "all.ts", "static", "LOOKS", `look "${id}" missing from LOOKS`)
    continue
  }
  weightsByLook.set(id, await checkLookStatic(look))
}
if (scopes.includes("compare")) {
  await checkCompareStatic()
}

// 2. Server and browser checks (one server, one browser, closed in finally)
const chrome = needBrowser ? findChromium() : null
if (needBrowser && !chrome) {
  console.log("No Chromium found: browser checks skipped; static and server checks still ran.")
  for (const id of lookScopes) {
    const weights = weightsByLook.get(id)
    if (!weights) continue
    for (const page of PAGE_IDS) {
      rows.push({
        look: id,
        page,
        minContrast: "no browser",
        minTarget: "no browser",
        gzipKb: (weights[page].gzip / 1024).toFixed(1),
      })
    }
  }
}

let server: IchorServer | undefined
try {
  if (needServer && (scopes.includes("server") || chrome)) {
    server = await startLooksServer()
    if (scopes.includes("server")) {
      await checkServer(server)
    }
    if (chrome && needBrowser) {
      await withPage({ chromeBin: chrome, viewport: VIEWPORTS[2] }, async page => {
        await page.cdp("Page.addScriptToEvaluateOnNewDocument", { source: BOOTSTRAP_ERRORS_SCRIPT })
        await server!.signIn(page)
        for (const id of lookScopes) {
          const look = LOOKS.find(l => l.id === id)
          const weights = weightsByLook.get(id)
          if (look && weights) await checkLookBrowser(page, server!, look, weights)
        }
        if (scopes.includes("compare")) {
          await checkCompareBrowser(page, server!)
        }
      })
    }
  }
} finally {
  if (server) await server.close()
}

if (overPicNotes.length) {
  console.log("Text over pictures (not measured):")
  for (const n of overPicNotes) console.log(`  ${n}`)
}

if (faults.length) {
  console.error(`Looks check failed with ${faults.length} fault(s):`)
  for (const f of faults) {
    console.error(`  [${f.scope}] ${f.page} @ ${f.width} | ${f.element} | ${f.value}`)
  }
  need(false, `Looks check failed (${faults.length} fault(s)).`)
}

printTable(rows)
console.log(`Looks check passed (${scopes.join(", ")}).`)
process.exit(0)
