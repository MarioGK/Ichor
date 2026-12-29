/**
 * Browser regression & screenshot check for the reusable private skill draft editor
 * on delivered quests (`Make skill`).
 *
 * - Isolated startup: real `src/main.ts` with empty `ICHOR_HOME`, `ICHOR_EMPTY=1`, no `ICHOR_DEV`
 *   (real production bundle + CSP).
 * - Supports `--capture=before` and `--capture=after` for paired screenshots at 360, 390 and 1440 px
 *   in Chromium and WebKit. Paired captures require both browsers.
 * - `--hero-switch` runs just the linked Hero selection matrix. Both Hero modes
 *   require both browsers and label selection evidence by revision, engine and width.
 * - Optional `--shots <dir>` overrides `$HOME/ichor/shots/skill-draft`.
 * - Optional `--require-browser` exits non-zero when Chromium is unavailable.
 */
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { basename, join, resolve } from "node:path"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { Leader, Project, Quest, Task, User } from "../../src/types.ts"
import { LeadersView } from "../../src/web/game/heroes.tsx"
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
const switchOnly = process.argv.includes("--hero-switch")
if (switchOnly && isBefore) throw new Error("Run --hero-switch on each checkout without the historical --capture=before flag")
const isHero = switchOnly || process.argv.includes("--hero")
const prefix = captureArg ? `${captureArg}-` : ""
const requireBrowser = process.argv.includes("--require-browser")

const shotsFlagIdx = process.argv.indexOf("--shots")
const shotsDir = shotsFlagIdx >= 0 && process.argv[shotsFlagIdx + 1]
  ? resolve(process.argv[shotsFlagIdx + 1]!)
  : join(process.env.HOME || homedir() || tmpdir(), "ichor", "shots", isHero ? "skill-draft-hero" : "skill-draft")
mkdirSync(shotsDir, { recursive: true })

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

const NOW = Date.parse("2026-12-27T18:00:00Z")
const OWNER: User = { id: "u-owner", name: "Owner", email: "owner@example.invalid", role: "owner", at: NOW - 86_400_000 }
const TRYING_OWNER = { ...OWNER, trying: true } as User & { trying: true }
const MEMBER: User = { id: "u-member", name: "Member", email: "member@example.invalid", role: "member", at: NOW - 86_400_000 }
const GUEST: User = { id: "u-guest", name: "Guest", email: "guest@example.invalid", role: "guest", at: NOW - 86_400_000 }

const PROJECT: Project = {
  id: isHero ? "lantern" : "p-ichor",
  name: isHero ? "Lantern" : "Ichor",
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

const HERO_PROVEN: Leader = {
  id: "lead-proven",
  project: PROJECT.id,
  name: "Caelen the Verifier",
  field: "Verification and layout safety",
  avatar: 1,
  xp: 260,
  level: 4,
  delivered: 3,
  done: [DELIVERED_QUEST.id],
  skills: [
    {
      id: "sk-1",
      name: "Responsive layout verification",
      text: "Check narrow touch widths before wide desktop layouts and verify zero sideways scrolling.",
      tried: 3,
      at: NOW - 7_200_000,
    },
  ],
  memory: [
    {
      id: "mem-1",
      text: "Always keep unsaved edits when a save is interrupted and compare revisions before accepting.",
      from: "Delivered quest 100",
      used: 2,
      at: NOW - 3_600_000,
    },
  ],
  at: NOW - 86_400_000,
}

const HERO_INSUFFICIENT: Leader = {
  id: "lead-insufficient",
  project: PROJECT.id,
  name: "Novice Watcher",
  field: "General assistance",
  avatar: 2,
  xp: 20,
  level: 1,
  delivered: 0,
  skills: [],
  memory: [],
  at: NOW - 86_400_000,
}

const HERO_OTHER: Leader = {
  id: "lead-other",
  project: PROJECT.id,
  name: "Sable Longname Custodian of Repeated Regression Checks",
  field: "Regression analysis and long-content wrapping",
  avatar: 3,
  xp: 120,
  level: 2,
  delivered: 1,
  skills: [
    {
      id: "sk-2",
      name: "Boundary checks",
      text: "Repeat failing cases alongside neighboring working cases before finishing.",
      tried: 1,
      at: NOW - 10_000_000,
    },
  ],
  memory: [],
  at: NOW - 86_400_000,
}

const OTHER_TEXT = [
  "---",
  "name: check-regression-boundaries",
  "description: Use when checking regression boundaries.",
  "---",
  "",
  "## When to use",
  "Use when checking regression boundaries.",
  "",
  "## Steps",
  "1. Repeat the failing case with minimal inputs.",
  "2. Check neighboring working cases.",
  "",
  "## Verification",
  "- Confirm both failing and working cases match expectations.",
].join("\n")
const HERO_FIXTURES: Leader[] = [HERO_PROVEN, HERO_INSUFFICIENT, HERO_OTHER]
const HERO_QUEST: Quest = { ...DELIVERED_QUEST, hero: HERO_PROVEN.id }
const HERO_PROVEN_DRAFT_NAME = "check-responsive-layout-and-draft-recovery"
const HERO_PROVEN_DRAFT_TEXT = [
  "---",
  `name: ${HERO_PROVEN_DRAFT_NAME}`,
  "description: Use when changing responsive layouts or draft recovery flows.",
  "---",
  "",
  "## When to use",
  "Use when changing responsive layouts or draft recovery flows.",
  "",
  "## Steps",
  "1. Record the expected behavior and reproduce the current behavior with a small example.",
  "2. Reproduce the layout at the narrowest width and adjust the container so long content wraps and controls remain reachable.",
  "3. Identify the last saved revision and preserve unfinished edits across interruptions without replacing newer work.",
  "",
  "## Verification",
  "- Try the controls at narrow and wide widths and check for clipping and sideways scrolling.",
  "- Interrupt an edit and reopen it, then check that a competing save cannot silently overwrite it.",
].join("\n")
const HERO_EDITED_DRAFT_TEXT = HERO_PROVEN_DRAFT_TEXT + "\n\n## Long wrapping check\n" + "Keep every control reachable across very long uninterrupted content without horizontal overflow or clipping on narrow touch screens. ".repeat(3).trim()
const INSUFFICIENT_MSG = "There is too little safe evidence. Choose a better documented delivery."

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

function renderHeroes(opts: { me?: User; guest?: boolean; project?: Project; chosen?: string } = {}) {
  return renderToStaticMarkup(createElement(LeadersView, {
    project: opts.project ?? PROJECT,
    leaders: HERO_FIXTURES,
    quests: [HERO_QUEST],
    tasks: TASKS,
    chosen: opts.chosen ?? HERO_PROVEN.id,
    me: opts.me,
    guest: opts.guest,
    now: NOW,
  }))
}

if (!isBefore && isHero) {
  const ownerHtml = renderHeroes({ me: OWNER })
  need(ownerHtml.includes("data-make-skill") && ownerHtml.includes("Make skill"), "Confirmed global owner must see Make skill on selected Hero")

  const noMeHtml = renderHeroes({ me: undefined })
  need(!noMeHtml.includes("data-make-skill"), "Unconfirmed owner (undefined me) must NOT see Make skill on Heroes")

  const memberHtml = renderHeroes({ me: MEMBER })
  need(!memberHtml.includes("data-make-skill"), "Member must NOT see Make skill on Heroes")

  const tryingHtml = renderHeroes({ me: TRYING_OWNER })
  need(!tryingHtml.includes("data-make-skill"), "Trying owner session must NOT see Make skill on Heroes")

  const guestHtml = renderHeroes({ me: GUEST, guest: true })
  need(!guestHtml.includes("data-make-skill"), "Guest must NOT see Make skill on Heroes")

  const archivedHtml = renderHeroes({ me: OWNER, project: { ...PROJECT, archived: NOW } })
  need(!archivedHtml.includes("data-make-skill"), "Archived workspace must NOT see Make skill on Heroes")

  console.log("Static SSR Hero role & state visibility checks passed.")
} else if (!isBefore) {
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

if (captureArg || isHero) {
  need(chromeBin, "Hero proof and paired captures require Chromium")
  need(webkitInfo.bin, `Hero proof and paired captures require WebKit: ${webkitInfo.why}`)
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
  const defaultDrafts = isHero
    ? {
        [`hero:${HERO_PROVEN.id}`]: {
          source: { kind: "hero", id: HERO_PROVEN.id },
          revision: "rev-1",
          name: HERO_PROVEN_DRAFT_NAME,
          text: HERO_PROVEN_DRAFT_TEXT,
          status: "draft",
        },
        [`hero:${HERO_OTHER.id}`]: {
          source: { kind: "hero", id: HERO_OTHER.id },
          revision: "rev-1",
          name: "check-regression-boundaries",
          text: OTHER_TEXT,
          status: "draft",
        },
      }
    : {
        [`quest:${DELIVERED_QUEST.id}`]: {
          source: { kind: "quest", id: DELIVERED_QUEST.id },
          revision: "rev-1",
          name: INITIAL_DRAFT_NAME,
          text: INITIAL_DRAFT_TEXT,
          status: "draft",
        },
      }
  const baseDocs = {
    project: [PROJECT],
    server: [{ id: "gamma", ssh: "gamma.invalid", on: true, agent: { joined: NOW - 86_400_000, connected: true, seen: NOW - 5_000, only: true } }],
    user: [OWNER, MEMBER, GUEST],
    // A settings document would require the full rent configuration for owner alerts.
    settings: [],
    quest: isHero ? [HERO_QUEST, ACTIVE_QUEST] : [DELIVERED_QUEST, ACTIVE_QUEST],
    task: TASKS,
    leader: isHero ? HERO_FIXTURES : [],
    tavern: [],
    room: [],
    message: [],
    media: [],
    routine: [],
    habit: [],
    schedule: [],
    todo: [],
  }
  return `(() => {
    window.__pageErrors = [];
    window.__cspErrors = [];
    window.__sentOrders = [];
    // The delivered quest is seeded only in the mocked live snapshot. Supply its matching read endpoint as well.
    const request = window.fetch.bind(window);
    window.fetch = (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input, location.href);
      const method = init?.method || (input instanceof Request ? input.method : "GET");
      if (url.origin === location.origin && method === "GET" && url.pathname === "/release-goal/${DELIVERED_QUEST.id}")
        return Promise.resolve(Response.json({ options: [], goal: null, canAttach: false }));
      return request(input, init);
    };
    window.__draftMode = sessionStorage.getItem("__draftMode") || "normal";
    const DEFAULT_DRAFTS = ${JSON.stringify(defaultDrafts)};
    const draftKey = s => (s && s.kind && s.id) ? (s.kind + ":" + s.id) : "";
    window.__draftStates = (() => {
      try {
        const s = sessionStorage.getItem("__serverDrafts");
        if (s) return JSON.parse(s);
      } catch {}
      return JSON.parse(JSON.stringify(DEFAULT_DRAFTS));
    })();
    window.__getDraft = s => window.__draftStates[draftKey(s)];
    window.__saveServerDraft = (s, d) => {
      const k = draftKey(s || d.source);
      if (k) window.__draftStates[k] = d;
      try { sessionStorage.setItem("__serverDrafts", JSON.stringify(window.__draftStates)); } catch {}
    };
    window.__resetServerDrafts = () => {
      window.__draftStates = JSON.parse(JSON.stringify(DEFAULT_DRAFTS));
      try { sessionStorage.removeItem("__serverDrafts"); } catch {}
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
    const BASE_DOCS = ${JSON.stringify(baseDocs)};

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
          const me = role === "guest" ? ${JSON.stringify(GUEST)}
            : role === "member" ? ${JSON.stringify(MEMBER)}
            : role === "trying" ? ${JSON.stringify(TRYING_OWNER)}
            : ${JSON.stringify(OWNER)};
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
          const src = msg.source;
          const cur = window.__getDraft(src);
          if (msg.action === "open") {
            if (src && src.kind === "hero" && src.id === ${JSON.stringify(HERO_INSUFFICIENT.id)}) {
              sendJson({ ack: msg.ack, wrong: ${JSON.stringify(INSUFFICIENT_MSG)} });
              return;
            }
            if (mode === "delay-open") {
              window.__pendingOpenTicket = msg.ticket;
              window.__pendingOpenSource = src;
              return;
            }
            if (!cur) {
              sendJson({ ack: msg.ack, wrong: ${JSON.stringify(INSUFFICIENT_MSG)} });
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
            const revNum = Number(((cur && cur.revision) || "rev-1").replace(/\\D/g, "") || "1") + 1;
            const next = {
              source: src,
              revision: "rev-" + revNum,
              name: msg.name,
              text: msg.text,
              status: "draft",
            };
            window.__saveServerDraft(src, next);
            sendJson({ skillDraft: { ticket: msg.ticket, output: JSON.stringify(next) } });
          } else if (msg.action === "cancel") {
            sendJson({ skillDraft: { ticket: msg.ticket, output: JSON.stringify(cur) } });
          } else if (msg.action === "accept") {
            if (mode === "uncertain-accept") {
              const pending = { ...cur, status: "accepting" };
              window.__saveServerDraft(src, pending);
              sendJson({ ack: msg.ack, wrong: "Connection dropped while accepting.", again: true });
              return;
            }
            if (msg.revision !== cur.revision) {
              sendJson({ ack: msg.ack, wrong: "Stale revision: save and review the latest draft first." });
              return;
            }
            const accepted = { ...cur, status: "accepted" };
            window.__saveServerDraft(src, accepted);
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
  for (const el of document.querySelectorAll("html, body, .app, main, .gq-scroll, .gh-wrap, .gh-dossier, .gh-stage-plate, .gh-stage-info, .gk-sheet, .gk-sheet-body, .sd-body, .sd-footer")) {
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
  const heroPath = (role: "owner" | "member" | "trying", leaderId = HERO_PROVEN.id) =>
    `/?mockRole=${role}#w/${PROJECT.id}/leaders/${leaderId}`

  const failures: string[] = []
  const proven = HERO_PROVEN.id, other = HERO_OTHER.id
  const roster = (id: string) => `.gh-roster-item[data-leader="${id}"]`
  const make = "[data-make-skill]"
  const orders = 'window.__sentOrders.filter(o => o.order === "skills.draft")'
  const selection = `({
    dossier: document.querySelector(".gh-dossier")?.dataset.leader,
    roster: [...document.querySelectorAll('.gh-roster-item:is([aria-selected=true],[aria-pressed=true])')].map(b => b.dataset.leader)
  })`
  const revision = isHero ? Bun.spawnSync(["git", "rev-parse", "--short=9", "HEAD"], { cwd: REPO }).stdout.toString().trim() || Date.now() : ""
  type HeroDriver = {
    engine: "chromium" | "webkit"
    evalPage<T = any>(expression: string): Promise<T>
    waitFor(expression: string, label: string, ms?: number): Promise<void>
    setViewport(w: number, h: number, mobile: boolean): Promise<void>
    navigate(path: string): Promise<void>
    shot(name: string): Promise<void>
    tap(x: number, y: number): Promise<void>
    input(method: string, params: Record<string, unknown>): Promise<unknown>
  }

  async function heroes(driver: HeroDriver, run: "all" | "workflow" | typeof WIDTHS[number] = "all") {
    const { engine, evalPage, waitFor, navigate, shot, input } = driver
    const wk = engine === "webkit"
    let touch = false
    const layoutWidth = (w: number) => `innerWidth === ${w} && Math.round(visualViewport.width) === ${w} &&
      document.documentElement.clientWidth === ${w} && document.body.clientWidth === ${w} &&
      document.querySelector(".app")?.clientWidth === ${w}`
    const setViewport = async (w: number, h: number, mobile: boolean) => {
      touch = mobile
      // Linux WebKit can resize the visual viewport while keeping the previous
      // fixed layout. Reflow the live document before restoring touch emulation.
      if (wk && mobile && await evalPage(`document.querySelector(".app") && !(${layoutWidth(w)})`)) {
        try {
          await driver.setViewport(w, h, false)
          await waitFor(layoutWidth(w), `WebKit fluid layout ${w}`, 4000)
        } finally {
          await driver.setViewport(w, h, mobile)
        }
      } else {
        await driver.setViewport(w, h, mobile)
      }
      await waitFor(`location.href === "about:blank" || innerWidth === ${w}`, `${engine} viewport ${w}`, 4000)
      if (wk && await evalPage("!!document.querySelector('.app')")) {
        await settle()
        await waitFor(layoutWidth(w), `WebKit document, body and app width ${w}`, 4000)
      }
    }
    const checkLayout = async (label: string, mobile: boolean) => {
      assert.deepEqual(await evalPage(`(${MEASURE_EXPR})(${mobile})`),
        { overflows: [], smallTargets: [], smallFields: [], unreachable: [] }, label)
    }
    const settle = async () => {
      await evalPage("window.__painted = false; requestAnimationFrame(() => requestAnimationFrame(() => window.__painted = true)); void 0")
      // Allow the WebKit driver’s normal wait budget for throttled frames.
      await waitFor("window.__painted", "two painted frames", wk ? undefined : 3000)
      await Bun.sleep(100)
    }
    const activate = async (selector: string, label?: string) => {
      const target = label
        ? `[...document.querySelectorAll('${selector}')].find(b => b.textContent.includes(${JSON.stringify(label)}))`
        : `document.querySelector(${JSON.stringify(selector)})`
      await waitFor(`(${target}) && !(${target}).disabled`, label || selector, 4000)
      if (label) await waitFor(`!(${target}).closest(".gk-sheet,.sr-panel")?.getAnimations().some(a => a.playState === "running")`, "sheet in place", 3000)
      await evalPage(`(${target}).scrollIntoView({block:"center",inline:"center",behavior:"instant"})`)
      const point = `(() => {
        const el = ${target};
        if (!el || el.disabled) return null;
        const r = el.getBoundingClientRect();
        const x = Math.round(r.left + r.width/2), y = Math.round(r.top + r.height/2);
        return el.contains(document.elementFromPoint(x,y)) ? {x,y} : null;
      })()`
      await waitFor(point, `uncovered ${label || selector}`, 3000)
      const { x, y } = await evalPage<{ x: number; y: number }>(point)
      await evalPage(`window.__trusted = false; (${target}).addEventListener("click", e => window.__trusted = e.isTrusted, {once:true,capture:true})`)
      if (touch) await driver.tap(x, y)
      else {
        for (const down of [true, false]) {
          await input("Input.dispatchMouseEvent", {
            type: wk ? (down ? "down" : "up") : (down ? "mousePressed" : "mouseReleased"),
            button: "left", buttons: down ? 1 : 0, clickCount: 1, modifiers: 0, x, y,
          })
        }
      }
      await waitFor("window.__trusted", `trusted ${touch ? "tap" : "click"} on ${label || selector}`, 3000)
    }
    const footer = (label: string) => activate(".sd-footer button", label)
    const press = async (key: "ArrowDown" | "/") => {
      await evalPage('window.__key = ""; addEventListener("keydown", e => { if (e.isTrusted) window.__key = e.key }, {capture:true,once:true})')
      for (const type of ["keyDown", "keyUp"]) {
        await input("Input.dispatchKeyEvent", { type, key, code: key === "/" ? "Slash" : key,
          windowsVirtualKeyCode: key === "/" ? 191 : 40, modifiers: 0, ...(wk ? { isKeypad: false } : {}) })
      }
      assert.equal(await evalPage("window.__key"), key)
    }
    const selected = async (id: string) => {
      await settle()
      assert.deepEqual(await evalPage(selection), { dossier: id, roster: [id] })
    }
    const link = async (id: string) => {
      await evalPage(`location.hash = "w/lantern/leaders/${id}"`)
      await waitFor(`document.querySelector('.gh-dossier[data-leader="${id}"]') && !document.querySelector("[data-skill-draft]")`, `link to ${id} closes sheet`, 4000)
      await selected(id)
    }
    const editText = async (text: string) => {
      await evalPage(`(() => {
        const ta = document.querySelector('textarea[name="skill-text"]');
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
        setter.call(ta, ${JSON.stringify(text)});
        ta.dispatchEvent(new Event("input", { bubbles: true }));
      })()`)
      await waitFor('document.querySelector("[data-skill-draft][data-dirty=true]")', "local edit marked dirty")
    }
    const otherEditor = async (text = OTHER_TEXT) => {
      await waitFor('document.querySelector("[data-skill-draft][data-status=draft]")', "other Hero draft opened")
      assert.deepEqual(await evalPage(`${orders}.at(-1).source`), { kind: "hero", id: other })
      assert.equal(await evalPage('document.querySelector("[data-skill-path]").textContent'), "skills/check-regression-boundaries/SKILL.md")
      assert.equal(await evalPage('document.querySelector("[data-skill-preview]").textContent'), text)
      assert.equal(await evalPage('document.querySelector("[name=skill-text]").value'), text)
    }
    const cancelOther = async () => {
      await footer("Cancel")
      await waitFor('!document.querySelector("[data-skill-draft]") && document.activeElement.matches("[data-make-skill]")', "other Hero draft closed and focus restored")
      assert.deepEqual(await evalPage(`${orders}.slice(-2).map(o => [o.action,o.source])`),
        ["open", "cancel"].map(action => [action, { kind: "hero", id: other }]))
    }

    const switchWidths = run === "all" ? WIDTHS : run === "workflow" ? [] : [run]
    if (!isBefore) for (const [w, h, mobile] of switchWidths) {
      const tag = `hero-switch-${revision}-${engine}-${w}`
      let observed: unknown, refreshed: unknown
      try {
        await setViewport(w, h, mobile)
        await navigate(heroPath("owner"))
        await waitFor(`${layoutWidth(w)} && document.querySelector('.gh-dossier[data-leader="${proven}"]')`, "linked Hero at requested width", 6000)
        await selected(proven)
        await activate(roster(other))
        await settle()
        observed = await evalPage(selection)
        await evalPage(`window.__pushLive({kind:"leader",id:"${other}",set:{name:"${HERO_OTHER.name} refreshed"}})`)
        await waitFor(`document.querySelector('${roster(other)}').textContent.includes("refreshed")`, "live roster update", 3000)
        await settle()
        refreshed = await evalPage(selection)
        await evalPage('document.querySelector(".gh-dossier").scrollIntoView({block:"start",behavior:"instant"})')
        await settle()
        await shot(`${tag}-dossier.png`)
        assert.deepEqual(observed, { dossier: other, roster: [other] })
        assert.deepEqual(refreshed, observed)
        assert.equal(await evalPage(`${orders}.length`), 0)
        await activate(make)
        await otherEditor()
        assert.deepEqual(await evalPage(`${orders}.map(o => o.action)`), ["open"])
        console.log(`${tag} source=${JSON.stringify(await evalPage(`${orders}[0].source`))}`)
        await settle()
        await shot(`${tag}-editor.png`)
        assert.deepEqual(await evalPage("[...window.__pageErrors,...window.__cspErrors]"), [])
        if (!switchOnly) await cancelOther()
      } catch (error) {
        failures.push(`${tag}: ${error}`)
        await shot(`${tag}-failure.png`).catch(e => failures.push(String(e)))
      } finally {
        observed ??= await evalPage(selection).catch(() => null)
        console.log(`${tag} expected=${other} observed=${JSON.stringify(observed)} refreshed=${JSON.stringify(refreshed)}`)
      }
    }
    if (switchOnly || typeof run !== "string") return
    if (!isBefore) {
      await setViewport(390, 844, true)
      await navigate(`/?mockRole=owner#w/${PROJECT.id}/leaders`)
      await waitFor('document.querySelector(".gh-dossier")', "normal roster")
      await selected(proven)
      await activate(roster(other))
      await selected(other)
      await activate(roster(proven))
      await activate(roster(other))
      await activate(roster(proven))
      await selected(proven)
      // WebKit does not normally focus a tapped button. Start keyboard navigation on the selected option.
      await evalPage('document.querySelector(".gh-roster-item[aria-selected=true]").focus()')
      await press("ArrowDown")
      await selected(other)
      assert.equal(await evalPage("document.activeElement.dataset.leader"), other)
      await link(proven)
      await link(other)
      await evalPage("history.back()")
      await waitFor(`document.querySelector('.gh-dossier[data-leader="${proven}"]')`, "Back to linked Hero")
      await selected(proven)
      await evalPage("history.forward()")
      await waitFor(`document.querySelector('.gh-dossier[data-leader="${other}"]')`, "Forward to linked Hero")
      await selected(other)

      // Search emits a jump even when the same address is already in the bar.
      await activate(roster(proven))
      await selected(proven)
      await press("/")
      await waitFor('document.querySelector(".sr-input")', "search opened")
      await evalPage(`(() => {
        const field = document.querySelector(".sr-input");
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(field,"Sable");
        field.dispatchEvent(new Event("input",{bubbles:true}));
      })()`)
      await activate(".sr-hit", "Sable")
      await selected(other)

      const archived = { ...HERO_INSUFFICIENT, id: "lead-archived", name: "Resting Hero", archived: NOW }
      await evalPage(`window.__pushLive({kind:"leader",doc:${JSON.stringify(archived)}})`)
      await waitFor('document.querySelector(".gh-archived-fold")', "archived roster")
      await link(archived.id)
      await waitFor('document.querySelector(".gh-archived-fold").open', "linked archived Hero revealed")
      await activate(roster(other))
      await activate(roster(archived.id))
      await selected(archived.id)
      await evalPage(`window.__pushLive({kind:"leader",gone:"${archived.id}"})`)
      await waitFor('!document.querySelector(".gh-archived-fold")', "removed Hero gone")
      await selected(proven)
      await evalPage('location.hash = "w/lantern/leaders/lead-missing"')
      await selected(proven)
      assert.equal(await evalPage(`${orders}.length`), 0, "navigation must not send draft orders")
    }
    // Heroes page as confirmed owner.
    await navigate(heroPath("owner", HERO_PROVEN.id))
    await waitFor(`document.querySelector('.gh-dossier[data-leader="${HERO_PROVEN.id}"]')`, "proven Hero loaded")

    assert.equal(await evalPage(`!!document.querySelector("[data-make-skill]")`), !isBefore, "Owner Make skill visibility on Hero")
    for (const [w, h, mobile] of WIDTHS) {
      await setViewport(w, h, mobile)
      if (!isBefore) await checkLayout(`hero-roster ${w}px`, mobile)
      await shot(`hero-roster-${w}.png`)
    }

    if (!isBefore) {
      // Member must not see Make skill on Heroes.
      await evalPage(`sessionStorage.setItem("__mockRole", "member")`)
      await navigate(heroPath("member", HERO_PROVEN.id))
      await waitFor(`window.__helloRole === "member" && document.querySelector(".gh-dossier")`, "member Heroes page")
      need(!(await evalPage<boolean>(`Boolean(document.querySelector("[data-make-skill]"))`)), "Member must not see Make skill on Hero")
      await setViewport(390, 844, true)
      await shot("hero-hidden-member-390.png")

      // Trying session must not see Make skill on Heroes.
      await evalPage(`sessionStorage.setItem("__mockRole", "trying")`)
      await navigate(heroPath("trying", HERO_PROVEN.id))
      await waitFor(`window.__helloRole === "trying" && document.querySelector(".gh-dossier")`, "trying Heroes page")
      need(!(await evalPage<boolean>(`Boolean(document.querySelector("[data-make-skill]"))`)), "Trying owner must not see Make skill on Hero")

      // Switch back to confirmed owner on proven Hero.
      await evalPage(`sessionStorage.setItem("__mockRole", "owner"); window.__resetServerDrafts(); window.__setDraftMode("normal");`)
      await navigate(heroPath("owner", HERO_PROVEN.id))
      await waitFor(`window.__helloRole === "owner" && document.querySelector('.gh-dossier[data-leader="${HERO_PROVEN.id}"] [data-make-skill]')`, "owner Make skill visible on proven Hero")

      // Lazy load: zero skills.draft requests before opening.
      assert.equal(await evalPage<number>(`window.__sentOrders.filter(o => o.order === "skills.draft").length`), 0, "skills.draft must not be requested before opening Hero editor")

      await activate(make)
      await waitFor(`document.querySelector("[data-skill-draft][data-status=draft]")`, "Hero skill draft editor opened")

      const openOrder = await evalPage<any>(`window.__sentOrders.filter(o => o.order === "skills.draft" && o.action === "open").at(-1)`)
      assert.deepEqual(openOrder?.source, { kind: "hero", id: HERO_PROVEN.id }, "Open order must use selected Hero source")

      const preview = await evalPage<{ path: string; audience: string; text: string }>(`({
        path: document.querySelector("[data-skill-path]")?.textContent || "",
        audience: document.querySelector("[data-skill-audience]")?.textContent || "",
        text: document.querySelector("[data-skill-preview]")?.textContent || "",
      })`)
      assert.equal(preview.path, `skills/${HERO_PROVEN_DRAFT_NAME}/SKILL.md`)
      need(/owned and rented/i.test(preview.audience), `Audience must name owned and rented servers, got "${preview.audience}"`)
      need(preview.text === HERO_PROVEN_DRAFT_TEXT, "Preview must show exact full Hero SKILL.md including front matter")

      for (const [w, h, mobile] of WIDTHS) {
        await setViewport(w, h, mobile)
        await checkLayout(`hero-editor ${w}px`, mobile)
        await shot(`hero-editor-${w}.png`)
      }

      // Edit with long content -> dirty state disables Accept.
      await setViewport(390, 844, true)
      await editText(HERO_EDITED_DRAFT_TEXT)
      await waitFor(`document.querySelector("[data-skill-draft]")?.getAttribute("data-dirty") === "true"`, "Hero editor marked dirty after long edit")
      assert.equal(await evalPage<boolean>(`Boolean([...document.querySelectorAll(".sd-footer button")].find(b => b.textContent?.includes("Accept and share"))?.disabled)`), true, "Accept must stay disabled while dirty")

      // Failed save preserves unsaved text and recovers across reload.
      await evalPage(`window.__setDraftMode("fail-save")`)
      await footer("Save draft")
      await waitFor(`document.body.innerText.includes("Network hiccup while saving")`, "Hero save error shown")
      assert.equal(await evalPage<string>(`document.querySelector('textarea[name="skill-text"]').value`), HERO_EDITED_DRAFT_TEXT, "Unsaved Hero text must be preserved after save error")

      await evalPage(`window.__setDraftMode("normal"); window.__leaving = true`)
      await evalPage("location.reload()")
      await waitFor(`!window.__leaving && document.querySelector('.gh-dossier[data-leader="${HERO_PROVEN.id}"] [data-make-skill]')`, "reloaded proven Hero")
      await activate(make)
      await waitFor(`document.querySelector('textarea[name="skill-text"]')?.value.includes("Long wrapping check")`, "unsaved Hero text recovered after reload")

      await waitFor('document.querySelector("[data-skill-draft][data-status=draft][data-dirty=true]")', "reloaded server revision with local changes")
      // Keep distinct unsaved text for both Heroes across navigation.
      const localOther = OTHER_TEXT + "\nOther Hero only."
      await link(other)
      await activate(make)
      await otherEditor()
      await editText(localOther)
      await link(proven)
      await activate(make)
      // Local recovery marks the loading skeleton dirty before the open reply mounts the field.
      await waitFor('document.querySelector("[data-skill-draft][data-status=draft][data-dirty=true] textarea[name=skill-text]")', "dirty Hero recovered after switching")
      assert.equal(await evalPage('document.querySelector("[name=skill-text]").value'), HERO_EDITED_DRAFT_TEXT)
      assert.deepEqual(await evalPage(`${orders}.map(o => [o.action,o.source.id])`),
        [["open", proven], ["open", other], ["open", proven]])

      // Save edited revision cleanly and capture edited preview.
      await footer("Save draft")
      await waitFor(`document.body.innerText.includes("Rev rev-2") && document.querySelector("[data-skill-draft]")?.getAttribute("data-dirty") !== "true"`, "Hero draft saved rev-2")
      for (const [w, h, mobile] of WIDTHS) {
        await setViewport(w, h, mobile)
        await checkLayout(`hero-edited-preview ${w}px`, mobile)
        await shot(`hero-edited-preview-${w}.png`)
      }

      // Cancel without accepting returns focus to Make skill.
      await setViewport(390, 844, true)
      await footer("Cancel")
      await waitFor(`!document.querySelector("[data-skill-draft]") && window.__sentOrders.some(o => o.order === "skills.draft" && o.action === "cancel")`, "Hero draft cancelled and closed")
      assert.equal(await evalPage<number>(`window.__sentOrders.filter(o => o.order === "skills.draft" && o.action === "accept").length`), 0, "Cancel must never send accept")
      await waitFor(`Boolean(document.activeElement?.hasAttribute("data-make-skill"))`, "focus returned to Make skill after cancel")

      // Navigate by address while the modal covers the roster. Use a fresh outstanding
      // request for each case so a previously consumed ticket cannot mask a stale write.
      for (const duringEdit of [false, true]) {
        await link(proven)
        const start = await evalPage<number>(`${orders}.length`)
        await evalPage('window.__setDraftMode("delay-open"); window.__pendingOpenTicket = null')
        await activate(make)
        await waitFor('window.__pendingOpenTicket && document.querySelector("[data-skill-draft]")', "delayed Hero open ticket recorded")
        assert.deepEqual(await evalPage("window.__pendingOpenSource"), { kind: "hero", id: proven })
        const ticket = await evalPage<string>("window.__pendingOpenTicket")
        await link(other)
        await evalPage('window.__setDraftMode("normal")')
        if (duringEdit) {
          await activate(make)
          await otherEditor(localOther)
        }
        await evalPage(`window.__replyDraftTicket(${JSON.stringify(ticket)}, window.__getDraft({kind:"hero",id:"${proven}"}))`)
        await selected(other)
        if (duringEdit) {
          await otherEditor(localOther)
          await cancelOther()
        } else {
          assert.equal(await evalPage('!!document.querySelector("[data-skill-draft]")'), false, "Stale reply for previous Hero must not reopen sheet")
        }
        assert.deepEqual(await evalPage(`${orders}.slice(${start}).map(o => [o.action,o.source.id])`),
          duringEdit ? [["open", proven], ["open", other], ["cancel", other]] : [["open", proven]])
      }

      // Insufficient-evidence refusal shows clear explanation & return path without edit form or cancel/accept orders.
      await activate(roster(HERO_INSUFFICIENT.id))
      await waitFor(`document.querySelector('.gh-dossier[data-leader="${HERO_INSUFFICIENT.id}"] [data-make-skill]')`, "insufficient Hero selected")
      const ordersBeforeRefusal = await evalPage<number>(`${orders}.length`)
      const cancelsBeforeRefusal = await evalPage<number>(`window.__sentOrders.filter(o => o.order === "skills.draft" && o.action === "cancel").length`)
      await activate(make)
      await waitFor(`document.querySelector("[data-skill-draft][data-status=error]")`, "insufficient-evidence refusal rendered")
      const refusal = 'document.querySelector("[data-skill-draft][data-status=error] .gk-plate.sd-notice[role=alert]")'
      await waitFor(`(${refusal})?.getBoundingClientRect().height > 0 && getComputedStyle(${refusal}).visibility === "visible"`, "visible skill draft refusal")
      assert.equal(await evalPage(`(${refusal}).textContent`), INSUFFICIENT_MSG, "Exact server insufficient-evidence message")
      need(!(await evalPage<boolean>(`Boolean(document.querySelector('textarea[name="skill-text"]'))`)), "Refused draft must not show editable textarea")
      need(!(await evalPage<boolean>(`Boolean([...document.querySelectorAll(".sd-footer button")].find(b => b.textContent?.includes("Accept and share")))`)), "Refused draft must not show Accept and share")
      for (const [w, h, mobile] of WIDTHS) {
        await setViewport(w, h, mobile)
        await checkLayout(`hero-insufficient ${w}px`, mobile)
        await shot(`hero-insufficient-${w}.png`)
      }
      await footer("Back to Hero")
      await waitFor(`!document.querySelector("[data-skill-draft]")`, "returned to Hero from refusal")
      assert.equal(await evalPage<number>(`window.__sentOrders.filter(o => o.order === "skills.draft" && o.action === "cancel").length`), cancelsBeforeRefusal, "Returning from refusal must not send cancel")
      await waitFor(`Boolean(document.activeElement?.hasAttribute("data-make-skill"))`, "focus returned to Make skill after Back to Hero")

      assert.deepEqual(await evalPage(`${orders}.slice(${ordersBeforeRefusal}).map(o => [o.action,o.source.id])`),
        [["open", HERO_INSUFFICIENT.id]], "refusal must only request the selected Hero")

      // Explicit acceptance on proven Hero sends only reviewed revision.
      await activate(roster(HERO_PROVEN.id))
      await waitFor(`document.querySelector('.gh-dossier[data-leader="${HERO_PROVEN.id}"] [data-make-skill]')`, "returned to proven Hero")
      await activate(make)
      await waitFor(`document.querySelector("[data-skill-draft][data-status=draft]")`, "proven Hero reopened for accept")
      assert.equal(await evalPage('document.querySelector("[data-skill-preview]").textContent'), HERO_EDITED_DRAFT_TEXT)
      await footer("Accept and share")
      await waitFor(`document.querySelector("[data-skill-draft][data-status=accepted]") && document.body.innerText.includes("Accepted & shared")`, "Hero skill accepted and shared")
      const acceptPayload = await evalPage<any>(`window.__sentOrders.filter(o => o.order === "skills.draft" && o.action === "accept").at(-1)`)
      assert.deepEqual(acceptPayload?.source, { kind: "hero", id: HERO_PROVEN.id }, "Accept must target selected Hero source")
      assert.equal(acceptPayload?.revision, "rev-2", "Accept must send reviewed revision")
      assert.equal("name" in acceptPayload, false, "Accept must not send name")
      assert.equal("text" in acceptPayload, false, "Accept must not send text")

      const errs = await evalPage<{ page: string[]; csp: string[] }>(`({ page: window.__pageErrors, csp: window.__cspErrors })`)
      need(errs.page.length === 0, `Uncaught page errors: ${errs.page.join("; ")}`)
      need(errs.csp.length === 0, `CSP violations: ${errs.csp.join("; ")}`)
    }
  }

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

      if (isHero) {
        await heroes({
          engine: "chromium", evalPage, waitFor, setViewport, shot, input: cdp,
          async navigate(path) {
            await evalPage("window.__leaving = true")
            await cdp("Page.navigate", { url: baseUrl + path })
            await waitFor("!window.__leaving && window.__helloRole", "fresh Hero document")
          },
          async tap(x, y) {
            await cdp("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] })
            await cdp("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] })
          },
        }).catch(error => failures.push(`chromium: ${error}`))
      } else {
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
          await evalPage(`sessionStorage.setItem("__mockRole", "owner"); window.__resetServerDrafts(); sessionStorage.setItem("__draftMode", "normal");`)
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
          await evalPage(`window.__replyDraftTicket(window.__pendingOpenTicket, window.__getDraft({ kind: "quest", id: ${JSON.stringify(DELIVERED_QUEST.id)} }))`)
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
          await evalPage(`window.__saveServerDraft({ kind: "quest", id: ${JSON.stringify(DELIVERED_QUEST.id)} }, { ...window.__getDraft({ kind: "quest", id: ${JSON.stringify(DELIVERED_QUEST.id)} }), status: "draft" }); window.__setDraftMode("normal");`)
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
        // Canonical deep-link reloads need the navigation Accept header, and
        // authenticated resources need the isolated browser session.
        const headersIn = new Headers()
        for (const name of ["accept", "cookie"]) {
          const value = req.headers.get(name)
          if (value) headersIn.set(name, value)
        }
        const response = await fetch(baseUrl + pathname + search, { headers: headersIn })
        if (!response.headers.get("content-type")?.includes("text/html")) return response
        const headers = new Headers(response.headers)
        headers.delete("content-length")
        headers.delete("content-encoding")
        const html = (await response.text()).replace(/<script\b/i, '<script src="/fixture.js"></script>$&')
        return new Response(html, { headers })
      },
    })
    try {
      const wk = await WebKitBrowser.launch(webkitInfo.bin, life)
      if (isHero) {
        const login = await fetch(`${baseUrl}/open/${encodeURIComponent(key)}`, { redirect: "manual" })
        assert.equal(login.status, 303)
        const token = login.headers.get("set-cookie")?.match(/^ichor=([^;]+)/)?.[1]
        need(token, "WebKit fixture session missing")
        // Resize only within the stateful workflow. Each switching case starts
        // at its own size so it never waits for frames on the outgoing mobile page.
        const runPage = async (run: "workflow" | typeof WIDTHS[number]) => {
          const page = await wk.newPage({ active: true })
          try {
            await page.setCookie("ichor", token, `http://127.0.0.1:${fixture.port}`)
            // The baseline PageHandle only exposes tap. Use the same proxy as
            // touchTap for native mouse and key events in this single-page context.
            const [pageProxyId] = wk["pagePrefs"].keys()
            need(pageProxyId && wk["pagePrefs"].size === 1, "one WebKit Hero page")
            need(page.touchTap && page.picture, "WebKit Hero input and screenshots required")
            await heroes({
              engine: "webkit", evalPage: page.eval, waitFor: page.waitFor, tap: page.touchTap,
              input: (method, params) => wk["send"](method, params, { pageProxyId }),
              setViewport: (w, h, mobile) => page.setViewport(w, h, "dark", false, mobile),
              navigate: path => page.navigate(`http://127.0.0.1:${fixture.port}${path}`),
              async shot(name) {
                const out = join(shotsDir, `${prefix}${name.startsWith("hero-switch-") ? "" : "webkit-"}${name}`)
                writeFileSync(out, await page.picture!())
                savedShots.push(out)
              },
            }, run)
            assert.deepEqual(await page.takeErrors(), [])
          } catch (error) {
            failures.push(`webkit: ${error}`)
          } finally {
            await page.close()
          }
        }
        if (!isBefore) for (const size of WIDTHS) await runPage(size)
        if (!switchOnly) await runPage("workflow")
      } else {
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
      }
      console.log(`WebKit capture completed (${captureArg ?? "default"}).`)
    } finally {
      fixture.stop(true)
      await life.dispose()
    }
  }

  console.log(`Saved ${savedShots.length} screenshot(s) in ${shotsDir}:`)
  for (const s of savedShots) console.log(`  ${s}`)
  if (failures.length) throw new Error(failures.join("\n"))
} finally {
  try { app.kill("SIGTERM") } catch {}
  await Promise.race([app.exited, Bun.sleep(1_500)])
  if (app.exitCode === null) try { app.kill("SIGKILL") } catch {}
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
}
