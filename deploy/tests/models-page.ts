/**
 * Checks for the model selector (src/web/models.tsx, src/web/model-rail.ts, src/web/model-levels.tsx,
 * src/web/models.css) and workspace model settings (src/web/model-settings.tsx):
 * 1. Pure helpers: limit merging (server + settings.limits without level), day formatting,
 *    nextLevelFor, search across name/maker/id/family, grouping order, and unavailable reasons.
 * 2. Static audit: no "T3 Code" in UI words (models.tsx, model-rail.ts, model-levels.tsx,
 *    model-settings.tsx), no unsafe DOM injection, minimal settings.tsx touch.
 * 3. SSR rendering: ModelPick (opening In use / Favourites list, maker rail, levels column with
 *    role="radio" / aria-checked and default badge, "No levels for this model." when level-less,
 *    Details trigger, custom typed value, server notices, empty list fallback) and ModelSettings
 *    (ready sets, five tiers, reorderable allowed chips, example text, missing models notice,
 *    limit fallback).
 * 4. Real headless Chromium verification (when Playwright Chromium is installed):
 *    - Desktop 1440px & Phone 390px, dark & light themes
 *    - Single shared GET /models fetch for the whole page
 *    - Maker rail (maker-Acme, maker-Anthropic, maker-DeepSeek, maker-Google) and rail hidden while searching
 *    - Search, arrow keys (ArrowDown/ArrowUp on role="radio" levels) + Enter + Escape, focus return to button
 *    - Immediate model pick on value-holding pickers (staying open at .mp-levels; closing at once when level-less)
 *      and mark-then-confirm on "Allow another model"
 *    - Starring favourites, Details box (.mp-hist-box) with history line, numbers vs "Not enough tasks yet.",
 *      and servers ("on delta and gamma"), while rows themselves stay clean of servers and history line
 *    - Limited model warning (still selectable) and unavailable model under maker's Unavailable (disabled with reason)
 *    - Old typed value stays with "Typed by you"; "Another one" validation and entry
 *    - Ready set preview (from -> to and "stays the same"), Cancel and Use this set
 *    - Reordering, removing, adding allowed chips, blocking duplicates
 *    - Example text (direct on empty, asks before replacing when non-empty)
 *    - Missing models notice with Party pre-selected, optional Helpers and Angel checkboxes
 *    - Phone bottom sheet: >=56px rows, >=44px controls, >=16px inputs, no sideways scroll,
 *      background scroll lock, tap outside and back gesture close, recovery after failed refresh
 *    - Offline/empty list: typing still works everywhere
 *    - Optional --shots flag saves up to 3 PNGs under $HOME/ichor/shots/
 */
import { fakeTs } from "../fake-ts.ts"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { homedir, tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { ModelList } from "../../src/model-list.ts"
import { modelHistory } from "../../src/model-history.ts"
import { BALANCED, FLASH_ANGEL } from "../../src/model-sets.ts"
import type { Happened, Project, Quest, Settings, Task } from "../../src/types.ts"
import { ModelSettings } from "../../src/web/model-settings.tsx"
import { EarlierWords } from "../../src/web/settings/tabs/teach.tsx"
import {
  formatServers,
  formatUntil,
  groupModels,
  limitFor,
  limitNotice,
  matchesSearch,
  mergeModels,
  ModelPick,
  nextLevelFor,
  unavailableWhy,
  type CatalogModel,
  type ModelsHook,
} from "../../src/web/models.tsx"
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
const DAY = 86_400_000

const sampleList: ModelList = {
  at: NOW - 120_000,
  servers: [
    { id: "gamma", at: NOW - 120_000, ok: true, more: 4 },
    { id: "delta", at: NOW - 120_000, ok: true, more: 0 },
    { id: "epsilon", at: NOW - 120_000, ok: false, more: 0, why: "Server did not answer" },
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
      key: "claudeAgent/claude-fable-5-2",
      name: "Claude Fable 5.2",
      maker: "Anthropic",
      levels: ["low", "medium", "high", "max"],
      level: "high",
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
      servers: [
        { id: "delta", can: true, until: NOW + 2 * HOUR },
        { id: "gamma", can: false, why: "Not signed in" },
      ],
      star: false,
    },
    {
      key: "opencode/cliproxy/opencode-go/deepseek-v4.1-flash",
      name: "DeepSeek V4.1 Flash",
      maker: "DeepSeek",
      levels: [],
      servers: [{ id: "gamma", can: true }],
      star: false,
    },
    {
      key: "broken/unsigned-model",
      name: "Unsigned Model",
      maker: "Acme",
      levels: ["low", "high"],
      servers: [{ id: "gamma", can: false, why: "Not signed in" }],
      star: false,
    },
  ],
}

// --- 1. Pure helper checks ---
{
  const settings: Settings = {
    id: "main",
    rent: { on: false, most: 0, day_usd: 0, month_usd: 0, cpu: 2, memory_gb: 4, disk_gb: 40, idle_min: 30, delete_days: 7 },
    // Limit saved WITH level (:high), must match base key without level.
    limits: [
      { model: "claudeAgent/claude-sonnet-5-6:high", until: NOW + 90 * 60_000 },
      { model: "claudeAgent/claude-haiku-5-5:low", until: NOW - 60_000 }, // expired -> ignored
    ],
    stars: ["antigravity/gemini-4-neon"],
  }

  const merged = mergeModels(sampleList, settings, NOW)
  const sonnet = merged.models.find(m => m.key === "claudeAgent/claude-sonnet-5-6")!
  const haiku = merged.models.find(m => m.key === "claudeAgent/claude-haiku-5-5")!
  const astra = merged.models.find(m => m.key === "codex/gpt-6.3-astra")!
  const opus = merged.models.find(m => m.key === "claudeAgent/claude-opus-5-6")!
  const neon = merged.models.find(m => m.key === "antigravity/gemini-4-neon")!

  need(sonnet.limit?.until === NOW + 90 * 60_000, "settings.limits must apply without level")
  need(!haiku.limit, "expired limit must be ignored")
  need(astra.limit?.until === NOW + 2 * HOUR, "server limit on sole runnable server must apply")
  need(!opus.star && neon.star, "settings.stars must override server defaults")

  // Partial server limit (only one of two runnable servers is limited).
  const partial = limitFor(
    "antigravity/gemini-4-neon",
    [{ id: "gamma", can: true, until: NOW + HOUR }, { id: "delta", can: true }],
    undefined,
    NOW,
  )
  need(!partial?.until && partial?.partial?.length === 1, "partial server limit must stay partial")
  const partialText = limitNotice(partial, NOW)
  need(partialText?.includes("At its limit on gamma until"), `unexpected partial text: ${partialText}`)

  // formatUntil same day vs tomorrow vs 3 days out.
  const sameDay = formatUntil(NOW + HOUR, NOW)
  const nextDay = formatUntil(NOW + DAY + HOUR, NOW)
  const laterDay = formatUntil(NOW + 3 * DAY + HOUR, NOW)
  need(sameDay.startsWith("At its limit until ") && !sameDay.includes("tomorrow"), `sameDay wrong: ${sameDay}`)
  need(nextDay.includes("tomorrow"), `nextDay should mention tomorrow: ${nextDay}`)
  need(laterDay.includes(",") && !laterDay.includes("tomorrow"), `laterDay should include weekday/date: ${laterDay}`)

  // nextLevelFor: keeps level if supported, else default, else undefined when no levels.
  need(nextLevelFor(neon, "medium") === "medium", "neon keeps supported medium level")
  need(nextLevelFor(neon, "max") === "high", "neon falls back to default high when max unsupported")
  const plain = merged.models.find(m => m.key === "opencode/cliproxy/opencode-go/deepseek-v4.1-flash")!
  need(nextLevelFor(plain, "high") === undefined, "level-less model returns undefined")

  // formatServers and unavailableWhy.
  need(formatServers(neon.servers) === "on gamma and delta", `formatServers wrong: ${formatServers(neon.servers)}`)
  const broken = merged.models.find(m => m.key === "broken/unsigned-model")!
  need(unavailableWhy(broken.servers) === "Not signed in", `unavailableWhy wrong: ${unavailableWhy(broken.servers)}`)

  // Search matches name, maker, id and family.
  need(matchesSearch(neon, "Gemini Neon"), "search by name")
  need(matchesSearch(neon, "google"), "search by maker")
  need(matchesSearch(neon, "gemini-4-neon"), "search by id")
  need(matchesSearch(neon, "gemini-neon"), "search by family")
  need(matchesSearch(astra, "openai astra"), "multi-token search")
  need(!matchesSearch(neon, "anthropic"), "non-matching search")

  // Grouping order: In use -> Favourites -> Makers alphabetically -> Unavailable.
  const groups = groupModels(merged.models, "", ["claudeAgent/claude-opus-5-6:medium"])
  const titles = groups.map(g => g.title)
  need(titles[0] === "In use" && groups[0]!.items[0]!.key === "claudeAgent/claude-opus-5-6", `first group wrong: ${titles}`)
  need(titles[1] === "Favourites" && groups[1]!.items[0]!.key === "antigravity/gemini-4-neon", `second group wrong: ${titles}`)
  need(titles.at(-1) === "Unavailable" && groups.at(-1)!.unavailable === true, `last group must be Unavailable: ${titles}`)
  need(groups.at(-1)!.items.some(m => m.key === "broken/unsigned-model"), "unavailable model must be in Unavailable group")
}

// --- 2. Static audit ---
{
  const modelsSrc = readFileSync(join(REPO, "src/web/models.tsx"), "utf8")
  const railSrc = readFileSync(join(REPO, "src/web/model-rail.ts"), "utf8")
  const levelsSrc = readFileSync(join(REPO, "src/web/model-levels.tsx"), "utf8")
  const settingsSrc = readFileSync(join(REPO, "src/web/model-settings.tsx"), "utf8")
  const wsSettingsSrc = readFileSync(join(REPO, "src/web/settings/tabs/models.tsx"), "utf8")
  for (const [name, src] of [
    ["models.tsx", modelsSrc],
    ["model-rail.ts", railSrc],
    ["model-levels.tsx", levelsSrc],
    ["model-settings.tsx", settingsSrc],
  ] as const) {
    need(!/\bT3 Code\b/i.test(src), `${name} must never mention T3 Code`)
    need(!src.includes("dangerouslySetInnerHTML"), `${name} must not use dangerouslySetInnerHTML`)
    need(!/\binnerHTML\b|\bDOMParser\b/.test(src), `${name} must not inject raw HTML`)
  }
  need(wsSettingsSrc.includes("<ModelSettings p={p} />"), "settings/tabs/models.tsx must mount <ModelSettings p={p} />")
  need(!wsSettingsSrc.includes('<datalist id="models">'), "The old datalist must be gone")
  need(!wsSettingsSrc.includes("function Models("), "The old Models function must be gone")
}

// --- 3. SSR rendering checks ---
{
  const merged = mergeModels(sampleList, undefined, NOW)
  const mockCatalog: ModelsHook = {
    list: sampleList,
    models: merged.models,
    servers: merged.servers,
    at: merged.at,
    loading: false,
    refreshing: false,
    error: "",
    refresh: async () => {},
  }

  // Build 11 finished tasks for Gemini Neon (9 first-try, 4 min median) -> enough history!
  const histQuests: Quest[] = []
  const histTasks: Task[] = []
  for (let i = 1; i <= 11; i++) {
    const qid = `hq-${i}`
    const t0 = NOW - (20 - i) * 600_000
    const evs: Happened[] = i <= 9
      ? [{ at: t0, what: "begun", n: 1, model: "antigravity/gemini-4-neon:high" }, { at: t0 + 4 * 60_000, what: "done", n: 1 }]
      : [
          { at: t0, what: "begun", n: 1, model: "antigravity/gemini-4-neon:high" },
          { at: t0 + 2 * 60_000, what: "again", n: 1, cause: "fault", why: "failed" },
          { at: t0 + 2 * 60_000, what: "begun", n: 1, model: "antigravity/gemini-4-neon:high" },
          { at: t0 + 5 * 60_000, what: "done", n: 1 },
        ]
    histQuests.push({ id: qid, n: i, project: "p1", title: `Q${i}`, goal: "g", state: "delivered", round: 1, at: t0, ended: t0 + 5 * 60_000, events: evs })
    histTasks.push({ id: `ht-${i}`, quest: qid, n: 1, title: "Build", brief: "b", role: "builder", after: [], state: "done", tries: i <= 9 ? 1 : 2 })
  }
  const histStats = modelHistory(histQuests, histTasks, "p1")

  const pickHtml = renderToStaticMarkup(createElement(ModelPick, {
    value: "antigravity/gemini-4-neon:high",
    onPick: () => {},
    label: "Model of the Party",
    tier: "party",
    project: "p1",
    first: ["claudeAgent/claude-opus-5-6:medium"],
    catalog: mockCatalog,
    history: histStats,
    defaultOpen: true,
  }))
  need(pickHtml.includes("Gemini Neon, high"), "trigger must show Gemini Neon, high")
  need(pickHtml.includes('role="combobox"') && pickHtml.includes('role="listbox"'), "must render combobox and listbox roles")
  need(pickHtml.includes("In use"), "opening list must render In use group")
  need(pickHtml.includes("mp-rail") && pickHtml.includes('data-rail="maker-Google"') && pickHtml.includes('data-rail="maker-Anthropic"') && pickHtml.includes('data-rail="maker-Acme"'),
    "opening view must render maker rail buttons")
  need(!pickHtml.includes("Unsigned Model"), "opening list must not show unavailable maker models before opening their maker")
  need(pickHtml.includes('aria-label="Details for Gemini Neon"'), "rows must render Details button")
  need(!pickHtml.includes("on gamma and delta") && !pickHtml.includes("In this workspace 9 of 11"),
    "rows must not show servers or history line before Details is opened")
  need(pickHtml.includes("How hard it thinks") && pickHtml.includes("Very high") && pickHtml.includes("default")
    && pickHtml.includes('role="radio"') && pickHtml.includes('aria-checked="true"'),
    "must render model's thinking levels as role=radio with aria-checked and default marked")
  need(pickHtml.includes("Server epsilon did not answer"), "must report server that did not answer")
  need(pickHtml.includes("gamma left out 4 more models"), "must report left-out models plainly")
  need(pickHtml.includes("Read the list again"), "must render Read the list again button")
  need(!pickHtml.includes("T3 Code"), "rendered HTML must never mention T3 Code")

  // Model without levels must show "No levels for this model.", never "How hard it thinks"; opening list shows In use & Favourites.
  const noLvlHtml = renderToStaticMarkup(createElement(ModelPick, {
    value: "opencode/cliproxy/opencode-go/deepseek-v4.1-flash",
    onPick: () => {},
    label: "Model of the Helpers",
    catalog: mockCatalog,
    history: {},
    defaultOpen: true,
  }))
  need(noLvlHtml.includes("No levels for this model.") && !noLvlHtml.includes("How hard it thinks"),
    "model without levels must show 'No levels for this model.' and never 'How hard it thinks'")
  need(noLvlHtml.includes("In use") && noLvlHtml.includes("Favourites"),
    "opening list must show In use and Favourites")

  // Old typed value not in list shows as-is with "Typed by you".
  const typedHtml = renderToStaticMarkup(createElement(ModelPick, {
    value: "legacy/old-typed-model:fast",
    onPick: () => {},
    label: "Model of the Party",
    catalog: mockCatalog,
    history: {},
    defaultOpen: true,
  }))
  need(typedHtml.includes("legacy/old-typed-model:fast") && typedHtml.includes("Typed by you"), "old typed value must show as-is with Typed by you")

  // Empty list / error still renders "Another one" manual input.
  const emptyCatalog: ModelsHook = { list: undefined, models: [], servers: [], at: 0, loading: false, refreshing: false, error: "Could not read the model list.", refresh: async () => {} }
  const emptyPickHtml = renderToStaticMarkup(createElement(ModelPick, {
    value: "custom/offline:low",
    onPick: () => {},
    label: "Model of the God",
    catalog: emptyCatalog,
    history: {},
    defaultOpen: true,
  }))
  need(emptyPickHtml.includes("Could not read the model list.") && emptyPickHtml.includes('placeholder="provider/model:level"'), "empty/error catalog must allow typing")

  // ModelSettings SSR check.
  const proj: Project = {
    id: "p1",
    name: "Forge",
    url: "https://example.invalid/forge.git",
    branch: "main",
    rule: "any",
    servers: [],
    push: "ask",
    models: { ...BALANCED },
    allowed: { party: ["claudeAgent/claude-sonnet-5-6:medium", "claudeAgent/claude-haiku-5-5:low"] },
    routing: "Gemini Neon builds pages and reviews.",
    fallback: "ask",
  }
  const msHtml = renderToStaticMarkup(createElement(ModelSettings, { p: proj, catalog: mockCatalog, history: histStats }))
  need(["The God", "The Leader", "The party", "The Angel", "The helpers"].every(n => msHtml.includes(`<h3>${n}</h3>`)), "ModelSettings must name all five roles")
  need(msHtml.includes("Balanced") && msHtml.includes("Best") && msHtml.includes("Saving"), "ModelSettings must show 3 ready sets")
  need(msHtml.includes("Move Claude Sonnet 5.6, medium earlier") && msHtml.includes("Move Claude Sonnet 5.6, medium later"), "ModelSettings must include reorder buttons on allowed chips")
  need(msHtml.includes("When a model has reached its limit"), "ModelSettings must keep fallback select")

  const wordsHtml = renderToStaticMarkup(createElement(EarlierWords, { p: proj, catalog: mockCatalog }))
  need(wordsHtml.includes("Your earlier words"), "Teach tab must show Your earlier words")
  need(wordsHtml.includes("Your text names Gemini Neon, which is not allowed yet."), "Teach tab must detect missing model from routing text")
}

// --- 4. Live headless Chromium verification ---

class CDP {
  private ws: WebSocket
  private nextId = 1
  private pending = new Map<number, { ok: (v: any) => void; fail: (e: Error) => void }>()
  constructor(wsUrl: string) {
    this.ws = new WebSocket(wsUrl)
    this.ws.onmessage = ev => {
      const msg = JSON.parse(String(ev.data))
      if (msg.id && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id)!
        this.pending.delete(msg.id)
        if (msg.error) p.fail(new Error(`${msg.error.code}: ${msg.error.message}`))
        else p.ok(msg.result)
      }
    }
  }
  async ready() {
    if (this.ws.readyState === 1) return
    await new Promise<void>((ok, fail) => {
      this.ws.onopen = () => ok()
      this.ws.onerror = () => fail(new Error("CDP WS error"))
    })
  }
  send(method: string, params: Record<string, unknown> = {}): Promise<any> {
    const id = this.nextId++
    return new Promise((ok, fail) => {
      this.pending.set(id, { ok, fail })
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }
  async eval<T = any>(expression: string): Promise<T> {
    const res = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })
    if (res.exceptionDetails) {
      throw new Error(`Eval error: ${res.exceptionDetails.text} ${res.exceptionDetails.exception?.description ?? ""}`)
    }
    return res.result?.value as T
  }
  async key(key: string, code = key, text?: string) {
    const vk: Record<string, number> = { Enter: 13, Escape: 27, Backspace: 8, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Tab: 9, " ": 32 }
    const windowsVirtualKeyCode = vk[key]
    const extra = { ...(windowsVirtualKeyCode ? { windowsVirtualKeyCode, nativeVirtualKeyCode: windowsVirtualKeyCode } : {}), ...(key === "Enter" ? { text: "\r" } : text ? { text } : {}) }
    await this.send("Input.dispatchKeyEvent", { type: "keyDown", key, code, ...extra })
    await this.send("Input.dispatchKeyEvent", { type: "keyUp", key, code, ...(windowsVirtualKeyCode ? { windowsVirtualKeyCode, nativeVirtualKeyCode: windowsVirtualKeyCode } : {}) })
  }
  async type(text: string) {
    for (const ch of text) {
      await this.send("Input.dispatchKeyEvent", { type: "keyDown", key: ch, text: ch })
      await this.send("Input.dispatchKeyEvent", { type: "keyUp", key: ch })
    }
  }
  async shot(file: string) {
    const { data } = await this.send("Page.captureScreenshot", { format: "png" })
    writeFileSync(file, Buffer.from(data, "base64"))
  }
  close() { this.ws.close() }
}

async function waitFor(cdp: CDP, expr: string, what: string, timeoutMs = 8_000) {
  const end = Date.now() + timeoutMs
  while (Date.now() < end) {
    if (await cdp.eval<boolean>(`Boolean(${expr})`)) return
    await Bun.sleep(60)
  }
  throw new Error(`Timed out waiting for: ${what}`)
}

async function checkProviderLogos(cdp: CDP) {
  await waitFor(cdp, `(() => {
    const logos = [...document.querySelectorAll(".mp-panel .mp-logo, .mp-trigger .mp-logo")];
    return logos.length && logos.every(img => img.complete && img.naturalWidth > 0);
  })()`, "the local provider logos decode")
  const ok = await cdp.eval<boolean>(`(() => {
    const rail = document.querySelector(".mp-panel .mp-rail");
    const makers = ["Anthropic", "Google", "OpenAI", "DeepSeek", "Z.ai"];
    const marks = makers.map(m => rail.querySelector('[data-rail="maker-' + m + '"] img')?.src);
    return marks.every(src => src?.startsWith("data:image/svg+xml,")) && new Set(marks).size === makers.length
      && rail.querySelector('[data-rail="maker-Acme"] .mp-mark')?.textContent === "Ac"
      && !!document.querySelector(".mp-trigger .mp-logo") && !!document.querySelector(".mp-row .mp-logo")
      && [...document.querySelectorAll(".mp-logo")].every(img => img.width === 20 && img.height === 20 && img.alt === "");
  })()`)
  need(ok, "Maker artwork must be distinct, local, decorative and equally sized, with initials for unknown makers")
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

async function startIchor(opts: { seedCatalog: boolean }) {
  const tmp = mkdtempSync(join(tmpdir(), "ichor-models-browser-"))
  const ichorHome = join(tmp, "ichor")
  mkdirSync(ichorHome, { recursive: true })

  const ts = fakeTs()
  const putDoc = { run: (kind: string, id: string, json: string) => ts.seed(kind, { ...JSON.parse(json), id }) }

  const now = Date.now()
  putDoc.run("server", "gamma", JSON.stringify({ id: "gamma", ssh: null, on: true }))
  putDoc.run("server", "delta", JSON.stringify({ id: "delta", ssh: "delta", on: true }))
  putDoc.run("server", "epsilon", JSON.stringify({ id: "epsilon", ssh: "epsilon", on: true }))

  putDoc.run("settings", "main", JSON.stringify({
    id: "main",
    rent: { on: false, most: 0, day_usd: 0, month_usd: 0, cpu: 2, memory_gb: 4, disk_gb: 40, idle_min: 30, delete_days: 7 },
    limits: [{ model: "claudeAgent/claude-sonnet-5-6:high", until: now + 2 * HOUR }],
  }))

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
      party: "legacy/old-typed-model:fast",
      judge: FLASH_ANGEL,
      helper: "claudeAgent/claude-haiku-5-5:low",
    },
    allowed: {
      party: ["claudeAgent/claude-opus-5-6:medium", "claudeAgent/claude-haiku-5-5:low"],
    },
    routing: "",
    fallback: "ask",
  }))

  // 11 finished tasks for Gemini Neon (9 first-try, 4 min median) and 2 for Opus (not enough).
  for (let i = 1; i <= 11; i++) {
    const qid = `q-n-${i}`
    const t0 = now - (30 - i) * 600_000
    const events: Happened[] = i <= 9
      ? [{ at: t0, what: "begun", n: 1, model: "antigravity/gemini-4-neon:high" }, { at: t0 + 4 * 60_000, what: "done", n: 1 }]
      : [
          { at: t0, what: "begun", n: 1, model: "antigravity/gemini-4-neon:high" },
          { at: t0 + 2 * 60_000, what: "again", n: 1, cause: "fault", why: "failed" },
          { at: t0 + 2 * 60_000, what: "begun", n: 1, model: "antigravity/gemini-4-neon:high" },
          { at: t0 + 5 * 60_000, what: "done", n: 1 },
        ]
    putDoc.run("quest", qid, JSON.stringify({ id: qid, n: i, project: "w-forge", title: `Neon task ${i}`, goal: "g", state: "delivered", round: 1, at: t0, ended: t0 + 5 * 60_000, events }))
    putDoc.run("task", `t-n-${i}`, JSON.stringify({ id: `t-n-${i}`, quest: qid, n: 1, title: "Build", brief: "b", role: "builder", after: [], state: "done", tries: i <= 9 ? 1 : 2 }))
  }
  for (let i = 1; i <= 2; i++) {
    const qid = `q-o-${i}`
    const t0 = now - (10 - i) * 600_000
    putDoc.run("quest", qid, JSON.stringify({
      id: qid, n: 20 + i, project: "w-forge", title: `Opus task ${i}`, goal: "g", state: "delivered", round: 1, at: t0, ended: t0 + 6 * 60_000,
      events: [{ at: t0, what: "begun", n: 1, model: "claudeAgent/claude-opus-5-6:high" }, { at: t0 + 6 * 60_000, what: "done", n: 1 }],
    }))
    putDoc.run("task", `t-o-${i}`, JSON.stringify({ id: `t-o-${i}`, quest: qid, n: 1, title: "Build", brief: "b", role: "builder", after: [], state: "done", tries: 1 }))
  }

  if (opts.seedCatalog) {
    const cache = {
      v: 1,
      servers: [
        {
          id: "gamma",
          at: now - 120_000,
          ok: true,
          more: 4,
          goodAt: now - 120_000,
          providers: [
            {
              id: "claudeAgent",
              driver: "claudeAgent",
              canRun: true,
              more: 0,
              models: [
                { id: "claude-opus-5-6", key: "claudeAgent/claude-opus-5-6", name: "Claude Opus 5.6", maker: "Anthropic", optionId: "effort", levels: ["low", "medium", "high", "max"], level: "medium", favorite: true },
                { id: "claude-sonnet-5-6", key: "claudeAgent/claude-sonnet-5-6", name: "Claude Sonnet 5.6", maker: "Anthropic", optionId: "effort", levels: ["low", "medium", "high", "max"], level: "medium", favorite: false },
                { id: "claude-fable-5-2", key: "claudeAgent/claude-fable-5-2", name: "Claude Fable 5.2", maker: "Anthropic", optionId: "effort", levels: ["low", "medium", "high", "max"], level: "high", favorite: false },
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
            {
              id: "opencode",
              driver: "opencode",
              canRun: true,
              more: 4,
              models: [
                { id: "zai-coding-plan/glm-5.4", key: "opencode/zai-coding-plan/glm-5.4", name: "GLM-5.4", maker: "Z.ai", optionId: "variant", levels: ["none", "low", "high", "max"], level: "high", favorite: false },
                { id: "cliproxy/opencode-go/deepseek-v4.1-flash", key: "opencode/cliproxy/opencode-go/deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", maker: "DeepSeek", levels: [], favorite: false },
              ],
            },
            {
              id: "broken",
              driver: "broken",
              canRun: false,
              why: "Not signed in",
              more: 0,
              models: [
                { id: "unsigned-model", key: "broken/unsigned-model", name: "Unsigned Model", maker: "Acme", levels: ["low", "high"], favorite: false },
              ],
            },
          ],
        },
        {
          id: "delta",
          at: now - 120_000,
          ok: true,
          more: 0,
          goodAt: now - 120_000,
          providers: [
            {
              id: "claudeAgent",
              driver: "claudeAgent",
              canRun: true,
              more: 0,
              models: [
                { id: "claude-opus-5-6", key: "claudeAgent/claude-opus-5-6", name: "Claude Opus 5.6", maker: "Anthropic", optionId: "effort", levels: ["low", "medium", "high", "max"], level: "medium", favorite: true },
              ],
            },
            {
              id: "antigravity",
              driver: "antigravity",
              canRun: true,
              more: 0,
              models: [
                { id: "gemini-4-neon", key: "antigravity/gemini-4-neon", name: "Gemini Neon", maker: "Google", optionId: "thought_level", levels: ["low", "medium", "high", "xhigh"], level: "high", favorite: true },
              ],
            },
            {
              id: "codex",
              driver: "codex",
              canRun: true,
              more: 0,
              models: [
                { id: "gpt-6.3-astra", key: "codex/gpt-6.3-astra", name: "GPT-6.3 Astra", maker: "OpenAI", optionId: "reasoningEffort", levels: ["low", "medium", "high", "xhigh"], level: "high", favorite: false, until: now + 3 * HOUR },
              ],
            },
          ],
        },
        {
          id: "epsilon",
          at: now - 120_000,
          ok: false,
          more: 0,
          why: "Server did not answer",
          providers: [],
        },
      ],
    }
    writeFileSync(join(ichorHome, "models.json"), JSON.stringify(cache), { mode: 0o600 })
  }

  const port = await freePort()
  const baseUrl = `http://127.0.0.1:${port}`
  const proc = Bun.spawn([process.execPath, "src/main.ts"], {
    cwd: REPO,
    env: {
      PATH: process.env.PATH!,
      HOME: tmp,
      ICHOR_HOME: ichorHome,
      ICHOR_EMPTY: "1",
      ICHOR_PORT: String(port),
      ICHOR_HOST: "127.0.0.1",
      ...ts.env,
    },
    stdout: "pipe",
    stderr: "pipe",
  })

  let healthy = false
  for (let i = 0; i < 600; i++) {
    try {
      const r = await fetch(`${baseUrl}/health`)
      if (r.ok) { healthy = true; break }
    } catch {}
    await Bun.sleep(100)
  }
  need(healthy, "Ichor did not become healthy")
  const key = readFileSync(join(ichorHome, "key"), "utf8").trim()
  return {
    baseUrl,
    key,
    cleanup() {
      try { proc.kill() } catch {}
      ts.close()
      rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    },
  }
}

async function runBrowserChecks(writeShots: boolean) {
  const chromeBin = findChromium()
  if (!chromeBin) {
    need(process.env.ICHOR_BROWSER !== "1", "ICHOR_BROWSER=1 asks for the browser step, but no Chromium was found.")
    console.log("Chromium not installed; browser step skipped.")
    return
  }
  const shotsDir = join(process.env.HOME || homedir(), "ichor", "shots")
  if (writeShots) mkdirSync(shotsDir, { recursive: true })

  const srv = await startIchor({ seedCatalog: true })
  const emptySrv = await startIchor({ seedCatalog: false })
  const chromeTmp = mkdtempSync(join(tmpdir(), "ichor-models-chrome-"))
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
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 2, mobile: false })
    await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "dark" }] })

    // Instrument fetch before page scripts run so we can verify ONE shared GET /models request!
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

    // Sign in and open Forge workspace settings.
    await cdp.send("Page.navigate", { url: `${srv.baseUrl}/open/${srv.key}` })
    await waitFor(cdp, `document.querySelector(".app")`, "app mount")
    await cdp.eval(`location.hash = "w/w-forge/setup/models"`)
    await waitFor(cdp, `document.querySelector(".ms-section") && document.querySelectorAll(".mp-trigger").length >= 5`, "ModelSettings mounted")
    await waitFor(cdp, `document.querySelector(".ms-set-btn") && !document.querySelector(".ms-set-btn").disabled && document.querySelector(".mp-trigger")?.textContent?.includes("Claude Opus 5.6") && document.querySelector('[aria-label^="Model of the Party"]')?.textContent?.includes("Typed by you")`, "model list loaded")

    // Verify single shared GET /models fetch despite 10 ModelPick components!
    const fetches = await cdp.eval<{ url: string; method: string }[]>(`window.__modelFetches`)
    need(fetches.filter(f => f.url.endsWith("/models") && f.method === "GET").length === 1, `Expected 1 shared GET /models, saw ${JSON.stringify(fetches)}`)

    // Verify no "T3 Code" anywhere on the page.
    const hasT3 = await cdp.eval<boolean>(`/t3 code/i.test(document.body.innerText)`)
    need(!hasT3, "Settings page must not contain T3 Code")

    // Verify old typed value stays on Party trigger with "Typed by you".
    const partyText = await cdp.eval<string>(`document.querySelector('[aria-label^="Model of the Party"]')?.textContent || ""`)
    need(partyText.includes("legacy/old-typed-model:fast") && partyText.includes("Typed by you"), `Party trigger missing old typed value: ${partyText}`)

    // Open Party picker, close with Escape -> focus returns to trigger, old value stays.
    await cdp.eval(`document.querySelector('[aria-label^="Model of the Party"]').focus(); document.querySelector('[aria-label^="Model of the Party"]').click()`)
    await waitFor(cdp, `document.querySelector(".mp-popover")`, "Party popover open")
    const typedBanner = await cdp.eval<boolean>(`document.querySelector(".mp-typed-current")?.textContent?.includes("legacy/old-typed-model:fast")`)
    need(typedBanner, "Open picker must show current old typed value with Typed by you")
    await cdp.key("Escape", "Escape")
    await waitFor(cdp, `!document.querySelector(".mp-popover")`, "Party popover closed on Escape")
    const focusReturned = await cdp.eval<boolean>(`document.activeElement?.getAttribute("aria-label")?.startsWith("Model of the Party")`)
    need(focusReturned, "Focus must return to trigger button on Escape")

    // A low window: placed before it is mounted, inside the window, with rows one can see.
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 420, deviceScaleFactor: 2, mobile: false })
    await cdp.eval(`(() => {
      const btn = document.querySelector('[aria-label^="Model of the God"]');
      btn.scrollIntoView({ block: "center" });
      window.__firstStyle = null;
      const seen = new MutationObserver(records => {
        for (const node of records.flatMap(r => [...r.addedNodes])) {
          const panel = node instanceof Element && (node.matches(".mp-popover") ? node : node.querySelector(".mp-popover"));
          if (!panel) continue;
          window.__firstStyle = { top: panel.style.top, bottom: panel.style.bottom, left: panel.style.left, width: panel.style.width };
          seen.disconnect();
          return;
        }
      });
      seen.observe(document.body, { childList: true, subtree: true });
      btn.click();
    })()`)
    await waitFor(cdp, `document.querySelector(".mp-popover") && window.__firstStyle`, "God popover open in a low window")
    await Bun.sleep(200) // the opening animation moves the panel a few pixels
    const low = await cdp.eval<{ first: { top: string; bottom: string; left: string; width: string }; top: number; bottom: number; left: number; right: number; vw: number; vh: number; rows: number }>(`(() => {
      const panel = document.querySelector(".mp-popover");
      const r = panel.getBoundingClientRect();
      const body = panel.querySelector(".mp-body").getBoundingClientRect();
      const rows = [...panel.querySelectorAll(".mp-row")].filter(row => {
        const b = row.getBoundingClientRect();
        return b.top >= body.top && b.bottom <= body.bottom;
      }).length;
      return { first: window.__firstStyle, top: r.top, bottom: r.bottom, left: r.left, right: r.right, vw: window.innerWidth, vh: window.innerHeight, rows };
    })()`)
    need((low.first.top || low.first.bottom) && low.first.left && low.first.width, `Low window: panel must be placed when first inserted, saw ${JSON.stringify(low)}`)
    need(low.top >= 0 && low.left >= 0 && low.right <= low.vw && low.bottom <= low.vh, `Low window: panel must stay inside the window, saw ${JSON.stringify(low)}`)
    need(low.rows >= 2, `Low window: at least two whole rows must be visible, saw ${JSON.stringify(low)}`)
    await cdp.key("Escape", "Escape")
    await waitFor(cdp, `!document.querySelector(".mp-popover")`, "low window popover closed on Escape")
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 2, mobile: false })

    // Open God picker, verify popover stays inside viewport, opening groups + rail, Details, maker rail, star, search & levels.
    await cdp.eval(`document.querySelector('[aria-label^="Model of the God"]').click()`)
    await waitFor(cdp, `document.querySelector(".mp-popover")`, "God popover open")
    const boundsOk = await cdp.eval<boolean>(`(() => { const r = document.querySelector(".mp-popover").getBoundingClientRect(); return r.left >= 0 && r.top >= 0 && r.right <= window.innerWidth && r.bottom <= window.innerHeight })()`)
    need(boundsOk, "Desktop popover must stay inside window")

    // On opening: only In use and Favourites appear, rail is present, server notes show, rows stay clean of servers & history line.
    const openingChecks = await cdp.eval<{ hasRail: boolean; hasInUse: boolean; hasFavs: boolean; hasMakerRows: boolean; rowHasServers: boolean; rowHasHistLine: boolean; epsDown: boolean; gammaMore: boolean }>(`(() => {
      const panel = document.querySelector(".mp-popover");
      const text = panel.textContent || "";
      const rowText = [...panel.querySelectorAll(".mp-row")].map(r => r.textContent || "").join(" ");
      return {
        hasRail: Boolean(panel.querySelector(".mp-rail")),
        hasInUse: text.includes("In use"),
        hasFavs: text.includes("Favourites"),
        hasMakerRows: rowText.includes("Unsigned Model") || rowText.includes("Claude Sonnet 5.6"),
        rowHasServers: rowText.includes("on delta and gamma") || rowText.includes("on gamma and delta"),
        rowHasHistLine: rowText.includes("In this workspace 9 of 11"),
        epsDown: text.includes("Server epsilon did not answer"),
        gammaMore: text.includes("gamma left out 4 more models"),
      };
    })()`)
    need(openingChecks.hasRail, "Opening picker must show maker rail .mp-rail")
    await checkProviderLogos(cdp)
    need(openingChecks.hasInUse && openingChecks.hasFavs && !openingChecks.hasMakerRows,
      `Opening list must show only In use and Favourites, saw ${JSON.stringify(openingChecks)}`)
    need(!openingChecks.rowHasServers && !openingChecks.rowHasHistLine,
      "Rows must not show servers or history line")
    need(openingChecks.epsDown, "Down server epsilon must be named plainly")
    need(openingChecks.gammaMore, "Left-out models on gamma must be named plainly")

    // Click Details on Gemini Neon -> shows history line, numbers, and servers; Details on Claude Opus 5.6 -> "Not enough tasks yet." and servers.
    await cdp.eval(`document.querySelector('[aria-label="Details for Gemini Neon"]').click()`)
    await waitFor(cdp, `document.querySelector(".mp-hist-box")?.textContent?.includes("9 of 11")`, "Neon details box open")
    const neonDetails = await cdp.eval<string>(`document.querySelector(".mp-hist-box")?.textContent || ""`)
    need(neonDetails.includes("In this workspace 9 of 11 tasks passed at the first try"), `Neon details missing history line: ${neonDetails}`)
    need(neonDetails.includes("11") && neonDetails.includes("9 of 11") && neonDetails.includes("4 minutes"), `Neon details numbers wrong: ${neonDetails}`)
    need(neonDetails.includes("on delta and gamma"), `Neon details missing servers: ${neonDetails}`)

    // Screenshot 1: Desktop dark with Ready Set preview + open popover + Details expanded!
    if (writeShots) {
      await cdp.eval(`document.querySelector(".mp-popover .mp-close").click()`)
      await waitFor(cdp, `!document.querySelector(".mp-popover")`, "close before shot 1")
      await cdp.eval(`[...document.querySelectorAll(".ms-set-btn")].find(b => b.textContent.includes("Best")).click()`)
      await waitFor(cdp, `document.querySelector(".ms-preview")`, "Best preview open")
      await cdp.eval(`document.querySelector('[aria-label^="Model of the God"]').click()`)
      await waitFor(cdp, `document.querySelector(".mp-popover")`, "God popover open for shot 1")
      await cdp.eval(`document.querySelector('[aria-label="Details for Gemini Neon"]').click()`)
      await waitFor(cdp, `document.querySelector(".mp-hist-box")`, "Details open for shot 1")
      await Bun.sleep(120)
      await cdp.shot(join(shotsDir, "models-desktop-dark.png"))
      // Close preview after shot.
      await cdp.eval(`document.querySelector(".mp-popover .mp-close").click()`)
      await waitFor(cdp, `!document.querySelector(".mp-popover")`, "close after shot 1")
      await cdp.eval(`document.querySelector(".ms-preview .quiet").click()`)
      await waitFor(cdp, `!document.querySelector(".ms-preview")`, "cancel preview")
      await cdp.eval(`document.querySelector('[aria-label^="Model of the God"]').click()`)
      await waitFor(cdp, `document.querySelector(".mp-popover")`, "reopen God popover")
    }

    await cdp.eval(`document.querySelector('[aria-label="Details for Claude Opus 5.6"]').click()`)
    await waitFor(cdp, `document.querySelector(".mp-hist-box")?.textContent?.includes("Not enough tasks yet.")`, "Opus details not enough")
    const opusDetails = await cdp.eval<string>(`document.querySelector(".mp-hist-box")?.textContent || ""`)
    need(opusDetails.includes("on delta and gamma"), `Opus details missing servers: ${opusDetails}`)

    // Open maker-Acme via rail -> Unsigned Model stands under Unavailable, aria-disabled with reason.
    await openMaker(cdp, "Acme", "Unsigned Model")
    const acmeCheck = await cdp.eval<{ hasGroup: boolean; unavail: boolean }>(`(() => {
      const panel = document.querySelector(".mp-popover");
      const unavailRow = [...panel.querySelectorAll(".mp-row")].find(r => (r.textContent || "").includes("Unsigned Model"));
      return {
        hasGroup: (panel.textContent || "").includes("Unavailable"),
        unavail: Boolean(unavailRow && unavailRow.getAttribute("aria-disabled") === "true" && (unavailRow.textContent || "").includes("Not signed in")),
      };
    })()`)
    need(acmeCheck.hasGroup && acmeCheck.unavail, "Unavailable model must stand under Unavailable in maker-Acme as aria-disabled with reason")

    // Open maker-Anthropic via rail -> limited Claude Sonnet 5.6 shows live limit; star Claude Fable 5.2!
    await openMaker(cdp, "Anthropic", "Claude Sonnet 5.6")
    const sonnetLim = await cdp.eval<boolean>(`(() => {
      const row = [...document.querySelectorAll(".mp-popover .mp-row")].find(r => (r.textContent || "").includes("Claude Sonnet 5.6"));
      return Boolean(row && (row.textContent || "").includes("At its limit until"));
    })()`)
    need(sonnetLim, "Claude Sonnet 5.6 must show live limit from settings.limits (matched without level)")

    // Star Claude Fable 5.2 -> aria-pressed becomes true via WebSocket settings.stars!
    await cdp.eval(`document.querySelector('[aria-label="Add Claude Fable 5.2 to favourites"]').click()`)
    await waitFor(cdp, `document.querySelector('[aria-label="Remove Claude Fable 5.2 from favourites"]')?.getAttribute("aria-pressed") === "true"`, "Fable starred live")

    // Keyboard search (rail hides) + select Gemini Neon + pick Very high (xhigh) via Enter & ArrowDown/ArrowUp!
    await cdp.eval(`document.querySelector(".mp-search").focus()`)
    await cdp.type("neon")
    await waitFor(cdp, `!document.querySelector(".mp-rail") && document.querySelectorAll('.mp-row:not([aria-disabled="true"])').length === 1`,
      "search hides rail and filters to Gemini Neon")
    need(await cdp.eval(`!document.querySelector(".mp-server-notes")?.textContent.includes("left out")`), "A matching search must hide unrelated partial catalog notices")
    await cdp.key("Enter", "Enter") // takes Gemini Neon with medium at once, keeps picker open at .mp-levels and focuses selected level
    await waitFor(cdp, `document.querySelector(".mp-levels")?.textContent?.includes("Gemini Neon") && document.activeElement?.classList.contains("mp-level-btn")`,
      "Neon level column shown and focused")
    const levelRadio = await cdp.eval<{ role: string | null; checked: string | null; text: string }>(`(() => {
      const el = document.activeElement;
      return { role: el?.getAttribute("role") ?? null, checked: el?.getAttribute("aria-checked") ?? null, text: el?.textContent || "" };
    })()`)
    need(levelRadio.role === "radio" && levelRadio.checked === "true" && levelRadio.text.includes("Medium"),
      `Focused level button must be role=radio aria-checked=true for Medium, saw ${JSON.stringify(levelRadio)}`)
    await waitFor(cdp, `document.querySelector('[aria-label^="Model of the God"]')?.textContent?.includes("Gemini Neon, medium")`,
      "God updated immediately to Gemini Neon, medium while picker stayed open")
    // Current God level was medium; Neon has medium, so medium is pre-selected. Move down/up: medium -> high -> xhigh -> high -> xhigh (Very high).
    await cdp.key("ArrowDown", "ArrowDown")
    await cdp.key("ArrowDown", "ArrowDown")
    await cdp.key("ArrowUp", "ArrowUp")
    await cdp.key("ArrowDown", "ArrowDown")
    await waitFor(cdp, `document.activeElement?.classList.contains("mp-level-btn") && document.activeElement?.textContent?.includes("Very high")`,
      "ArrowDown/ArrowUp moved focus to Very high")
    await cdp.key("Enter", "Enter")
    await waitFor(cdp, `!document.querySelector(".mp-popover")`, "popover closed after level pick")
    await waitFor(cdp, `document.querySelector('[aria-label^="Model of the God"]')?.textContent?.includes("Gemini Neon, very high")`, "God updated to Gemini Neon, very high")

    // Model without levels closes at once on click; reopening shows "No levels for this model.", never "How hard it thinks".
    await cdp.eval(`document.querySelector('[aria-label^="Model of the Helpers"]').click()`)
    await waitFor(cdp, `document.querySelector(".mp-popover")`, "Helpers popover open")
    await openMaker(cdp, "DeepSeek", "DeepSeek V4.1 Flash")
    need(await cdp.eval(`document.querySelector(".mp-row .mp-provider img")?.title === "opencode"`), "Flash identifies OpenCode Go with its provider logo")
    await cdp.eval(`[...document.querySelectorAll(".mp-popover .mp-row")].find(r => (r.textContent || "").includes("DeepSeek V4.1 Flash")).click()`)
    await waitFor(cdp, `!document.querySelector(".mp-popover")`, "level-less model closes picker at once")
    await waitFor(cdp, `document.querySelector('[aria-label^="Model of the Helpers"]')?.textContent?.includes("DeepSeek V4.1 Flash")`, "Helpers updated to DeepSeek V4.1 Flash")

    // Test "Another one" validation (rejects bad input, accepts valid provider/model:level).
    await cdp.eval(`document.querySelector('[aria-label^="Model of the Helpers"]').click()`)
    await waitFor(cdp, `document.querySelector(".mp-popover")`, "Helpers popover reopened")
    const noLevelsText = await cdp.eval<string>(`document.querySelector(".mp-popover")?.textContent || ""`)
    need(noLevelsText.includes("No levels for this model.") && !noLevelsText.includes("How hard it thinks"),
      `Level-less model column must say 'No levels for this model.' and never 'How hard it thinks', saw: ${noLevelsText.slice(0, 300)}`)
    await cdp.eval(`document.querySelector(".mp-another-toggle").click()`)
    await waitFor(cdp, `document.querySelector(".mp-manual-input")`, "manual input shown")
    await cdp.eval(`(() => { const el = document.querySelector(".mp-manual-input"); el.focus(); })()`)
    await cdp.type("bad model name")
    await cdp.eval(`document.querySelector(".mp-manual button").click()`)
    await waitFor(cdp, `document.querySelector(".mp-manual .why")?.textContent?.includes("provider/model")`, "invalid typed model rejected")
    await cdp.eval(`(() => { const el = document.querySelector(".mp-manual-input"); el.select(); })()`)
    await cdp.key("Backspace", "Backspace")
    await cdp.type("opencode/opencode-go/glm-5.3-fast:high")
    await cdp.key("Enter", "Enter")
    await waitFor(cdp, `document.querySelector(".mp-manual .why")?.textContent?.includes("Z.ai Coding Plan")`, "excluded OpenCode route refused")
    await cdp.eval(`document.querySelector(".mp-manual-input").select()`)
    await cdp.key("Backspace", "Backspace")
    await cdp.type("custom/typed-helper:fast")
    await cdp.key("Enter", "Enter")
    await waitFor(cdp, `!document.querySelector(".mp-popover")`, "popover closed after valid manual entry")
    await waitFor(cdp, `document.querySelector('[aria-label^="Model of the Helpers"]')?.textContent?.includes("custom/typed-helper:fast")`, "Helpers shows typed model")

    // Test Ready Set preview (Best), verify from -> to, Cancel, then apply Balanced.
    await cdp.eval(`[...document.querySelectorAll(".ms-set-btn")].find(b => b.textContent.includes("Balanced")).click()`)
    await waitFor(cdp, `document.querySelector(".ms-preview")`, "Balanced preview shown")
    const diffText = await cdp.eval<string>(`document.querySelector(".ms-preview").textContent`)
    need(diffText.includes("stays the same") && diffText.includes("→"), `Preview must show both changes and unchanged tiers: ${diffText}`)
    await cdp.eval(`document.querySelector(".ms-preview .go").click()`)
    await waitFor(cdp, `!document.querySelector(".ms-preview")`, "preview closed on apply")
    await waitFor(cdp, `document.querySelector('[aria-label^="Model of the God"]')?.textContent?.includes("Claude Opus 5.6, medium")`, "Balanced applied to God")
    await waitFor(cdp, `document.querySelector('[aria-label^="Model of the Party"]')?.textContent?.includes("Claude Opus 5.6, medium")`, "Balanced applied to Party")

    // Test "also allowed" chips: reorder, duplicate guard, add via ModelPick, remove.
    await cdp.eval(`document.querySelectorAll(".ms-tier details")[2].open = true`) // Party details
    await waitFor(cdp, `document.querySelectorAll(".ms-tier")[2].querySelectorAll(".ms-chip").length === 2`, "Party has 2 allowed chips")
    // Move second chip earlier -> Haiku becomes first chip!
    await cdp.eval(`document.querySelectorAll(".ms-tier")[2].querySelector('[aria-label="Move Claude Haiku 5.5, low earlier"]').click()`)
    await waitFor(cdp, `document.querySelectorAll(".ms-tier")[2].querySelector(".ms-chip")?.textContent?.includes("Claude Haiku 5.5")`, "Allowed chip reordered")
    // Try adding duplicate (Claude Opus 5.6, medium is already main/allowed) -> click only marks it; level finishes, must not duplicate!
    await cdp.eval(`document.querySelectorAll(".ms-tier")[2].querySelector('[aria-label^="Allow another model for Party"]').click()`)
    await waitFor(cdp, `document.querySelector(".mp-popover")`, "Allow another popover open")
    await cdp.eval(`[...document.querySelectorAll(".mp-row")].find(r => (r.textContent || "").includes("Claude Opus 5.6")).click()`)
    await waitFor(cdp, `document.querySelector(".mp-levels")?.textContent?.includes("Claude Opus 5.6") && document.querySelector(".mp-use-btn")`,
      "Allow another marks Opus and shows levels + Use button without closing")
    const markedOnly = await cdp.eval<boolean>(`Boolean(document.querySelector(".mp-popover")) && !document.querySelectorAll(".ms-tier")[2].textContent.includes("Already allowed")`)
    need(markedOnly, "Clicking a model in Allow another must only mark it until a level or Use is clicked")
    await cdp.eval(`[...document.querySelectorAll(".mp-level-btn")].find(b => b.textContent.includes("Medium")).click()`)
    await waitFor(cdp, `!document.querySelector(".mp-popover")`, "Allow another closed")
    await waitFor(cdp, `document.querySelectorAll(".ms-tier")[2].textContent.includes("Already allowed")`, "Duplicate allowed model prevented")
    const chipCount = await cdp.eval<number>(`document.querySelectorAll(".ms-tier")[2].querySelectorAll(".ms-chip").length`)
    need(chipCount === 2, `Duplicate must not increase chip count, got ${chipCount}`)

    // Missing-models notice moved to the Teach tab under "Your earlier words".
    await cdp.eval(`location.hash = "w/w-forge/setup/teach"`)
    await waitFor(cdp, `document.querySelector('[data-setting="words"] textarea')`, "Teach tab earlier words field")
    await cdp.eval(`(() => {
      const e = document.querySelector('[data-setting="words"] textarea');
      e.focus();
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(e, "Gemini Neon builds pages. Claude Sonnet tries them.");
      e.dispatchEvent(new Event("input", { bubbles: true }));
      e.blur();
    })()`)
    await waitFor(cdp, `document.querySelector(".ms-missing")?.textContent?.includes("Gemini Neon") && document.querySelector(".ms-missing")?.textContent?.includes("Claude Sonnet 5.6")`, "Missing models notice shown on Teach tab")

    if (writeShots) {
      await cdp.eval(`document.querySelector(".ms-missing").scrollIntoView({ block: "center" })`)
      await Bun.sleep(100)
      await cdp.shot(join(shotsDir, "models-teach-missing.png"))
    }

    const tiers = await cdp.eval<{ name: string; checked: boolean }[]>(`[...document.querySelectorAll(".ms-missing-tiers label")].map(row => ({
      name: row.textContent.trim(), checked: row.querySelector("input").checked,
    }))`)
    need(JSON.stringify(tiers) === JSON.stringify([{ name: "Party", checked: true }, { name: "Angel", checked: false }, { name: "Helpers", checked: false }]),
      "Party must be preselected, Helpers and the Angel optional in the allowance controls")
    await cdp.eval(`[...document.querySelectorAll(".ms-missing-tiers label")].find(row => row.textContent.trim() === "Helpers").querySelector("input").click()`)
    await cdp.eval(`document.querySelector(".ms-missing .go").click()`)
    await waitFor(cdp, `!document.querySelector(".ms-missing")`, "Missing models notice clears after allowing")

    // Party and Helpers accept the additional models. The unchecked Angel keeps its saved model and allowed list.
    await cdp.eval(`location.hash = "w/w-forge/setup/models"`)
    await waitFor(cdp, `document.querySelector(".ms-section")`, "Models tab remounted")
    for (const [index, role] of [[2, "Party"], [4, "Helpers"]] as const) {
      await waitFor(cdp, `(() => {
        const tier = document.querySelectorAll(".ms-tier")[${index}];
        return ["Gemini Neon", "Claude Sonnet 5.6"].every(name => [...tier.querySelectorAll(".ms-chip")].some(chip => chip.textContent.includes(name)));
      })()`, `Both missing models added to ${role}`)
    }
    const unchangedAngel = await cdp.eval<boolean>(`(() => {
      const tier = document.querySelectorAll(".ms-tier")[3];
      return tier.querySelector('[aria-label^="Model of the Angel"]')?.textContent.includes("DeepSeek V4.1 Flash")
        && !tier.querySelector(".ms-chip");
    })()`)
    need(unchangedAngel, "The Angel picker must keep its model and have no additional models when left unchecked")

    // --- Phone 390px verification (dark & light) ---
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 3, mobile: true })
    await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "dark" }] })
    await Bun.sleep(150)

    const phoneOverflow = await cdp.eval<boolean>(`document.documentElement.scrollWidth > window.innerWidth`)
    need(!phoneOverflow, "Phone 390px settings must have no horizontal overflow")

    // Open God selector -> bottom sheet, rows >= 56px, search input >= 16px, body scroll locked!
    await cdp.eval(`document.querySelector('[aria-label^="Model of the God"]').scrollIntoView({ block: "center" }); document.querySelector('[aria-label^="Model of the God"]').click()`)
    await waitFor(cdp, `document.querySelector(".mp-sheet")`, "Phone bottom sheet opened")
    await checkProviderLogos(cdp)
    const phoneChecks = await cdp.eval<{ rowH: number; inputFont: number; locked: boolean; noHoriz: boolean; trigH: number }>(`(() => {
      const sheet = document.querySelector(".mp-sheet");
      const rows = [...sheet.querySelectorAll(".mp-row")];
      const minRow = Math.min(...rows.map(r => r.getBoundingClientRect().height));
      const inputFont = parseFloat(getComputedStyle(sheet.querySelector(".mp-search")).fontSize);
      const trigH = document.querySelector('[aria-label^="Model of the God"]').getBoundingClientRect().height;
      return {
        rowH: Math.round(minRow),
        inputFont,
        locked: document.body.dataset.mpOpen === "1",
        noHoriz: sheet.scrollWidth <= window.innerWidth && document.documentElement.scrollWidth <= window.innerWidth,
        trigH: Math.round(trigH),
      };
    })()`)
    need(phoneChecks.rowH >= 56, `Phone sheet rows must be >= 56px, saw ${phoneChecks.rowH}px`)
    need(phoneChecks.inputFont >= 16, `Phone search font-size must be >= 16px, saw ${phoneChecks.inputFont}px`)
    need(phoneChecks.locked, "Background page scroll must be locked while phone sheet is open")
    need(phoneChecks.noHoriz, "Phone sheet must have no horizontal overflow")
    need(phoneChecks.trigH >= 44, `Phone trigger must be >= 44px, saw ${phoneChecks.trigH}px`)

    if (writeShots) {
      await Bun.sleep(150)
      await cdp.shot(join(shotsDir, "models-phone-dark.png"))
    }

    // Check phone light mode too (no overflow).
    await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] })
    await Bun.sleep(100)
    const phoneLightOk = await cdp.eval<boolean>(`document.querySelector(".mp-sheet").scrollWidth <= window.innerWidth`)
    need(phoneLightOk, "Phone light sheet must have no horizontal overflow")

    // Back gesture (history.back()) closes the phone sheet without leaving setup route!
    await cdp.eval(`history.back()`)
    await waitFor(cdp, `!document.querySelector(".mp-sheet")`, "Back gesture closes phone sheet")
    const stillOnSetup = await cdp.eval<boolean>(`location.pathname.includes("/settings") && document.body.dataset.mpOpen === undefined`)
    need(stillOnSetup, "Back gesture must stay on setup page and unlock scroll")

    // Tap outside backdrop closes phone sheet.
    await cdp.eval(`document.querySelector('[aria-label^="Model of the God"]').click()`)
    await waitFor(cdp, `document.querySelector(".mp-sheet")`, "Reopen phone sheet")

    // Failed POST /models/refresh (e.g. proxy 502 while server finishes reading): page loads the new list automatically!
    await cdp.eval(`(() => {
      const prevFetch = window.fetch;
      window.__restoreRefreshTest = () => { window.fetch = prevFetch; };
      let failedAt = 0;
      let getCount = 0;
      window.fetch = async function(input, init) {
        const url = typeof input === "string" ? input : input?.url || "";
        const method = (init && init.method) || "GET";
        if (url.endsWith("/models/refresh") && method === "POST") {
          failedAt = Date.now();
          return new Response("Bad Gateway", { status: 502 });
        }
        if (url.endsWith("/models") && method === "GET" && failedAt > 0) {
          getCount++;
          const real = await prevFetch(input, init);
          const data = await real.json();
          if (getCount >= 2 || Date.now() - failedAt >= 400) {
            data.at = Date.now() + 60_000;
            data.models = [...data.models, {
              key: "antigravity/gemini-4-fresh",
              name: "Gemini Fresh",
              maker: "Google",
              levels: ["low", "high"],
              level: "high",
              servers: [{ id: "gamma", can: true }],
              star: false,
            }];
          }
          return new Response(JSON.stringify(data), { status: 200, headers: { "content-type": "application/json" } });
        }
        return prevFetch(input, init);
      };
    })()`)
    const beforeReadAt = await cdp.eval<string>(`document.querySelector(".mp-read-at")?.textContent || ""`)
    await cdp.eval(`document.querySelector(".mp-refresh").click()`)
    await waitFor(cdp, `document.querySelector(".mp-error")?.textContent?.includes("Could not read the model list again.")`, "Refresh error shown on 502")
    await waitFor(cdp, `!document.querySelector(".mp-error")`, "Page recovers after failed refresh", 6_000)
    await openMaker(cdp, "Google", "Gemini Fresh")
    const afterReadAt = await cdp.eval<string>(`document.querySelector(".mp-read-at")?.textContent || ""`)
    need(afterReadAt !== beforeReadAt && afterReadAt.startsWith("Last read "), `Expected Last read timestamp to update after recovery, before="${beforeReadAt}" after="${afterReadAt}"`)
    await cdp.eval(`window.__restoreRefreshTest?.()`)

    await cdp.eval(`document.querySelector(".mp-backdrop").click()`)
    await waitFor(cdp, `!document.querySelector(".mp-sheet")`, "Tap outside closes phone sheet")

    // --- Without a list (empty server): typing still works! ---
    await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 2, mobile: false })
    await cdp.send("Page.navigate", { url: `${emptySrv.baseUrl}/open/${emptySrv.key}` })
    await waitFor(cdp, `document.querySelector(".app")`, "empty server app mount")
    await cdp.eval(`location.hash = "w/w-forge/setup/models"`)
    await waitFor(cdp, `document.querySelector(".ms-section")`, "empty server ModelSettings mounted")
    await cdp.eval(`document.querySelector('[aria-label^="Model of the God"]').click()`)
    await waitFor(cdp, `document.querySelector(".mp-manual-input")`, "manual input automatically open with no list")
    await cdp.eval(`(() => { const el = document.querySelector(".mp-manual-input"); el.focus(); el.select(); })()`)
    await cdp.key("Backspace", "Backspace")
    await cdp.type("custom/no-list-model:high")
    await cdp.key("Enter", "Enter")
    await waitFor(cdp, `!document.querySelector(".mp-popover")`, "manual entry closes popover")
    await waitFor(cdp, `document.querySelector('[aria-label^="Model of the God"]')?.textContent?.includes("No List Model, high")`, "typed model saved without list")
  } finally {
    cdp?.close()
    try { chromeProc?.kill() } catch {}
    srv.cleanup()
    emptySrv.cleanup()
    rmSync(chromeTmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
}

const writeShots = process.argv.includes("--shots")
await runBrowserChecks(writeShots)
console.log(`All models-page checks passed${writeShots ? " (with screenshots saved)" : ""}.`)
