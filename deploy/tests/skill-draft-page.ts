/**
 * Browser regression & screenshot check for the reusable private skill draft editor
 * on delivered quests (`Make skill`).
 *
 * - Isolated startup: real `src/main.ts` with empty `ICHOR_HOME`, `ICHOR_EMPTY=1`, no `ICHOR_DEV`
 *   (real production bundle + CSP).
 * - Supports `--capture=before` and `--capture=after` for paired screenshots at 360, 390 and 1440 px
 *   in Chromium and WebKit. Paired captures require both browsers.
 * - Optional `--shots <dir>` overrides `$HOME/ichor/shots/skill-draft`.
 * - Optional `--require-browser` exits non-zero when Chromium is unavailable.
 */
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { basename, join, resolve } from "node:path"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { Project, Quest, Task, User } from "../../src/types.ts"
import { QuestPageView } from "../../src/web/game/quest.tsx"
import { findWebKit } from "../phone-webkit.ts"
import { findChromium } from "../logo-shots.ts"
import { started } from "../pace.ts"
import { freePort } from "../side.ts"

const REPO = resolve(import.meta.dir, "../..")
const captureArg = process.argv.find(a => a.startsWith("--capture="))?.slice("--capture=".length)
if (captureArg && captureArg !== "before" && captureArg !== "after") {
  throw new Error(`Invalid --capture value "${captureArg}". Use --capture=before or --capture=after.`)
}
const isBefore = captureArg === "before"
const prefix = captureArg ? `${captureArg}-` : ""
const requireBrowser = process.argv.includes("--require-browser")

const shotsFlagIdx = process.argv.indexOf("--shots")
const shotsDir = shotsFlagIdx >= 0 && process.argv[shotsFlagIdx + 1]
  ? resolve(process.argv[shotsFlagIdx + 1]!)
  : join(process.env.HOME || homedir() || tmpdir(), "ichor", "shots", "skill-draft")
mkdirSync(shotsDir, { recursive: true })

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

const NOW = Date.parse("2026-12-27T18:00:00Z")
const OWNER: User = { id: "u-owner", name: "Owner", email: "owner@example.invalid", role: "owner", at: NOW - 86_400_000 }
const MEMBER: User = { id: "u-member", name: "Member", email: "member@example.invalid", role: "member", at: NOW - 86_400_000 }
const GUEST: User = { id: "u-guest", name: "Guest", email: "guest@example.invalid", role: "guest", at: NOW - 86_400_000 }

const PROJECT: Project = {
  id: "p-ichor",
  name: "Ichor",
  url: "https://example.invalid/ichor.git",
  branch: "main",
  rule: "any",
  servers: [],
  push: "ask",
  live: "https://example.invalid/version",
  models: { god: "c/o", leader: "c/o", party: "c/s", judge: "c/o", helper: "c/h" },
}

const DELIVERED_QUEST: Quest = {
  id: "q-delivered-100",
  n: 100,
  project: PROJECT.id,
  title: "Turn a delivered quest into a reusable skill",
  goal: "Generate a private skill draft and share only after explicit acceptance.",
  built: "Added a private reusable skill editor with exact sharing preview.",
  state: "delivered",
  round: 1,
  at: NOW - 3_600_000,
  ended: NOW - 300_000,
  by: OWNER.id,
}

const ACTIVE_QUEST: Quest = {
  ...DELIVERED_QUEST,
  id: "q-active-101",
  n: 101,
  title: "Active quest in progress",
  state: "working",
  ended: undefined,
}

const MEMBER_SCOPED_QUEST: Quest = {
  ...DELIVERED_QUEST,
  id: "q-scoped-102",
  n: 102,
  may: ["say"],
}

const TASKS: Task[] = [
  {
    id: "t-1",
    n: 1,
    quest: DELIVERED_QUEST.id,
    title: "Build reusable draft editor",
    brief: "Create the lazy editor with exact preview and safe state handling.",
    done_means: "Draft editing, saving, cancellation and explicit acceptance work.",
    after: [],
    tries: 1,
    state: "done",
  },
]

const INITIAL_DRAFT_NAME = "verify-delivered-work"
const INITIAL_DRAFT_TEXT = [
  "---",
  "name: verify-delivered-work",
  "description: Verify delivered changes with isolated checks and exact proof.",
  "---",
  "",
  "## When to use",
  "After finishing a change that needs repeatable verification.",
  "",
  "## Steps",
  "1. Run the isolated regression fixture.",
  "2. Inspect narrow and desktop screenshots.",
  "3. Record exact command output before finishing.",
  "",
  "## Verification",
  "All assertions pass with zero horizontal overflow.",
].join("\n")

const EDITED_DRAFT_TEXT = INITIAL_DRAFT_TEXT + "\n\n## Extra note\nEdited locally before saving."

// ==========================================================================
// 1. STATIC SSR ROLE & STATE VISIBILITY CHECKS
// ==========================================================================

function renderQuest(q: Quest, opts: { me?: User; guest?: boolean; locked?: boolean } = {}) {
  return renderToStaticMarkup(createElement(QuestPageView, {
    q,
    questId: q.id,
    tasks: q.id === DELIVERED_QUEST.id ? TASKS : [],
    quests: [q],
    allTasks: q.id === DELIVERED_QUEST.id ? TASKS : [],
    project: PROJECT,
    leaders: [],
    users: [OWNER, MEMBER, GUEST],
    media: [],
    me: opts.me,
    guest: opts.guest,
    locked: opts.locked,
    backTo: "#w/p-ichor",
    backLabel: "Back to Ichor",
    backShort: "Back",
    now: NOW,
    tell: () => true,
  }))
}

if (!isBefore) {
  const ownerHtml = renderQuest(DELIVERED_QUEST, { me: OWNER })
  need(ownerHtml.includes("data-make-skill") && ownerHtml.includes("Make skill"), "Confirmed global owner must see Make skill on delivered quest")

  const noMeHtml = renderQuest(DELIVERED_QUEST, { me: undefined })
  need(!noMeHtml.includes("data-make-skill"), "Unconfirmed owner (undefined me) must NOT see Make skill")

  const memberHtml = renderQuest(DELIVERED_QUEST, { me: MEMBER })
  need(!memberHtml.includes("data-make-skill"), "Member must NOT see Make skill")

  const scopedHtml = renderQuest(MEMBER_SCOPED_QUEST, { me: OWNER })
  need(!scopedHtml.includes("data-make-skill"), "Scoped quest (q.may present) must NOT see Make skill")

  const guestHtml = renderQuest(DELIVERED_QUEST, { me: GUEST, guest: true })
  need(!guestHtml.includes("data-make-skill"), "Guest must NOT see Make skill")

  const archivedHtml = renderQuest(DELIVERED_QUEST, { me: OWNER, locked: true })
  need(!archivedHtml.includes("data-make-skill"), "Archived workspace must NOT see Make skill")

  const activeHtml = renderQuest(ACTIVE_QUEST, { me: OWNER })
  need(!activeHtml.includes("data-make-skill"), "Non-delivered quest must NOT see Make skill")

  console.log("Static SSR role & state visibility checks passed.")
} else {
  console.log("Capture mode=before: skipping post-change Make skill SSR assertions.")
}

// ==========================================================================
// 2. BROWSER DISCOVERY & DIAGNOSTICS
// ==========================================================================

const chromeBin = findChromium()
let webkitInfo = findWebKit()
// Proofs run with an isolated HOME. The worker image also keeps browsers
// in /opt/browsers even when the forwarded cache contains only Chromium.
for (const cache of new Set([
  process.env.PLAYWRIGHT_BROWSERS_PATH?.trim(),
  process.env.XDG_CACHE_HOME && join(process.env.XDG_CACHE_HOME, "ms-playwright"),
  "/opt/browsers",
  "/ms-playwright",
])) {
  if (webkitInfo.bin) break
  if (!cache) continue
  let entries: string[]
  try { entries = readdirSync(cache) } catch { continue }
  const wrappers = entries.filter(name => name.startsWith("webkit-"))
    .map(name => join(cache, name, "pw_run.sh")).filter(path => existsSync(path))
  if (wrappers.length) webkitInfo = findWebKit(wrappers)
}

if (captureArg) {
  need(chromeBin, "Paired captures require Chromium")
  need(webkitInfo.bin, `Paired captures require WebKit: ${webkitInfo.why}`)
}
if (!chromeBin) {
  console.log("Chromium not installed; skipping Chromium checks in deploy/tests/skill-draft-page.ts.")
}
if (!webkitInfo.bin) {
  console.log(`WebKit not installed; skipping WebKit checks in deploy/tests/skill-draft-page.ts. (${webkitInfo.why})`)
}
if (!chromeBin && !webkitInfo.bin) {
  console.log("No browser available for skill-draft-page.ts. Safari on a real iPhone was not tried.")
  process.exit(requireBrowser ? 1 : 0)
}
if (!chromeBin && requireBrowser) {
  console.error("Chromium is required (--require-browser) but was not found.")
  process.exit(1)
}

const tmp = mkdtempSync("/tmp/ichor-skill-draft-browser-")
const ichorHome = join(tmp, "ichor")
mkdirSync(ichorHome, { recursive: true })
const appPort = freePort()
const baseUrl = `http://127.0.0.1:${appPort}`

const app = Bun.spawn([process.execPath, "src/main.ts"], {
  cwd: REPO,
  stdout: "pipe",
  stderr: "pipe",
  env: {
    PATH: process.env.PATH!,
    HOME: tmp,
    ICHOR_HOME: ichorHome,
    ICHOR_HOST: "127.0.0.1",
    ICHOR_PORT: String(appPort),
    ICHOR_ORIGIN: baseUrl,
    ICHOR_OWNER: OWNER.email,
    ICHOR_EMPTY: "1",
  },
})

const savedShots: string[] = []
const WIDTHS = [
  [360, 740, true],
  [390, 844, true],
  [1440, 900, false],
] as const

function buildMockInitScript() {
  return `(() => {
    window.__pageErrors = [];
    window.__cspErrors = [];
    window.__sentOrders = [];
    window.__draftMode = sessionStorage.getItem("__draftMode") || "normal";
    window.__draftState = (() => {
      try {
        const s = sessionStorage.getItem("__serverDraft");
        if (s) return JSON.parse(s);
      } catch {}
      return {
        source: { kind: "quest", id: ${JSON.stringify(DELIVERED_QUEST.id)} },
        revision: "rev-1",
        name: ${JSON.stringify(INITIAL_DRAFT_NAME)},
        text: ${JSON.stringify(INITIAL_DRAFT_TEXT)},
        status: "draft",
      };
    })();
    window.__saveServerDraft = d => {
      window.__draftState = d;
      try { sessionStorage.setItem("__serverDraft", JSON.stringify(d)); } catch {}
    };
    window.__setDraftMode = m => {
      window.__draftMode = m;
      try { sessionStorage.setItem("__draftMode", m); } catch {}
    };

    window.addEventListener("error", e => window.__pageErrors.push(e.message || "error"));
    window.addEventListener("unhandledrejection", e => window.__pageErrors.push(String(e.reason || "rejection")));
    document.addEventListener("securitypolicyviolation", e => window.__cspErrors.push(e.violatedDirective + ":" + (e.blockedURI || "inline")));

    try {
      if ("serviceWorker" in navigator && navigator.serviceWorker) {
        Object.defineProperty(navigator.serviceWorker, "register", { value: () => new Promise(() => {}), configurable: true });
      }
    } catch {}

    const ROLE = () => new URLSearchParams(location.search).get("mockRole") || sessionStorage.getItem("__mockRole") || "owner";
    const BASE_DOCS = ${JSON.stringify({
      project: [PROJECT],
      server: [{ id: "gamma", ssh: "gamma.invalid", on: true, agent: { joined: NOW - 86_400_000, connected: true, seen: NOW - 5_000, only: true } }],
      user: [OWNER, MEMBER, GUEST],
      // A settings document would require the full rent configuration for owner alerts.
      settings: [],
      quest: [DELIVERED_QUEST, ACTIVE_QUEST],
      task: TASKS,
      leader: [],
      tavern: [],
      room: [],
      message: [],
      media: [],
      routine: [],
      habit: [],
      schedule: [],
      todo: [],
    })};

    const RealWS = window.WebSocket;
    let activeSock = null;
    window.__pushLive = msg => {
      if (activeSock && activeSock.onmessage) {
        activeSock.onmessage({ data: JSON.stringify(msg) });
      }
    };
    window.__replyDraftTicket = (ticket, draft) => {
      if (activeSock && activeSock.onmessage) {
        activeSock.onmessage({ data: JSON.stringify({ skillDraft: { ticket, output: JSON.stringify(draft) } }) });
      }
    };

    class MockWS {
      constructor(url) {
        this.url = String(url);
        if (!this.url.includes("/live")) return new RealWS(url);
        this.readyState = 0;
        activeSock = this;
        setTimeout(() => {
          this.readyState = 1;
          if (this.onopen) this.onopen({ type: "open" });
          const role = ROLE();
          const me = role === "guest" ? ${JSON.stringify(GUEST)} : role === "member" ? ${JSON.stringify(MEMBER)} : ${JSON.stringify(OWNER)};
          const docs = role === "guest"
            ? { ...BASE_DOCS, quest: BASE_DOCS.quest.slice(0, 1), user: [me], settings: [], server: [] }
            : role === "member"
              ? { ...BASE_DOCS, user: [me], quest: [${JSON.stringify(MEMBER_SCOPED_QUEST)}], task: [] }
              : BASE_DOCS;
          window.__helloRole = role;
          if (this.onmessage) this.onmessage({ data: JSON.stringify({
            hello: "mock-v1",
            me,
            docs,
            mark: "1",
            store: { kind: "sqlite", ok: true },
            ...(role === "guest" ? {} : { home: { state: "ok", pending: 0, failed: [] } }),
            speech: false,
          }) });
        }, 10);
      }
      send(raw) {
        if (raw === "?") {
          setTimeout(() => this.onmessage && this.onmessage({ data: JSON.stringify({ mark: "1" }) }), 5);
          return;
        }
        let msg;
        try { msg = JSON.parse(String(raw)); } catch { return; }
        window.__sentOrders.push(msg);
        const sendJson = payload => setTimeout(() => {
          if (this.readyState === 1 && this.onmessage) this.onmessage({ data: JSON.stringify(payload) });
        }, 15);

        if (msg.order === "skills.draft") {
          const mode = window.__draftMode;
          const cur = window.__draftState;
          if (msg.action === "open") {
            if (mode === "delay-open") {
              window.__pendingOpenTicket = msg.ticket;
              return;
            }
            sendJson({ skillDraft: { ticket: msg.ticket, output: JSON.stringify(cur) } });
          } else if (msg.action === "save") {
            if (mode === "fail-save") {
              sendJson({ ack: msg.ack, wrong: "Network hiccup while saving. Your edits were kept." });
              return;
            }
            if (mode === "conflict") {
              sendJson({ ack: msg.ack, wrong: "Revision conflict: a newer saved revision exists." });
              return;
            }
            const revNum = Number((cur.revision || "rev-1").replace(/\\D/g, "") || "1") + 1;
            const next = {
              source: msg.source,
              revision: "rev-" + revNum,
              name: msg.name,
              text: msg.text,
              status: "draft",
            };
            window.__saveServerDraft(next);
            sendJson({ skillDraft: { ticket: msg.ticket, output: JSON.stringify(next) } });
          } else if (msg.action === "cancel") {
            sendJson({ skillDraft: { ticket: msg.ticket, output: JSON.stringify(cur) } });
          } else if (msg.action === "accept") {
            if (mode === "uncertain-accept") {
              const pending = { ...cur, status: "accepting" };
              window.__saveServerDraft(pending);
              sendJson({ ack: msg.ack, wrong: "Connection dropped while accepting.", again: true });
              return;
            }
            if (msg.revision !== cur.revision) {
              sendJson({ ack: msg.ack, wrong: "Stale revision: save and review the latest draft first." });
              return;
            }
            const accepted = { ...cur, status: "accepted" };
            window.__saveServerDraft(accepted);
            sendJson({ skillDraft: { ticket: msg.ticket, output: JSON.stringify(accepted) } });
          }
        }
      }
      close() { this.readyState = 3; }
    }
    MockWS.CONNECTING = 0; MockWS.OPEN = 1; MockWS.CLOSING = 2; MockWS.CLOSED = 3;
    window.WebSocket = MockWS;
  })();`
}

const MEASURE_EXPR = `(mobile) => {
  const vw = window.innerWidth;
  const overflows = [];
  for (const el of document.querySelectorAll("html, body, .app, main, .gq-scroll, .gk-sheet, .gk-sheet-body, .sd-body, .sd-footer")) {
    const cs = getComputedStyle(el);
    if (cs.display === "none" || cs.visibility === "hidden" || el.clientWidth === 0) continue;
    if (el.scrollWidth > el.clientWidth + 1) overflows.push((el.className || el.tagName) + ":" + el.scrollWidth + ">" + el.clientWidth);
  }
  const smallTargets = [];
  const smallFields = [];
  const unreachable = [];
  const root = document.querySelector(".gk-sheet") || document;
  for (const el of root.querySelectorAll("button, a.gk-btn, input:not([type=hidden]), select, textarea")) {
    const cs = getComputedStyle(el);
    if (cs.display === "none" || cs.visibility === "hidden" || el.disabled) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) continue;
    const name = (el.getAttribute("aria-label") || el.textContent || el.getAttribute("name") || el.tagName).trim().replace(/\\s+/g, " ").slice(0, 32);
    if (mobile && r.height < 43.5) smallTargets.push(name + ":" + Math.round(r.height) + "px");
    if (r.left < -1 || r.right > vw + 1) unreachable.push(name + ":x=" + Math.round(r.left) + ".." + Math.round(r.right));
    if (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT") {
      const fs = parseFloat(cs.fontSize);
      if (fs < 15.95) smallFields.push(name + ":" + fs + "px");
    }
  }
  return { overflows, smallTargets, smallFields, unreachable };
}`

try {
  await started(`${baseUrl}/health`, app.exited)
  const key = readFileSync(join(ichorHome, "key"), "utf8").trim()
  const mockInitScript = buildMockInitScript()
  const questPath = (role: "owner" | "member") =>
    `/?mockRole=${role}#w/${PROJECT.id}/quest/${role === "member" ? MEMBER_SCOPED_QUEST.id : DELIVERED_QUEST.id}`

  // --- Chromium run ---
  if (chromeBin) {
    const profileDir = join(tmp, "chrome")
    mkdirSync(profileDir, { recursive: true })
    const isHeadlessShell = basename(chromeBin).includes("headless")
    const chrome = Bun.spawn([
      chromeBin,
      ...(isHeadlessShell ? [] : ["--headless=new"]),
      "--remote-debugging-port=0",
      "--no-sandbox",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "--hide-scrollbars",
      "--no-first-run",
      "--no-default-browser-check",
      `--user-data-dir=${profileDir}`,
    ], { stdout: "pipe", stderr: "pipe" })
    let cdpWs: WebSocket | undefined

    try {
      const wsUrl = await new Promise<string>((res, rej) => {
        let buf = ""
        const dec = new TextDecoder()
        const timer = setTimeout(() => rej(new Error("Chromium CDP start timeout")), 15_000)
        ;(async () => {
          const r = (chrome.stderr as ReadableStream<Uint8Array>).getReader()
          while (true) {
            const { value, done } = await r.read()
            if (done) break
            buf += dec.decode(value)
            const m = buf.match(/DevTools listening on (ws:\/\/[^\s]+)/)
            if (m) {
              clearTimeout(timer)
              res(m[1]!)
              while (!(await r.read()).done) {}
              return
            }
          }
          clearTimeout(timer)
          rej(new Error(`Chromium exited early: ${buf}`))
        })()
      })

      cdpWs = new WebSocket(wsUrl)
      let nextId = 1
      const pending = new Map<number, { ok: (v: any) => void; fail: (e: Error) => void }>()
      cdpWs.onmessage = ev => {
        const m = JSON.parse(String(ev.data))
        if (typeof m.id === "number" && pending.has(m.id)) {
          const p = pending.get(m.id)!
          pending.delete(m.id)
          if (m.error) p.fail(new Error(m.error.message))
          else p.ok(m.result)
        }
      }
      await new Promise<void>((ok, fail) => {
        cdpWs!.onopen = () => ok()
        cdpWs!.onerror = () => fail(new Error("CDP WebSocket error"))
      })

      const sendRaw = <T = any>(method: string, params: Record<string, unknown> = {}, sessionId?: string) =>
        new Promise<T>((ok, fail) => {
          const id = nextId++
          pending.set(id, { ok, fail })
          cdpWs!.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }))
        })

      const { targetId } = await sendRaw<{ targetId: string }>("Target.createTarget", { url: "about:blank" })
      const { sessionId } = await sendRaw<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true })
      const cdp = <T = any>(method: string, params: Record<string, unknown> = {}) => sendRaw<T>(method, params, sessionId)

      await cdp("Page.enable")
      await cdp("Runtime.enable")
      await cdp("Page.addScriptToEvaluateOnNewDocument", { source: mockInitScript })

      const evalPage = async <T = any>(expression: string): Promise<T> => {
        const r = await cdp<any>("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })
        if (r.exceptionDetails) throw new Error(`Page eval failed: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`)
        return r.result?.value as T
      }
      const waitFor = async (expr: string, label: string, ms = 12_000) => {
        const end = Date.now() + ms
        while (Date.now() < end) {
          try { if (await evalPage<boolean>(`Boolean(${expr})`)) return } catch {}
          await Bun.sleep(30)
        }
        const errors = await evalPage(`[...(window.__pageErrors || []), ...(window.__cspErrors || [])]`).catch(() => [])
        throw new Error(`Timed out waiting for: ${label}${errors.length ? " — " + errors.join(", ") : ""}`)
      }
      const setViewport = async (w: number, h: number, mobile: boolean) => {
        await cdp("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: mobile ? 2 : 1, mobile })
        await cdp("Emulation.setTouchEmulationEnabled", mobile ? { enabled: true, maxTouchPoints: 5 } : { enabled: false })
        await Bun.sleep(100)
      }
      const shot = async (name: string) => {
        const out = join(shotsDir, `${prefix}${name}`)
        const { data } = await cdp<{ data: string }>("Page.captureScreenshot", { format: "png" })
        writeFileSync(out, Buffer.from(data, "base64"))
        savedShots.push(out)
      }
      const checkLayout = async (label: string, mobile: boolean) => {
        const res = await evalPage<{ overflows: string[]; smallTargets: string[]; smallFields: string[]; unreachable: string[] }>(`(${MEASURE_EXPR})(${mobile})`)
        need(res.overflows.length === 0, `${label}: horizontal overflow: ${res.overflows.join(", ")}`)
        need(res.smallTargets.length === 0, `${label}: targets < 44px: ${res.smallTargets.join(", ")}`)
        need(res.smallFields.length === 0, `${label}: text fields < 16px: ${res.smallFields.join(", ")}`)
        need(res.unreachable.length === 0, `${label}: unreachable controls: ${res.unreachable.join(", ")}`)
      }

      // Sign in via real /open/<key>.
      await setViewport(1440, 900, false)
      await cdp("Page.navigate", { url: `${baseUrl}/open/${encodeURIComponent(key)}` })
      await waitFor(`document.querySelector(".app")`, "app shell loaded")

      // Delivered quest page as owner.
      await cdp("Page.navigate", { url: baseUrl + questPath("owner") })
      await waitFor(`document.querySelector(".gq-page-live")`, "delivered quest loaded")

      assert.equal(await evalPage(`!!document.querySelector("[data-make-skill]")`), !isBefore, "Owner Make skill visibility")
      for (const [w, h, mobile] of WIDTHS) {
        await setViewport(w, h, mobile)
        await shot(`quest-${w}.png`)
      }

      if (!isBefore) {
        // Hidden for non-owner (member / guest).
        await evalPage(`sessionStorage.setItem("__mockRole", "member")`)
        await cdp("Page.navigate", { url: baseUrl + questPath("member") })
        await waitFor(`window.__helloRole === "member" && document.querySelector(".gq-page-live")`, "member delivered quest")
        need(!(await evalPage<boolean>(`Boolean(document.querySelector("[data-make-skill]"))`)), "Member must not see Make skill button")
        await setViewport(390, 844, true)
        await shot("hidden-member-390.png")

        // Switch back to owner and open Make skill editor.
        await evalPage(`sessionStorage.setItem("__mockRole", "owner"); sessionStorage.removeItem("__serverDraft"); sessionStorage.setItem("__draftMode", "normal");`)
        await cdp("Page.navigate", { url: baseUrl + questPath("owner") })
        await waitFor(`window.__helloRole === "owner" && document.querySelector("[data-make-skill]")`, "owner Make skill visible")

        // No skills.draft request before opening the editor (lazy load).
        const beforeOpen = await evalPage<number>(`window.__sentOrders.filter(o => o.order === "skills.draft").length`)
        assert.equal(beforeOpen, 0, "skills.draft must not be requested before opening the editor")

        await evalPage(`document.querySelector("[data-make-skill]").click()`)
        await waitFor(`document.querySelector("[data-skill-draft][data-status=draft]")`, "skill draft editor opened")

        // Verify exact sharing preview (path, audience, full SKILL.md including front matter).
        const preview = await evalPage<{ path: string; audience: string; text: string }>(`({
          path: document.querySelector("[data-skill-path]")?.textContent || "",
          audience: document.querySelector("[data-skill-audience]")?.textContent || "",
          text: document.querySelector("[data-skill-preview]")?.textContent || "",
        })`)
        assert.equal(preview.path, `skills/${INITIAL_DRAFT_NAME}/SKILL.md`)
        need(/owned and rented/i.test(preview.audience), `Audience must name owned and rented servers, got "${preview.audience}"`)
        need(preview.text.startsWith("---") && preview.text.includes("name: verify-delivered-work"), "Preview must show full SKILL.md including front matter")

        // Check layout at 360, 390, and 1440 px while editor is open.
        for (const [w, h, mobile] of WIDTHS) {
          await setViewport(w, h, mobile)
          await checkLayout(`skill-draft ${w}px`, mobile)
          await shot(`editor-${w}.png`)
        }

        // Editing invalidates review -> Accept and share disabled.
        await setViewport(390, 844, true)
        await evalPage(`(() => {
          const ta = document.querySelector('textarea[name="skill-text"]');
          const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
          setter.call(ta, ${JSON.stringify(EDITED_DRAFT_TEXT)});
          ta.dispatchEvent(new Event("input", { bubbles: true }));
        })()`)
        await waitFor(`document.querySelector("[data-skill-draft]")?.getAttribute("data-dirty") === "true"`, "editor marked dirty after edit")
        const acceptDisabledWhileDirty = await evalPage<boolean>(`Boolean([...document.querySelectorAll(".sd-footer button")].find(b => b.textContent?.includes("Accept and share"))?.disabled)`)
        assert.equal(acceptDisabledWhileDirty, true, "Accept and share must be disabled while unsaved edits exist")

        // Interrupted save preserves unsaved text.
        await evalPage(`window.__setDraftMode("fail-save")`)
        await evalPage(`([...document.querySelectorAll(".sd-footer button")].find(b => b.textContent?.includes("Save draft"))).click()`)
        await waitFor(`document.body.innerText.includes("Network hiccup while saving")`, "save error shown")
        const keptAfterFail = await evalPage<string>(`document.querySelector('textarea[name="skill-text"]').value`)
        assert.equal(keptAfterFail, EDITED_DRAFT_TEXT, "Unsaved text must be preserved after save error")
        await shot("recovery-390.png")

        // Reload recovers unsaved text.
        await evalPage(`window.__setDraftMode("normal"); window.__leaving = true`)
        await cdp("Page.reload")
        await waitFor(`!window.__leaving && document.querySelector("[data-make-skill]")`, "reloaded delivered quest")
        await evalPage(`document.querySelector("[data-make-skill]").click()`)
        await waitFor(`document.querySelector('textarea[name="skill-text"]')?.value.includes("Edited locally before saving.")`, "unsaved text recovered after reload")

        // Stale revision conflict blocks Accept and keeps unsaved text.
        await evalPage(`window.__setDraftMode("conflict")`)
        await evalPage(`([...document.querySelectorAll(".sd-footer button")].find(b => b.textContent?.includes("Save draft"))).click()`)
        await waitFor(`document.body.innerText.includes("Revision conflict")`, "conflict shown")
        const acceptDisabledOnConflict = await evalPage<boolean>(`Boolean([...document.querySelectorAll(".sd-footer button")].find(b => b.textContent?.includes("Accept and share"))?.disabled)`)
        assert.equal(acceptDisabledOnConflict, true, "Accept and share must stay disabled on conflict")
        assert.equal(await evalPage<string>(`document.querySelector('textarea[name="skill-text"]').value`), EDITED_DRAFT_TEXT, "Conflict must preserve unsaved text")

        // Save draft cleanly -> stays private, advances revision, re-enables Accept.
        await evalPage(`window.__setDraftMode("normal")`)
        await evalPage(`([...document.querySelectorAll(".sd-footer button")].find(b => b.textContent?.includes("Save draft"))).click()`)
        await waitFor(`document.body.innerText.includes("Rev rev-2") && document.querySelector("[data-skill-draft]")?.getAttribute("data-dirty") !== "true"`, "saved rev-2 privately")
        await shot("saved-review-390.png")

        // Cancellation never sends accept.
        const acceptsBeforeCancel = await evalPage<number>(`window.__sentOrders.filter(o => o.order === "skills.draft" && o.action === "accept").length`)
        assert.equal(acceptsBeforeCancel, 0, "Saving draft must never send accept")
        await evalPage(`([...document.querySelectorAll(".sd-footer button")].find(b => b.textContent?.includes("Cancel"))).click()`)
        await waitFor(`!document.querySelector("[data-skill-draft]") && window.__sentOrders.some(o => o.order === "skills.draft" && o.action === "cancel")`, "draft cancelled and closed")
        const acceptsAfterCancel = await evalPage<number>(`window.__sentOrders.filter(o => o.order === "skills.draft" && o.action === "accept").length`)
        assert.equal(acceptsAfterCancel, 0, "Cancelling must never send accept")

        // Reopen with delayed reply: mismatched ticket must NOT resolve the current draft.
        await evalPage(`window.__setDraftMode("delay-open")`)
        await evalPage(`document.querySelector("[data-make-skill]").click()`)
        await waitFor(`Boolean(window.__pendingOpenTicket)`, "delayed open ticket recorded")
        await evalPage(`window.__replyDraftTicket("wrong-ticket", { source: { kind: "quest", id: ${JSON.stringify(DELIVERED_QUEST.id)} }, revision: "rev-999", name: "wrong-skill", text: "wrong", status: "draft" })`)
        await Bun.sleep(60)
        need(!(await evalPage<boolean>(`document.body.innerText.includes("wrong-skill")`)), "Mismatched ticket reply must be ignored")
        await evalPage(`window.__replyDraftTicket(window.__pendingOpenTicket, window.__draftState)`)
        await waitFor(`document.querySelector("[data-skill-draft][data-status=draft]")`, "matching delayed open reply resolved")

        // Uncertain acceptance checks status via open without resubmitting accept.
        await evalPage(`window.__setDraftMode("uncertain-accept")`)
        await evalPage(`([...document.querySelectorAll(".sd-footer button")].find(b => b.textContent?.includes("Accept and share"))).click()`)
        await waitFor(`document.querySelector("[data-skill-draft]")?.getAttribute("data-status") === "accepting"`, "uncertain accept entered checking state")
        const acceptsAfterUncertain = await evalPage<number>(`window.__sentOrders.filter(o => o.order === "skills.draft" && o.action === "accept").length`)
        assert.equal(acceptsAfterUncertain, 1, "Uncertain acceptance must not automatically resubmit accept")
        const lastAcceptPayload = await evalPage<any>(`window.__sentOrders.filter(o => o.order === "skills.draft" && o.action === "accept").at(-1)`)
        assert.equal(lastAcceptPayload.revision, "rev-2", "Accept must send the reviewed revision")
        assert.equal("name" in lastAcceptPayload, false, "Accept must not send name")
        assert.equal("text" in lastAcceptPayload, false, "Accept must not send text")

        // Explicit acceptance succeeds when server confirms accepted.
        await evalPage(`window.__saveServerDraft({ ...window.__draftState, status: "draft" }); window.__setDraftMode("normal");`)
        await evalPage(`([...document.querySelectorAll(".sd-footer button")].find(b => b.textContent?.includes("Check status"))).click()`)
        await waitFor(`document.querySelector("[data-skill-draft][data-status=draft]")`, "returned to draft status after check")
        await evalPage(`([...document.querySelectorAll(".sd-footer button")].find(b => b.textContent?.includes("Accept and share"))).click()`)
        await waitFor(`document.querySelector("[data-skill-draft][data-status=accepted]") && document.body.innerText.includes("Accepted & shared")`, "explicit accept confirmed")
        await setViewport(1440, 900, false)
        await shot("accepted-1440.png")

        const errs = await evalPage<{ page: string[]; csp: string[] }>(`({ page: window.__pageErrors, csp: window.__cspErrors })`)
        need(errs.page.length === 0, `Uncaught page errors: ${errs.page.join("; ")}`)
        need(errs.csp.length === 0, `CSP violations: ${errs.csp.join("; ")}`)
      }

      console.log(`Chromium checks completed (${captureArg ?? "default"}).`)
    } finally {
      try { cdpWs?.close() } catch {}
      try { chrome.kill("SIGTERM") } catch {}
      await Promise.race([chrome.exited, Bun.sleep(1_500)])
      if (chrome.exitCode === null) try { chrome.kill("SIGKILL") } catch {}
    }
  }

  // --- WebKit run (when available) ---
  if (webkitInfo.bin) {
    const { WebKitBrowser } = await import("../phone.ts")
    const { PhoneLifecycle } = await import("../phone-lifecycle.ts")
    const life = new PhoneLifecycle()
    // WebKit's page handle has no pre-navigation script hook. Load the same
    // fixture before the production module as a same-origin script under CSP.
    const fixture = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      async fetch(req) {
        const { pathname, search } = new URL(req.url)
        if (pathname === "/fixture.js") return new Response(mockInitScript, { headers: { "content-type": "text/javascript" } })
        const response = await fetch(baseUrl + pathname + search)
        if (pathname !== "/") return response
        const headers = new Headers(response.headers)
        headers.delete("content-length")
        headers.delete("content-encoding")
        const html = (await response.text()).replace(/<script\b/i, '<script src="/fixture.js"></script>$&')
        return new Response(html, { headers })
      },
    })
    try {
      const wk = await WebKitBrowser.launch(webkitInfo.bin, life)
      for (const [w, h, mobile] of WIDTHS) {
        const page = await wk.newPage()
        try {
          await page.setViewport(w, h, "dark", false, mobile)
          await page.navigate(`http://127.0.0.1:${fixture.port}${questPath("owner")}`)
          await page.waitFor(`document.querySelector(".gq-page-live")`, "WebKit delivered quest")
          const picture = page.picture
          need(picture, "WebKit screenshot unavailable")
          const capture = async (scene: string) => {
            const out = join(shotsDir, `${prefix}webkit-${scene}-${w}.png`)
            writeFileSync(out, await picture())
            savedShots.push(out)
          }
          await capture("quest")
          assert.equal(await page.eval(`!!document.querySelector("[data-make-skill]")`), !isBefore)
          if (!isBefore) {
            await page.eval(`document.querySelector("[data-make-skill]").click()`)
            await page.waitFor(`document.querySelector("[data-skill-draft][data-status=draft]")`, "WebKit draft opened")
            assert.equal(await page.eval(`document.querySelector("[data-skill-preview]").textContent`), INITIAL_DRAFT_TEXT)
            assert.deepEqual(await page.eval(`(${MEASURE_EXPR})(${mobile})`), { overflows: [], smallTargets: [], smallFields: [], unreachable: [] })
            await capture("editor")
          }
          assert.deepEqual(await page.takeErrors(), [])
        } finally {
          await page.close()
        }
      }
      console.log(`WebKit capture completed (${captureArg ?? "default"}).`)
    } finally {
      fixture.stop(true)
      await life.dispose()
    }
  }

  console.log(`Saved ${savedShots.length} screenshot(s) in ${shotsDir}:`)
  for (const s of savedShots) console.log(`  ${s}`)
} finally {
  try { app.kill("SIGTERM") } catch {}
  await Promise.race([app.exited, Bun.sleep(1_500)])
  if (app.exitCode === null) try { app.kill("SIGKILL") } catch {}
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
}
