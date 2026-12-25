/**
 * Checks for the model selectors in the God's chat head, rooms, quest page, and at a limit
 * (src/web/model-places.tsx, src/web/models.css, and minimal integrations in game/chat.tsx, game/quest.tsx, game/board.tsx, now.tsx):
 * 1. Static audit: no "T3 Code" in UI text, no unsafe HTML injection, minimal shared-file diffs,
 *    legacy display functions (shortModel, formatModelName, formatModel) left untouched.
 * 2. SSR checks (in the way of deploy/tests/questpage.ts):
 *    - Workspace chat head: owner sees model button, reading notice while God turn active, archived workspace static
 *    - Room chat head: owner sees single-God and multi-God entries with God name prefix and "everywhere" notice;
 *      guest renders empty string (no name, no button, no empty space)
 *    - Quest's own models: pre-plan shows Leader/Party/Angel/Helpers; post-plan hides Leader; own override shows
 *      "As in the workspace"; finished quests (delivered/stopped), archived workspaces and guests hide it
 *    - Waiting quest at a limit: MainButton keeps say().act and adds "Other models" ModelPick with Allowed models
 *      on top (`first`), each with "At its limit until ...", and the maker rail for the rest of the catalog
 * 3. Real headless Chromium verification (360px, 390px, 1440px, dark & light, long model name, owner & guest):
 *    - 360px phone: chat head does not wrap, overflow or grow taller; long model name shortens with ellipsis;
 *      tap target >= 44px high; bottom sheet opens cleanly
 *    - Workspace chat head: clicking a model takes it at once with its fitting level and stays open at .mp-levels;
 *      picking a level closes; server ends with ONE chat line (replacing the earlier one), no duplicate client notice;
 *      while God is reading, selector says "The answer under way still comes from ..."
 *    - Archived workspace: model name shows without a button
 *    - Multi-God room (owner): both Gods shown with names, selector says "This changes the God of ... everywhere,
 *      not only in this room.", maker rail reaches Anthropic models, changing shows notice() for owner alone and persists
 *    - Room (guest): sees no model name, no button, no empty space, and makes ZERO requests to /models
 *    - Quest page: closed "Models for this quest" near Threads, hides Leader after plan, maker rail reaches Google models,
 *      sets and takes back ("As in the workspace") a quest's own model, absent on finished quest
 *    - Waiting quest at a limit (in small card & quest page): "Other models" opens without triggering a card behind
 *      it and is not clipped by card overflow; allowed limited models appear on top with "At its limit until ...";
 *      clicking a model only marks it (.mp-use-btn says "Use anyway" when limited, "Use" otherwise); maker rail
 *      reaches OpenAI models and .mp-use-btn sends quest.model and ends the wait
 *    - Optional --shots flag saves 3 PNGs under $HOME/ichor/shots/
 */
import { Database } from "bun:sqlite"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { homedir, tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { ModelList } from "../../src/model-list.ts"
import { say } from "../../src/status.ts"
import type { Project, Quest, Room, Settings } from "../../src/types.ts"
import { ChatModels, LimitModels, QuestModels } from "../../src/web/model-places.tsx"
import { mergeModels, type ModelsHook } from "../../src/web/models.tsx"
import { MainButton } from "../../src/web/now.tsx"
import { QuestPageView } from "../../src/web/game/quest.tsx"
import { findChromium } from "../logo-shots.ts"

const REPO = resolve(import.meta.dir, "../..")

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

async function freePort(): Promise<number> {
  return await new Promise((ok, fail) => {
    const s = createServer()
    s.once("error", fail)
    s.listen(0, "127.0.0.1", () => {
      const addr = s.address()
      const p = typeof addr === "object" && addr ? addr.port : 0
      s.close(() => ok(p))
    })
  })
}

const NOW = Date.parse("2026-12-25T14:00:00.000Z")
const HOUR = 3_600_000

const sampleList: ModelList = {
  at: NOW - 60_000,
  servers: [
    { id: "gamma", at: NOW - 60_000, ok: true, more: 0 },
    { id: "delta", at: NOW - 60_000, ok: true, more: 0 },
  ],
  models: [
    {
      key: "claudeAgent/claude-opus-5-6",
      name: "Claude Opus 5.6",
      maker: "Anthropic",
      levels: ["low", "medium", "high", "max"],
      level: "medium",
      servers: [{ id: "gamma", can: true }, { id: "delta", can: true }],
      star: true,
    },
    {
      key: "claudeAgent/claude-sonnet-5-6",
      name: "Claude Sonnet 5.6",
      maker: "Anthropic",
      levels: ["low", "medium", "high", "max"],
      level: "medium",
      servers: [{ id: "gamma", can: true }],
      star: false,
    },
    {
      key: "claudeAgent/claude-haiku-5-5",
      name: "Claude Haiku 5.5",
      maker: "Anthropic",
      levels: ["low", "medium", "high", "max"],
      level: "low",
      servers: [{ id: "gamma", can: true }],
      star: false,
    },
    {
      key: "antigravity/gemini-4-neon",
      name: "Gemini Neon",
      maker: "Google",
      levels: ["low", "medium", "high", "xhigh"],
      level: "high",
      servers: [{ id: "gamma", can: true }, { id: "delta", can: true }],
      star: true,
    },
    {
      key: "antigravity/gemini-helium",
      name: "Gemini Helium",
      maker: "Google",
      levels: ["low", "medium", "high", "xhigh"],
      level: "medium",
      servers: [{ id: "gamma", can: true }],
      star: false,
    },
    {
      key: "codex/gpt-6.3-astra",
      name: "GPT-6.3 Astra",
      maker: "OpenAI",
      levels: ["low", "medium", "high", "xhigh"],
      level: "high",
      servers: [{ id: "delta", can: true }],
      star: false,
    },
  ],
}

const sampleSettings: Settings = {
  id: "main",
  rent: { on: false, most: 0, day_usd: 0, month_usd: 0, cpu: 2, memory_gb: 4, disk_gb: 40, idle_min: 30, delete_days: 7 },
}

function makeCatalog(list: ModelList = sampleList): ModelsHook {
  const merged = mergeModels(list, sampleSettings, NOW)
  return {
    list,
    models: merged.models,
    servers: merged.servers,
    at: merged.at,
    loading: false,
    refreshing: false,
    error: "",
    refresh: async () => {},
  }
}

// --- 1. Static audit ---
{
  const placesSrc = readFileSync(join(REPO, "src/web/model-places.tsx"), "utf8")
  const cssSrc = readFileSync(join(REPO, "src/web/models.css"), "utf8")
  const promisesSrc = readFileSync(join(REPO, "src/web/promises.tsx"), "utf8")
  const historySrc = readFileSync(join(REPO, "src/web/game/history.tsx"), "utf8")

  need(!/\bT3 Code\b/i.test(placesSrc), "model-places.tsx must never mention T3 Code")
  need(!placesSrc.includes("dangerouslySetInnerHTML"), "model-places.tsx must not use dangerouslySetInnerHTML")
  need(!/\binnerHTML\b|\bDOMParser\b/.test(placesSrc), "model-places.tsx must not inject raw HTML")
  need(cssSrc.includes(".mp-head-models") && cssSrc.includes(".mp-quest-models") && cssSrc.includes(".mp-limit-trigger"),
    "models.css must contain styles for chat head, quest models, and limit choice")
  need(promisesSrc.includes("export function shortModel"), "shortModel in promises.tsx must stay untouched")
  need(historySrc.includes("formatModelName"), "formatModelName in history.tsx must stay untouched")
}

// --- 2. SSR checks ---
{
  const cat = makeCatalog()

  const forge: Project = {
    id: "w-forge",
    name: "Forge",
    url: "https://github.com/acme/forge",
    branch: "main",
    rule: "any",
    servers: [],
    push: "ask",
    models: {
      god: "antigravity/gemini-4-neon:high",
      leader: "claudeAgent/claude-opus-5-6:high",
      party: "claudeAgent/claude-opus-5-6:medium",
      judge: "claudeAgent/claude-opus-5-6:high",
      helper: "claudeAgent/claude-haiku-5-5:low",
    },
    allowed: {
      party: ["antigravity/gemini-4-neon:high", "claudeAgent/claude-sonnet-5-6:medium"],
    },
  }

  const lantern: Project = {
    ...forge,
    id: "w-lantern",
    name: "Lantern",
    models: {
      ...forge.models,
      god: "claudeAgent/claude-opus-5-6:medium",
    },
  }

  const roomOne: Room = { id: "r-one", name: "Quiet Room", owner: "owner", members: ["owner", "u-guest"], gods: [forge.id], at: NOW }
  const roomMulti: Room = { id: "r-multi", name: "Hall of Lanterns", owner: "owner", members: ["owner", "u-guest"], gods: [forge.id, lantern.id], at: NOW }

  // 2a. Workspace chat head (idle, reading, custom typed, archived)
  const wsHtml = renderToStaticMarkup(createElement(ChatModels, { project: forge, gods: [forge], owner: true, catalog: cat }))
  need(wsHtml.includes("Gemini Neon, high") && wsHtml.includes('aria-haspopup="dialog"') && wsHtml.includes("mp-head-btn"),
    `Workspace chat head missing model button: ${wsHtml}`)
  need(!wsHtml.includes("mp-trigger-prefix"), "Workspace chat head must not show a God name prefix")

  const readingForge: Project = {
    ...forge,
    god: { server: "gamma", thread: "th-1", link: "", model: "claudeAgent/claude-opus-5-6:medium", started: NOW - 5_000 },
  }
  const readingHtml = renderToStaticMarkup(createElement(ChatModels, {
    project: readingForge,
    gods: [readingForge],
    owner: true,
    catalog: cat,
    defaultOpenId: readingForge.id,
  }))
  need(readingHtml.includes("The answer under way still comes from Claude Opus 5.6, medium."),
    `Reading God selector must mention old running model: ${readingHtml}`)

  const doneReadingForge: Project = {
    ...forge,
    god: { server: "gamma", thread: "th-1", link: "", model: "claudeAgent/claude-opus-5-6:medium", started: NOW - 20_000, ended: NOW - 5_000 },
  }
  const doneReadingHtml = renderToStaticMarkup(createElement(ChatModels, {
    project: doneReadingForge,
    gods: [doneReadingForge],
    owner: true,
    catalog: cat,
    defaultOpenId: doneReadingForge.id,
  }))
  need(!doneReadingHtml.includes("The answer under way still comes from"),
    "Ended God turn must not show 'answer under way' notice")

  const archivedHtml = renderToStaticMarkup(createElement(ChatModels, {
    project: { ...forge, archived: NOW - 10_000 },
    gods: [{ ...forge, archived: NOW - 10_000 }],
    archived: true,
    owner: true,
    catalog: cat,
  }))
  need(archivedHtml.includes("Gemini Neon, high") && archivedHtml.includes("mp-head-static") && !archivedHtml.includes("<button"),
    `Archived workspace must show model name without a button: ${archivedHtml}`)

  // 2b. Room head (owner single-God, owner multi-God with reading, guest)
  const roomSingleHtml = renderToStaticMarkup(createElement(ChatModels, {
    room: roomOne,
    gods: [forge],
    owner: true,
    catalog: cat,
    defaultOpenId: forge.id,
  }))
  need(roomSingleHtml.includes("Gemini Neon, high") && !roomSingleHtml.includes("mp-trigger-prefix"),
    "Single-God room must not show prefix")
  need(roomSingleHtml.includes("This changes the God of Forge everywhere, not only in this room."),
    "Room selector must warn that it changes the God everywhere")

  const forgeInRoomReading: Project = {
    ...forge,
    halls: { [roomMulti.id]: { server: "gamma", thread: "th-r1", link: "", model: "claudeAgent/claude-sonnet-5-6:medium", started: NOW - 3_000 } },
  }
  const roomMultiHtml = renderToStaticMarkup(createElement(ChatModels, {
    room: roomMulti,
    gods: [forgeInRoomReading, lantern],
    owner: true,
    catalog: cat,
    defaultOpenId: forgeInRoomReading.id,
  }))
  need(roomMultiHtml.includes("Forge:") && roomMultiHtml.includes("Lantern:"),
    `Multi-God room must prefix each God's name: ${roomMultiHtml}`)
  need(roomMultiHtml.includes("This changes the God of Forge everywhere, not only in this room.")
    && roomMultiHtml.includes("The answer under way still comes from Claude Sonnet 5.6, medium."),
    "Multi-God room reading selector must show both notices")

  const guestRoomHtml = renderToStaticMarkup(createElement(ChatModels, {
    room: roomMulti,
    gods: [forge, lantern],
    owner: false,
    catalog: cat,
  }))
  need(guestRoomHtml === "", `Guest in a room must see nothing at all, got: ${guestRoomHtml}`)

  // 2c. Quest's own models (pre-plan, post-plan, with own override, finished, archived, guest)
  const qPrePlan: Quest = {
    id: "q-pre",
    n: 1,
    project: forge.id,
    title: "Plan something",
    goal: "Goal",
    state: "posted",
    round: 0,
    at: NOW - 60_000,
  }
  const prePlanHtml = renderToStaticMarkup(createElement(QuestModels, { q: qPrePlan, project: forge, owner: true, catalog: cat, defaultOpen: true }))
  need(prePlanHtml.includes("Models for this quest")
    && prePlanHtml.includes('data-tier="leader"')
    && prePlanHtml.includes('data-tier="party"')
    && prePlanHtml.includes('data-tier="judge"')
    && prePlanHtml.includes('data-tier="helper"'),
    "Pre-plan quest must show Leader, Party, Judge and Helpers")
  need(prePlanHtml.includes("Changes hold from the next agent on. Running ones go on as they started."),
    "Quest models must say changes hold from the next agent on")

  const qPostPlan: Quest = {
    ...qPrePlan,
    id: "q-post",
    n: 2,
    state: "working",
    plan: { summary: "Plan done", tests: [], risks: [], assumed: [] },
    own: { party: "antigravity/gemini-4-neon:high" },
  }
  const postPlanHtml = renderToStaticMarkup(createElement(QuestModels, { q: qPostPlan, project: forge, owner: true, catalog: cat, defaultOpen: true }))
  need(!postPlanHtml.includes('data-tier="leader"'), "Post-plan quest must hide Leader")
  need(postPlanHtml.includes('data-tier="party"') && postPlanHtml.includes("Own choice") && postPlanHtml.includes("As in the workspace"),
    "Quest with own Party model must show Own choice and As in the workspace")
  need(postPlanHtml.includes("1 own") && postPlanHtml.includes("Gemini Neon, high"),
    "Quest with own Party model must show count and human model label")
  need(postPlanHtml.includes("From workspace"), "Unoverridden tiers must show From workspace")

  // QuestPageView renders QuestModels closed at first inside Details
  const qpHtml = renderToStaticMarkup(createElement(QuestPageView, {
    q: qPostPlan,
    tasks: [],
    project: forge,
    leaders: [],
    users: [],
    media: [],
    backTo: `w/${forge.id}/board`,
    backLabel: "Back",
    backShort: "Board",
    now: NOW,
    tell: () => true,
    target: "details",
  }))
  need(qpHtml.includes('<details class="qp-detail-block mp-quest-models" data-target="models">') && qpHtml.includes("Models for this quest"),
    "QuestPageView must render closed Models for this quest inside Details")

  const qDelivered: Quest = { ...qPostPlan, id: "q-deliv", state: "delivered", ended: NOW - 1_000 }
  const qStopped: Quest = { ...qPostPlan, id: "q-stop", state: "stopped", ended: NOW - 1_000 }
  need(renderToStaticMarkup(createElement(QuestModels, { q: qDelivered, project: forge, owner: true, catalog: cat })) === "",
    "Delivered quest must not show QuestModels")
  need(renderToStaticMarkup(createElement(QuestModels, { q: qStopped, project: forge, owner: true, catalog: cat })) === "",
    "Stopped quest must not show QuestModels")
  need(renderToStaticMarkup(createElement(QuestModels, { q: qPostPlan, project: forge, locked: true, owner: true, catalog: cat })) === "",
    "Archived workspace quest must not show QuestModels")
  need(renderToStaticMarkup(createElement(QuestModels, { q: qPostPlan, project: forge, owner: false, catalog: cat })) === "",
    "Guest must not see QuestModels")

  // 2d. Waiting quest at a limit (MainButton + LimitModels)
  const qWants: Quest = {
    ...qPostPlan,
    id: "q-wants",
    n: 3,
    own: undefined,
    wants: {
      tier: "party",
      model: "claudeAgent/claude-opus-5-6:medium",
      models: [
        { model: "claudeAgent/claude-opus-5-6:medium", until: NOW + 2 * HOUR },
        { model: "antigravity/gemini-4-neon:high" },
        { model: "claudeAgent/claude-sonnet-5-6:medium", until: NOW + 3 * HOUR },
      ],
    },
  }
  const stWants = say(qWants, [], { now: NOW })
  const mainBtnHtml = renderToStaticMarkup(createElement(MainButton, { q: qWants, status: stWants, tell: () => true, canAct: true }))
  need(mainBtnHtml.includes('data-main-button=""') && mainBtnHtml.includes("Other models") && mainBtnHtml.includes("mp-limit-trigger"),
    `MainButton at limit must keep main button and add Other models trigger: ${mainBtnHtml}`)

  const limitOpenHtml = renderToStaticMarkup(createElement(LimitModels, {
    q: qWants,
    hasMain: true,
    catalog: cat,
    now: NOW,
    defaultOpen: true,
  }))
  need(limitOpenHtml.includes("Allowed models") && limitOpenHtml.includes("At its limit until"),
    `Open LimitModels must show Allowed models on top with At its limit until: ${limitOpenHtml}`)
  const allowedIdx = limitOpenHtml.indexOf("Allowed models")
  const opusIdx = limitOpenHtml.indexOf("Claude Opus 5.6")
  need(allowedIdx > 0 && opusIdx > allowedIdx,
    "Allowed models from q.wants.models must appear under Allowed models")
  need(limitOpenHtml.includes("mp-rail") && limitOpenHtml.includes('data-rail="maker-OpenAI"') && !limitOpenHtml.includes("GPT-6.3 Astra"),
    "Open LimitModels must show maker rail for the rest of the catalog instead of listing non-allowed makers on opening")

  const qWantsNone: Quest = {
    ...qWants,
    id: "q-wants-none",
    wants: {
      tier: "party",
      model: "claudeAgent/claude-opus-5-6:medium",
      models: [
        { model: "claudeAgent/claude-opus-5-6:medium", until: NOW + 2 * HOUR },
        { model: "claudeAgent/claude-sonnet-5-6:medium", until: NOW + 3 * HOUR },
      ],
    },
  }
  const stNone = say(qWantsNone, [], { now: NOW })
  const mainNoneHtml = renderToStaticMarkup(createElement(MainButton, { q: qWantsNone, status: stNone, tell: () => true, canAct: true }))
  need(!mainNoneHtml.includes('data-main-button=""') && mainNoneHtml.includes("mp-limit-primary") && mainNoneHtml.includes("Other models"),
    "When all allowed models are limited, Other models trigger must be primary")
}

// --- 3. Real headless Chromium verification ---

class CDP {
  ws: WebSocket
  seq = 1
  pending = new Map<number, { ok: (v: any) => void; fail: (e: Error) => void }>()
  constructor(url: string) {
    this.ws = new WebSocket(url)
    this.ws.onmessage = e => {
      const m = JSON.parse(String(e.data))
      if (m.id && this.pending.has(m.id)) {
        const p = this.pending.get(m.id)!
        this.pending.delete(m.id)
        if (m.error) p.fail(new Error(m.error.message || JSON.stringify(m.error)))
        else p.ok(m.result)
      }
    }
  }
  async ready() {
    if (this.ws.readyState === WebSocket.OPEN) return
    await new Promise<void>((ok, fail) => {
      this.ws.addEventListener("open", () => ok(), { once: true })
      this.ws.addEventListener("error", () => fail(new Error("CDP open failed")), { once: true })
    })
  }
  send(method: string, params: Record<string, unknown> = {}): Promise<any> {
    const id = this.seq++
    return new Promise((ok, fail) => {
      this.pending.set(id, { ok, fail })
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }
  async eval<T = any>(expression: string): Promise<T> {
    const r = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })
    if (r.exceptionDetails) throw new Error(`eval failed: ${r.exceptionDetails.text || JSON.stringify(r.exceptionDetails)}`)
    return r.result?.value as T
  }
  async shot(file: string) {
    const r = await this.send("Page.captureScreenshot", { format: "png" })
    writeFileSync(file, Buffer.from(r.data, "base64"))
  }
  close() {
    try { this.ws.close() } catch {}
  }
}

async function waitFor(cdp: CDP, expr: string, what: string, ms = 8_000) {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    try {
      const v = await cdp.eval(`Boolean(${expr})`)
      if (v) return
    } catch {}
    await Bun.sleep(60)
  }
  throw new Error(`Timed out waiting for: ${what}`)
}

async function openMaker(cdp: CDP, maker: string, expectText?: string) {
  const sel = `button.mp-rail-btn[data-rail="maker-${maker}"]`
  const ok = await cdp.eval<boolean>(`(() => {
    const b = document.querySelector(${JSON.stringify(sel)});
    if (!b) return false;
    b.click();
    return true;
  })()`)
  need(ok, `Maker rail button not found: ${sel}`)
  if (expectText) {
    await waitFor(cdp, `[...document.querySelectorAll(".mp-row")].some(r => (r.textContent || "").includes(${JSON.stringify(expectText)}))`,
      `maker ${maker} list shows ${expectText}`)
  }
}

async function startLiveServer() {
  const tmp = mkdtempSync(join(tmpdir(), "ichor-places-"))
  const ichorHome = join(tmp, "ichor")
  mkdirSync(ichorHome, { recursive: true })

  let asked = new URLSearchParams()
  const fakeOAuth = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(r): Promise<Response> {
      const p = new URL(r.url).pathname
      if (p === "/oauth/userinfo") {
        return Response.json({ sub: "guest-1", email: "guest@example.com", email_verified: true, name: "Mina" })
      }
      const form = new URLSearchParams(await r.text())
      if (p !== "/oauth/token" || createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url") !== asked.get("code_challenge")) {
        return new Response(null, { status: 400 })
      }
      const claims = { iss: oauthUrl, aud: "ichor", exp: Date.now() / 1000 + 60, sub: "guest-1", nonce: asked.get("nonce") }
      return Response.json({ access_token: "token", id_token: `x.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.x` })
    },
  })
  const oauthUrl = `http://127.0.0.1:${fakeOAuth.port}`
  const port = await freePort()
  const baseUrl = `http://127.0.0.1:${port}`
  const now = Date.now()

  const db = new Database(join(ichorHome, "ichor.db"), { create: true })
  db.run("CREATE TABLE IF NOT EXISTS docs (kind TEXT, id TEXT, json TEXT, PRIMARY KEY (kind, id))")
  db.run("CREATE TABLE IF NOT EXISTS outbox (kind TEXT, id TEXT, json TEXT, rev INTEGER, PRIMARY KEY (kind, id))")
  const putDoc = db.query("INSERT INTO docs VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET json = excluded.json")

  putDoc.run("server", "gamma", JSON.stringify({ id: "gamma", ssh: null, on: true }))
  putDoc.run("server", "delta", JSON.stringify({ id: "delta", ssh: "delta", on: true }))
  putDoc.run("settings", "main", JSON.stringify({
    id: "main",
    rent: { on: false, most: 0, day_usd: 0, month_usd: 0, cpu: 2, memory_gb: 4, disk_gb: 40, idle_min: 30, delete_days: 7 },
    limits: [{ model: "claudeAgent/claude-sonnet-5-6:medium", until: now + 2 * HOUR }],
  }))

  // Workspace 1: Forge (active, with an ongoing God turn to test the "answer under way" notice)
  putDoc.run("project", "w-forge", JSON.stringify({
    id: "w-forge",
    name: "Forge",
    url: "https://github.com/acme/forge",
    branch: "main",
    rule: "any",
    servers: [],
    push: "ask",
    models: {
      god: "claudeAgent/claude-opus-5-6:medium",
      leader: "claudeAgent/claude-opus-5-6:high",
      party: "claudeAgent/claude-opus-5-6:medium",
      judge: "claudeAgent/claude-opus-5-6:high",
      helper: "claudeAgent/claude-haiku-5-5:low",
    },
    allowed: {
      party: ["antigravity/gemini-4-neon:high", "claudeAgent/claude-sonnet-5-6:medium"],
    },
    god: {
      server: "gamma",
      thread: "th-god-live",
      link: "https://t3.example.invalid/god",
      model: "claudeAgent/claude-opus-5-6:medium",
      started: now - 15_000,
    },
    fallback: "ask",
  }))

  // Workspace 2: Lantern (active, with a very long custom model name to test 360px ellipsis/overflow)
  putDoc.run("project", "w-lantern", JSON.stringify({
    id: "w-lantern",
    name: "Lantern",
    url: "https://github.com/acme/lantern-very-long-repository-address",
    branch: "main",
    rule: "any",
    servers: [],
    push: "ask",
    models: {
      god: "acme/extremely-long-experimental-model-name-2026-preview:xhigh",
      leader: "claudeAgent/claude-opus-5-6:high",
      party: "antigravity/gemini-4-neon:high",
      judge: "claudeAgent/claude-opus-5-6:high",
      helper: "claudeAgent/claude-haiku-5-5:low",
    },
    fallback: "ask",
  }))

  // Workspace 3: Old Forge (archived)
  putDoc.run("project", "w-arch", JSON.stringify({
    id: "w-arch",
    name: "Old Forge",
    url: "https://github.com/acme/old-forge",
    branch: "main",
    rule: "any",
    servers: [],
    push: "ask",
    models: {
      god: "antigravity/gemini-4-neon:high",
      leader: "claudeAgent/claude-opus-5-6:high",
      party: "claudeAgent/claude-opus-5-6:medium",
      judge: "claudeAgent/claude-opus-5-6:high",
      helper: "claudeAgent/claude-haiku-5-5:low",
    },
    archived: now - 86_400_000,
  }))

  // Quests in Forge:
  // 1) Pre-plan quest (posted) -> Leader visible
  putDoc.run("quest", "q-pre", JSON.stringify({
    id: "q-pre",
    n: 1,
    project: "w-forge",
    title: "Add keyboard shortcuts to sidebar",
    goal: "Let the owner move through workspaces from the keyboard.",
    state: "posted",
    round: 0,
    at: now - 300_000,
  }))

  // 2) Post-plan working quest -> Leader hidden; tests setting & taking back own model
  putDoc.run("quest", "q-work", JSON.stringify({
    id: "q-work",
    n: 2,
    project: "w-forge",
    title: "Tighten mobile chat spacing",
    goal: "Keep chat bubbles readable on narrow phones.",
    state: "working",
    round: 1,
    plan: { summary: "Adjust chat margins on narrow screens.", tests: ["Check 360px"], risks: [], assumed: [] },
    leader: { server: "gamma", thread: "th-l2", link: "https://t3.example.invalid/l2", model: "claudeAgent/claude-opus-5-6:high", started: now - 240_000, ended: now - 180_000 },
    at: now - 260_000,
  }))

  // 3) Waiting quest at a limit -> tests MainButton + LimitModels in card and quest page
  putDoc.run("quest", "q-wants", JSON.stringify({
    id: "q-wants",
    n: 3,
    project: "w-forge",
    title: "Build search index for notes",
    goal: "Search notes quickly without blocking typing.",
    state: "working",
    round: 1,
    why: "claudeAgent/claude-opus-5-6:medium reached its limit.",
    plan: { summary: "Index notes incrementally.", tests: ["Search check"], risks: [], assumed: [] },
    wants: {
      tier: "party",
      model: "claudeAgent/claude-opus-5-6:medium",
      models: [
        { model: "claudeAgent/claude-opus-5-6:medium", until: now + 2 * HOUR },
        { model: "claudeAgent/claude-sonnet-5-6:medium", until: now + 3 * HOUR },
        { model: "antigravity/gemini-4-neon:high" },
      ],
    },
    at: now - 200_000,
  }))

  // 4) Delivered quest -> QuestModels must NOT appear
  putDoc.run("quest", "q-done", JSON.stringify({
    id: "q-done",
    n: 4,
    project: "w-forge",
    title: "Fix dark theme border contrast",
    goal: "Ensure seams are clear on black ground.",
    state: "delivered",
    round: 1,
    built: "Raised seam contrast on dark panels.",
    at: now - 600_000,
    ended: now - 400_000,
  }))

  // One message in Forge so the chat isn't empty
  putDoc.run("message", "000000000000000000000001", JSON.stringify({
    id: "000000000000000000000001",
    project: "w-forge",
    from: "god",
    text: "Ready when you are.",
    at: now - 500_000,
  }))

  db.close()

  // Seed models.json catalog cache
  const cache = {
    v: 1,
    servers: [
      {
        id: "gamma",
        at: now - 60_000,
        ok: true,
        more: 0,
        goodAt: now - 60_000,
        providers: [
          {
            id: "claudeAgent",
            driver: "claudeAgent",
            canRun: true,
            more: 0,
            models: [
              { id: "claude-opus-5-6", key: "claudeAgent/claude-opus-5-6", name: "Claude Opus 5.6", maker: "Anthropic", optionId: "effort", levels: ["low", "medium", "high", "max"], level: "medium", favorite: true },
              { id: "claude-sonnet-5-6", key: "claudeAgent/claude-sonnet-5-6", name: "Claude Sonnet 5.6", maker: "Anthropic", optionId: "effort", levels: ["low", "medium", "high", "max"], level: "medium", favorite: false },
              { id: "claude-haiku-5-5", key: "claudeAgent/claude-haiku-5-5", name: "Claude Haiku 5.5", maker: "Anthropic", optionId: "effort", levels: ["low", "medium", "high", "max"], level: "low", favorite: false },
            ],
          },
          {
            id: "antigravity",
            driver: "antigravity",
            canRun: true,
            more: 0,
            models: [
              { id: "gemini-4-neon", key: "antigravity/gemini-4-neon", name: "Gemini Neon", maker: "Google", optionId: "thought_level", levels: ["low", "medium", "high", "xhigh"], level: "high", favorite: true },
              { id: "gemini-helium", key: "antigravity/gemini-helium", name: "Gemini Helium", maker: "Google", optionId: "thought_level", levels: ["low", "medium", "high", "xhigh"], level: "medium", favorite: false },
            ],
          },
        ],
      },
      {
        id: "delta",
        at: now - 60_000,
        ok: true,
        more: 0,
        goodAt: now - 60_000,
        providers: [
          {
            id: "codex",
            driver: "codex",
            canRun: true,
            more: 0,
            models: [
              { id: "gpt-6.3-astra", key: "codex/gpt-6.3-astra", name: "GPT-6.3 Astra", maker: "OpenAI", optionId: "reasoningEffort", levels: ["low", "medium", "high", "xhigh"], level: "high", favorite: false },
            ],
          },
        ],
      },
    ],
  }
  writeFileSync(join(ichorHome, "models.json"), JSON.stringify(cache), { mode: 0o600 })

  const proc = Bun.spawn([process.execPath, "src/main.ts"], {
    cwd: REPO,
    env: {
      PATH: process.env.PATH!,
      HOME: tmp,
      ICHOR_HOME: ichorHome,
      ICHOR_EMPTY: "1",
      ICHOR_PORT: String(port),
      ICHOR_HOST: "127.0.0.1",
      ICHOR_ORIGIN: baseUrl,
      ICHOR_OWNER: "owner@example.com",
      TS_URL: oauthUrl,
      TS_OAUTH: JSON.stringify({ client_id: "ichor", client_secret: "secret" }),
    },
    stdout: "pipe",
    stderr: "pipe",
  })

  let healthy = false
  for (let i = 0; i < 120; i++) {
    try {
      const r = await fetch(`${baseUrl}/health`)
      if (r.ok) { healthy = true; break }
    } catch {}
    await Bun.sleep(100)
  }
  if (!healthy) {
    const err = await new Response(proc.stderr).text().catch(() => "")
    throw new Error(`Ichor did not become healthy${err ? `: ${err}` : ""}`)
  }
  const key = readFileSync(join(ichorHome, "key"), "utf8").trim()

  const cookieOf = (r: Response, name: string) =>
    r.headers.getSetCookie().find(c => c.startsWith(`${name}=`))?.split(";")[0] ?? ""
  const stay = (path: string, init: RequestInit = {}) => fetch(baseUrl + path, { redirect: "manual", ...init })

  // Create multi-God room and sign in a guest via invite + fake OAuth.
  const ownerCookie = cookieOf(await stay(`/open/${key}`), "ichor")
  need(ownerCookie, "Owner sign-in failed")

  const ws = new WebSocket(`ws://127.0.0.1:${port}/live`, { headers: { cookie: ownerCookie, origin: baseUrl } } as never)
  const msgs: any[] = []
  ws.onmessage = e => msgs.push(JSON.parse(String(e.data)))
  const until = async <T>(what: string, fn: (m: any) => T): Promise<NonNullable<T>> => {
    for (const end = Date.now() + 5_000; Date.now() < end; await Bun.sleep(15)) {
      for (const m of msgs) { const hit = fn(m); if (hit) return hit as NonNullable<T> }
    }
    throw new Error(what)
  }
  await until("owner hello", m => m.hello)
  ws.send(JSON.stringify({ order: "room", name: "Hall of Lanterns", gods: ["w-forge", "w-lantern"] }))
  const room = await until("room created", m => m.kind === "room" && m.doc?.name === "Hall of Lanterns" && m.doc)
  ws.send(JSON.stringify({ order: "room.invite", id: room.id }))
  const invUrl = await until("room invite", m => m.invite?.url)
  ws.close()

  const j1 = await stay(new URL(invUrl).pathname)
  const oauthCookie = cookieOf(j1, "ichor-login")
  asked = new URL(j1.headers.get("location")!).searchParams
  const cb = await stay(`/auth/callback?code=ok&state=${asked.get("state")}`, { headers: { cookie: oauthCookie } })
  const guestCookie = cookieOf(cb, "ichor")
  need(guestCookie, "Guest sign-in failed")

  return {
    baseUrl,
    key,
    roomId: room.id as string,
    guestCookie,
    cleanup() {
      try { proc.kill() } catch {}
      try { fakeOAuth.stop(true) } catch {}
      rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    },
  }
}

async function runBrowserChecks(writeShots: boolean) {
  const chromeBin = findChromium()
  if (!chromeBin) {
    console.log("Chromium not installed; browser step skipped.")
    return
  }
  const shotsDir = join(process.env.HOME || homedir(), "ichor", "shots")
  if (writeShots) mkdirSync(shotsDir, { recursive: true })

  const srv = await startLiveServer()
  const chromeTmp = mkdtempSync(join(tmpdir(), "ichor-places-chrome-"))
  let chromeProc: ReturnType<typeof Bun.spawn> | undefined
  let cdp: CDP | undefined

  try {
    const cdpPort = await freePort()
    const isShell = chromeBin.includes("headless-shell") || chromeBin.endsWith("headless_shell")
    chromeProc = Bun.spawn([
      chromeBin,
      ...(isShell ? [] : ["--headless=new"]),
      "--no-sandbox",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-networking",
      "--disable-sync",
      "--mute-audio",
      `--remote-debugging-port=${cdpPort}`,
      `--user-data-dir=${join(chromeTmp, "profile")}`,
      "about:blank",
    ], { stdout: "ignore", stderr: "pipe" })

    let wsUrl = ""
    for (let i = 0; i < 80; i++) {
      try {
        const list = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json() as { type: string; webSocketDebuggerUrl?: string }[]
        const page = list.find(t => t.type === "page" && t.webSocketDebuggerUrl)
        if (page?.webSocketDebuggerUrl) { wsUrl = page.webSocketDebuggerUrl; break }
      } catch {}
      await Bun.sleep(100)
    }
    need(wsUrl, "Chromium CDP target did not appear")

    cdp = new CDP(wsUrl)
    await cdp.ready()
    await cdp.send("Page.enable")
    await cdp.send("Runtime.enable")
    await cdp.send("Network.enable")
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 2, mobile: false })
    await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "dark" }] })

    await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `
        window.__modelFetches = [];
        const origFetch = window.fetch.bind(window);
        window.fetch = function(input, init) {
          const url = typeof input === "string" ? input : input?.url || "";
          if (url.includes("/models")) window.__modelFetches.push({ url, method: (init && init.method) || "GET" });
          return origFetch(input, init);
        };
      `,
    })

    // --- A. Owner on Desktop 1440px (dark) ---
    await cdp.send("Page.navigate", { url: `${srv.baseUrl}/open/${srv.key}` })
    await waitFor(cdp, `document.querySelector(".app")`, "owner app mount")
    await cdp.eval(`location.hash = "w/w-forge/chat"`)
    await waitFor(cdp, `document.querySelector(".mp-head-btn")?.textContent?.includes("Claude Opus 5.6")`, "Forge chat head model loaded")

    // Verify repo address stays on desktop, bar-top height is normal, tap target >= 44px.
    const deskHead = await cdp.eval<{ statusVisible: boolean; barH: number; btnH: number; noOverflow: boolean }>(`(() => {
      const bar = document.querySelector(".gchat-head");
      const small = bar.querySelector(".gchat-head-line");
      const btn = bar.querySelector(".mp-head-btn");
      return {
        statusVisible: Boolean(small && getComputedStyle(small).display !== "none" && small.textContent),
        barH: Math.round(bar.getBoundingClientRect().height),
        btnH: Math.round(btn.getBoundingClientRect().height),
        noOverflow: document.documentElement.scrollWidth <= window.innerWidth,
      };
    })()`)
    need(deskHead.statusVisible, "Desktop chat head must keep its status line visible")
    need(deskHead.barH <= 64, `Desktop bar-top must not grow taller, saw ${deskHead.barH}px`)
    need(deskHead.btnH >= 44, `Chat head model tap target must be >= 44px, saw ${deskHead.btnH}px`)
    need(deskHead.noOverflow, "Desktop chat must not overflow horizontally")

    // Open God selector in Forge chat head -> verify "The answer under way still comes from Claude Opus 5.6, medium."
    await cdp.eval(`document.querySelector(".mp-head-btn").click()`)
    await waitFor(cdp, `document.querySelector(".mp-popover")`, "Forge head popover open")
    const readingNotice = await cdp.eval<string>(`document.querySelector(".mp-popover")?.textContent || ""`)
    need(readingNotice.includes("The answer under way still comes from Claude Opus 5.6, medium."),
      `Expected reading notice in Forge head selector, got: ${readingNotice.slice(0, 300)}`)

    // Screenshot 1: Desktop dark — Forge chat head selector open (reading notice) + waiting quest on side board!
    if (writeShots) {
      await Bun.sleep(150)
      await cdp.shot(join(shotsDir, "model-places-desktop-dark.png"))
    }

    // Change Forge's God model to Gemini Neon, high -> click takes Gemini Neon with medium at once (picker stays open),
    // level click sets high and closes; server ends with ONE chat line (replacing the earlier one), NO second client toast!
    await waitFor(cdp, `[...document.querySelectorAll(".mp-popover .mp-row")].some(r => (r.textContent || "").includes("Gemini Neon"))`, "the opening list has Gemini Neon")
    await cdp.eval(`[...document.querySelectorAll(".mp-popover .mp-row")].find(r => (r.textContent || "").includes("Gemini Neon")).click()`)
    await waitFor(cdp, `document.querySelector(".mp-levels")?.textContent?.includes("Gemini Neon")`, "Neon levels shown")
    await waitFor(cdp, `document.querySelector(".mp-head-btn")?.textContent?.includes("Gemini Neon, medium")`,
      "Forge God updated at once to Gemini Neon, medium while picker stayed open")
    const neonRadioOk = await cdp.eval<boolean>(`(() => {
      const med = [...document.querySelectorAll(".mp-level-btn")].find(b => (b.textContent || "").includes("Medium"));
      return Boolean(med && med.getAttribute("role") === "radio" && med.getAttribute("aria-checked") === "true");
    })()`)
    need(neonRadioOk, "Medium level button must have role=radio and aria-checked=true")
    await cdp.eval(`[...document.querySelectorAll(".mp-level-btn")].find(b => (b.textContent || "").includes("High")).click()`)
    await waitFor(cdp, `!document.querySelector(".mp-popover")`, "popover closed")
    await waitFor(cdp, `document.querySelector(".mp-head-btn")?.textContent?.includes("Gemini Neon, high")`, "Forge God updated in head")
    await waitFor(cdp, `document.querySelector(".gchat-stream")?.textContent?.includes("From your next message on I think with Gemini Neon, high.")`,
      "Server posted one chat line in workspace chat")
    const chatLines = await cdp.eval<{ text: string; count: number }>(`(() => {
      const text = document.querySelector(".gchat-stream")?.textContent || "";
      const matches = text.match(/From your next message on I think with/g) || [];
      return { text, count: matches.length };
    })()`)
    need(chatLines.count === 1 && !chatLines.text.includes("Gemini Neon, medium"),
      `Changing God model then level must end with ONE chat line (the last one), saw count=${chatLines.count}`)
    const workspaceToast = await cdp.eval<string>(`document.querySelector(".gt-notices")?.textContent || ""`)
    need(!workspaceToast.includes("thinks with"), `Workspace chat must not show a second client notice, saw: ${workspaceToast}`)

    // --- B. Waiting quest at a limit in a card (verify no card open & no clipping by card overflow!) ---
    await waitFor(cdp, `document.querySelector('[data-quest="q-wants"] .mp-limit-trigger')`, "Waiting quest card has Other models trigger")
    await cdp.eval(`(() => {
      const card = document.querySelector('[data-quest="q-wants"]');
      card.style.overflow = "hidden";
      window.__hashBefore = location.hash;
    })()`)
    await cdp.eval(`document.querySelector('[data-quest="q-wants"] .mp-limit-trigger').click()`)
    await waitFor(cdp, `document.querySelector(".mp-popover")`, "Limit selector opened from quest card")
    const cardChecks = await cdp.eval<{ stayed: boolean; inBody: boolean; notClipped: boolean; allowedTop: boolean; hasUntil: boolean; hasOpenAiRail: boolean }>(`(() => {
      const pop = document.querySelector(".mp-popover");
      const popRect = pop.getBoundingClientRect();
      const text = pop.textContent || "";
      const groups = [...pop.querySelectorAll(".mp-group-head")].map(el => (el.textContent || "").trim());
      return {
        stayed: location.hash === window.__hashBefore && !document.querySelector(".gq-page"),
        inBody: pop.parentElement === document.body,
        notClipped: popRect.height >= 200 && popRect.width >= 300,
        allowedTop: Boolean(groups[0]?.includes("Allowed models")),
        hasUntil: text.includes("At its limit until"),
        hasOpenAiRail: Boolean(pop.querySelector('button.mp-rail-btn[data-rail="maker-OpenAI"]')),
      };
    })()`)
    need(cardChecks.stayed, "Clicking Other models must not open the quest card behind it")
    need(cardChecks.inBody && cardChecks.notClipped, "Limit selector popover must portal to document.body and not be cut off by card overflow")
    need(cardChecks.allowedTop && cardChecks.hasUntil && cardChecks.hasOpenAiRail,
      `Limit selector groups/limits/rail wrong: ${JSON.stringify(cardChecks)}`)

    // At a limit, clicking a limited model only marks it and .mp-use-btn says "Use anyway".
    await cdp.eval(`[...document.querySelectorAll(".mp-popover .mp-row")].find(r => (r.textContent || "").includes("Claude Opus 5.6")).click()`)
    await waitFor(cdp, `document.querySelector(".mp-use-btn")?.textContent?.includes("Use anyway")`, "Limited model marked with Use anyway button")
    const stillWaitingAfterLimited = await cdp.eval<boolean>(`Boolean(document.querySelector(".mp-popover")) && Boolean(document.querySelector('[data-quest="q-wants"] .mp-limit-trigger'))`)
    need(stillWaitingAfterLimited, "Clicking a limited model at a limit must only mark it without ending the wait")

    // Choose GPT-6.3 Astra via OpenAI maker rail (outside allowed!) -> click only marks it, .mp-use-btn ("Use") finishes and ends the wait!
    await openMaker(cdp, "OpenAI", "GPT-6.3 Astra")
    await cdp.eval(`[...document.querySelectorAll(".mp-popover .mp-row")].find(r => (r.textContent || "").includes("GPT-6.3 Astra")).click()`)
    await waitFor(cdp, `document.querySelector(".mp-levels")?.textContent?.includes("GPT-6.3 Astra") && document.querySelector(".mp-use-btn")?.textContent?.trim() === "Use"`,
      "Astra marked with levels and Use button")
    const stillWaitingAfterAstra = await cdp.eval<boolean>(`Boolean(document.querySelector(".mp-popover")) && Boolean(document.querySelector('[data-quest="q-wants"] .mp-limit-trigger'))`)
    need(stillWaitingAfterAstra, "Clicking GPT-6.3 Astra at a limit must only mark it without ending the wait")
    await cdp.eval(`document.querySelector(".mp-use-btn").click()`)
    await waitFor(cdp, `!document.querySelector(".mp-popover")`, "Limit popover closed")
    await waitFor(cdp, `!document.querySelector('[data-quest="q-wants"] .mp-limit-trigger')`, "Choosing model ends the limit wait")

    const openDetails = async () => {
      await waitFor(cdp!, `document.querySelector(".gq-page")`, "quest page")
      // A finished quest keeps its details one fold deeper.
      await cdp!.eval(`document.querySelector(".gq-victory-shell > .gq-fold:not([open]) > summary")?.click()`)
      await waitFor(cdp!, `[...document.querySelectorAll(".gq-dev-details > summary")].some(x => x.offsetParent)`, "Developer details offered")
      await cdp!.eval(`(() => { const d = [...document.querySelectorAll(".gq-dev-details")].find(x => x.offsetParent); if (!d.open) d.querySelector("summary").click() })()`)
    }

    // --- C. Quest page: pre-plan (Leader shown), post-plan (Leader hidden, set & take back), finished (hidden) ---
    await cdp.eval(`location.hash = "w/w-forge/quest/q-pre"`)
    await waitFor(cdp, `document.querySelector('[data-quest="q-pre"]')`, "Pre-plan quest page mounted")
    await openDetails()
    await waitFor(cdp, `document.querySelector(".mp-quest-models")`, "Models for this quest present")
    const preClosed = await cdp.eval<boolean>(`!document.querySelector(".mp-quest-models").open`)
    need(preClosed, "Models for this quest must be closed at first")
    await cdp.eval(`document.querySelector(".mp-quest-models > summary").click()`)
    await waitFor(cdp, `document.querySelector('.mp-qm-row[data-tier="leader"]')`, "Pre-plan quest shows Leader row")

    // Switch to post-plan quest q-work -> Leader hidden, set Party to Gemini Helium, then take it back!
    await cdp.eval(`location.hash = "w/w-forge/quest/q-work"`)
    await waitFor(cdp, `document.querySelector('[data-quest="q-work"]')`, "Post-plan quest page mounted")
    await openDetails()
    await waitFor(cdp, `document.querySelector(".mp-quest-models")`, "Models for this quest present on q-work")
    await cdp.eval(`document.querySelector(".mp-quest-models > summary").click()`)
    await waitFor(cdp, `document.querySelector('.mp-qm-row[data-tier="party"]')`, "Party row open on q-work")
    const leaderHidden = await cdp.eval<boolean>(`!document.querySelector('.mp-qm-row[data-tier="leader"]')`)
    need(leaderHidden, "Post-plan quest must hide Leader")

    await cdp.eval(`document.querySelector('.mp-qm-row[data-tier="party"] .mp-trigger').click()`)
    await waitFor(cdp, `document.querySelector(".mp-popover")`, "Quest Party model selector open")
    await openMaker(cdp, "Google", "Gemini Helium")
    await cdp.eval(`[...document.querySelectorAll(".mp-popover .mp-row")].find(r => (r.textContent || "").includes("Gemini Helium")).click()`)
    await waitFor(cdp, `document.querySelector(".mp-levels")?.textContent?.includes("Gemini Helium")`, "Helium levels shown")
    await cdp.eval(`[...document.querySelectorAll(".mp-level-btn")].find(b => (b.textContent || "").includes("Medium")).click()`)
    await waitFor(cdp, `!document.querySelector(".mp-popover")`, "Quest Party selector closed")
    await waitFor(cdp, `document.querySelector('.mp-qm-row[data-tier="party"] .mp-qm-reset')?.textContent?.includes("As in the workspace")`,
      "Own Party model saved and As in the workspace button appeared")

    // Screenshot 2: Light mode desktop — Quest page with Models for this quest open (Party own choice + As in the workspace)!
    await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] })
    await Bun.sleep(120)
    if (writeShots) {
      await cdp.eval(`document.querySelector(".mp-quest-models").scrollIntoView({ block: "center" })`)
      await Bun.sleep(100)
      await cdp.shot(join(shotsDir, "model-places-quest-light.png"))
    }
    await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "dark" }] })

    // Take back Party's own model with "As in the workspace"
    await cdp.eval(`document.querySelector('.mp-qm-row[data-tier="party"] .mp-qm-reset').click()`)
    await waitFor(cdp, `!document.querySelector('.mp-qm-row[data-tier="party"] .mp-qm-reset') && document.querySelector('.mp-qm-row[data-tier="party"]').textContent.includes("From workspace")`,
      "As in the workspace cleared quest.own.party")

    // Finished quest q-done must NOT show Models for this quest
    await cdp.eval(`location.hash = "w/w-forge/quest/q-done"`)
    await waitFor(cdp, `document.querySelector('[data-quest="q-done"]')`, "Finished quest page mounted")
    await openDetails()
    await Bun.sleep(80)
    const doneHasModels = await cdp.eval<boolean>(`Boolean(document.querySelector(".mp-quest-models"))`)
    need(!doneHasModels, "Finished quest must not show Models for this quest")

    // --- D. Archived workspace chat head ---
    await cdp.eval(`location.hash = "w/w-arch/chat"`)
    await waitFor(cdp, `document.querySelector(".mp-head-static")?.textContent?.includes("Gemini Neon, high")`, "Archived workspace shows static model name")
    const archHasBtn = await cdp.eval<boolean>(`Boolean(document.querySelector(".mp-head-btn"))`)
    need(!archHasBtn, "Archived workspace must not show a clickable model button")

    // --- E. Multi-God Room as owner (desktop + 360px phone + 390px phone, dark & light) ---
    await cdp.eval(`location.hash = "r/${srv.roomId}"`)
    await waitFor(cdp, `document.querySelectorAll(".mp-head-btn").length === 2`, "Multi-God room shows 2 model buttons for owner")
    const roomBtnsText = await cdp.eval<string[]>(`[...document.querySelectorAll(".mp-head-btn")].map(b => b.textContent)`)
    need(roomBtnsText.some(t => t.includes("Forge:")) && roomBtnsText.some(t => t.includes("Lantern:")),
      `Multi-God room must label both Gods: ${JSON.stringify(roomBtnsText)}`)

    // Open Forge's selector in room -> verify "everywhere" notice, pick Claude Haiku 5.5 -> owner gets notice()!
    await cdp.eval(`document.querySelector('[aria-label^="Model of the God of Forge"]').click()`)
    await waitFor(cdp, `document.querySelector(".mp-popover")`, "Room Forge popover open")
    const roomWarn = await cdp.eval<boolean>(`document.querySelector(".mp-popover").textContent.includes("This changes the God of Forge everywhere, not only in this room.")`)
    need(roomWarn, "Room selector must state it changes the God everywhere")
    await openMaker(cdp, "Anthropic", "Claude Haiku 5.5")
    await cdp.eval(`[...document.querySelectorAll(".mp-popover .mp-row")].find(r => (r.textContent || "").includes("Claude Haiku 5.5")).click()`)
    await waitFor(cdp, `document.querySelector(".mp-levels")?.textContent?.includes("Claude Haiku 5.5")`, "Haiku levels shown")
    await cdp.eval(`[...document.querySelectorAll(".mp-level-btn")].find(b => (b.textContent || "").includes("Low")).click()`)
    await waitFor(cdp, `!document.querySelector(".mp-popover")`, "Room popover closed")
    await waitFor(cdp, `document.querySelector(".gt-notices")?.textContent?.includes("God of Forge thinks with Claude Haiku 5.5, low")`,
      "Room model change must show short notice() to owner")

    // --- F. Phone 360px & 390px (dark & light) with long model name (w-lantern and multi-God room) ---
    for (const width of [360, 390] as const) {
      await cdp.send("Emulation.setDeviceMetricsOverride", { width, height: 780, deviceScaleFactor: 3, mobile: true })
      for (const scheme of ["dark", "light"] as const) {
        await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: scheme }] })
        await cdp.eval(`location.hash = "w/w-lantern/chat"`)
        await waitFor(cdp, `document.querySelector(".mp-head-btn")?.textContent?.includes("extremely-long")`, `Lantern loaded at ${width}px ${scheme}`)
        await Bun.sleep(100)
        const check = await cdp.eval<{ barH: number; btnH: number; noHoriz: boolean; settingsInView: boolean; twoLines: boolean; nameWidth: number }>(`(() => {
          const bar = document.querySelector(".gchat-head");
          const btn = bar.querySelector(".mp-head-btn");
          const val = btn.querySelector(".mp-trigger-val");
          const tune = bar.querySelector('[aria-label^="Settings"]');
          const tuneRect = tune.getBoundingClientRect();
          return {
            barH: Math.round(bar.getBoundingClientRect().height),
            btnH: Math.round(btn.getBoundingClientRect().height),
            noHoriz: document.documentElement.scrollWidth <= window.innerWidth && bar.scrollWidth <= window.innerWidth,
            settingsInView: tuneRect.right <= window.innerWidth + 1 && tuneRect.left >= 0,
            twoLines: val.getBoundingClientRect().height <= 32,
            // The name of the workspace and the status stay readable beside the model.
            nameWidth: Math.round(bar.querySelector(".gchat-head-who").getBoundingClientRect().width),
          };
        })()`)
        need(check.barH <= 61, `Phone ${width}px ${scheme} head must not grow taller, saw ${check.barH}px`)
        need(check.btnH >= 44, `Phone ${width}px ${scheme} tap target must be >= 44px, saw ${check.btnH}px`)
        need(check.noHoriz, `Phone ${width}px ${scheme} must not overflow horizontally`)
        need(check.settingsInView, `Phone ${width}px ${scheme} right header button must not be pushed out`)
        need(check.twoLines, `Phone ${width}px ${scheme} long model name must end after two lines`)
        need(check.nameWidth >= 90, `Phone ${width}px ${scheme} name must keep 90px beside the model, saw ${check.nameWidth}px`)
      }
    }

    // Also test 360px phone dark: tap Lantern chat head -> opens bottom sheet -> change God model -> verify!
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 360, height: 780, deviceScaleFactor: 3, mobile: true })
    await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "dark" }] })
    await cdp.eval(`location.hash = "w/w-lantern/chat"`)
    await waitFor(cdp, `document.querySelector(".mp-head-btn")`, "Lantern head button at 360px")
    await cdp.eval(`document.querySelector(".mp-head-btn").click()`)
    await waitFor(cdp, `document.querySelector(".mp-sheet")`, "Phone 360px bottom sheet opened from chat head")

    // Screenshot 3: Phone 360px dark — chat head with long model name + bottom sheet opened!
    if (writeShots) {
      await Bun.sleep(150)
      await cdp.shot(join(shotsDir, "model-places-phone-dark.png"))
    }

    await cdp.eval(`[...document.querySelectorAll(".mp-sheet .mp-row")].find(r => r.textContent.includes("Gemini Neon")).click()`)
    await waitFor(cdp, `document.querySelector(".mp-levels")?.textContent?.includes("Gemini Neon")`, "Neon levels on 360px phone")
    await cdp.eval(`[...document.querySelectorAll(".mp-level-btn")].find(b => b.textContent.includes("High")).click()`)
    await waitFor(cdp, `!document.querySelector(".mp-sheet")`, "Phone sheet closed")
    await waitFor(cdp, `document.querySelector(".mp-head-btn")?.textContent?.includes("Gemini Neon, high")`, "Lantern God changed on 360px phone")

    // Check 360px multi-God room (no wrap, no overflow, bar-top does not grow taller than 44px phone icons)
    await cdp.eval(`location.hash = "r/${srv.roomId}"`)
    await waitFor(cdp, `document.querySelectorAll(".mp-head-btn").length === 2`, "360px multi-God room loaded")
    const roomPhone = await cdp.eval<{ barH: number; noHoriz: boolean; minBtnH: number; minBtnW: number }>(`(() => {
      const bar = document.querySelector(".gchat-head");
      const btns = [...bar.querySelectorAll(".mp-head-btn")].map(b => b.getBoundingClientRect());
      return {
        barH: Math.round(bar.getBoundingClientRect().height),
        noHoriz: document.documentElement.scrollWidth <= window.innerWidth && bar.scrollWidth <= window.innerWidth,
        minBtnH: Math.min(...btns.map(r => Math.round(r.height))),
        minBtnW: Math.min(...btns.map(r => Math.round(r.width))),
      };
    })()`)
    // Two Gods take one row of their own under the name.
    need(roomPhone.barH <= 106 && roomPhone.noHoriz && roomPhone.minBtnH >= 44 && roomPhone.minBtnW >= 140,
      `360px multi-God room layout failed: ${JSON.stringify(roomPhone)}`)

    // --- G. Guest in the room: ZERO model UI, ZERO empty space, ZERO /models requests! ---
    await cdp.send("Page.navigate", { url: "about:blank" })
    await Bun.sleep(100)
    await cdp.send("Network.clearBrowserCookies")
    const eq = srv.guestCookie.indexOf("=")
    const cookieName = srv.guestCookie.slice(0, eq)
    const cookieVal = srv.guestCookie.slice(eq + 1)
    await cdp.send("Network.setCookie", {
      name: cookieName,
      value: cookieVal,
      url: srv.baseUrl,
      httpOnly: true,
    })
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 2, mobile: false })
    await cdp.send("Page.navigate", { url: `${srv.baseUrl}/#r/${srv.roomId}` })
    await waitFor(cdp, `document.querySelector(".gchat-head h1")?.textContent?.includes("Hall of Lanterns")`, "Guest room mounted")
    await waitFor(cdp, `document.querySelector('[aria-label="All rooms"]')`, "Confirmed signed in as guest")
    await Bun.sleep(250)

    const guestCheck = await cdp.eval<{ hasModelsEl: boolean; hasBtn: boolean; hasModelText: boolean; modelFetches: number }>(`(() => {
      const head = document.querySelector(".gchat-head");
      const text = head.textContent || "";
      return {
        hasModelsEl: Boolean(document.querySelector(".mp-head-models, .mp-head-btn, .mp-head-static")),
        hasBtn: Boolean(document.querySelector(".mp-trigger")),
        hasModelText: /Gemini Neon|Claude Opus|Claude Haiku/i.test(text),
        modelFetches: (window.__modelFetches || []).length,
      };
    })()`)
    need(!guestCheck.hasModelsEl && !guestCheck.hasBtn && !guestCheck.hasModelText,
      `Guest must see nothing of model selectors: ${JSON.stringify(guestCheck)}`)
    need(guestCheck.modelFetches === 0,
      `Guest must make ZERO requests to /models, saw ${guestCheck.modelFetches}`)
  } finally {
    cdp?.close()
    try { chromeProc?.kill() } catch {}
    srv.cleanup()
    rmSync(chromeTmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
}

const writeShots = process.argv.includes("--shots")
await runBrowserChecks(writeShots)
console.log(`All model-places checks passed${writeShots ? " (with screenshots saved)" : ""}.`)
