/**
 * Manual browser tool for the Blood Atlas world of cities (dark-only, headless Chromium).
 * Seeds made-up.ts plus madeUpWorld({ cities, quests }) for 0, 1, 8 and 20 cities with 3 and 150 quests,
 * audits 360x640, 390x844 and 1440x900 (overlaps, controls clearance, full city names, no sideways scroll,
 * >= 44 px targets, city pages, zoom controls, reduced motion, chat/draft/Back, open keyboard,
 * blocked Atlas script) and writes PNG pictures outside the repository ($HOME/ichor/shots/atlas).
 *
 * Usage: bun deploy/atlas-shots.ts [--out FOLDER]
 * Exit codes: 0 = all passed, 1 = check failed or error, 2 = no Chromium found.
 */
import { mkdirSync } from "node:fs"
import { homedir } from "node:os"
import { basename, join, resolve } from "node:path"
import type { Leader, Message, Project, Quest, Task } from "../src/types.ts"
import { leaders as madeUpLeaders, NOW as MADE_UP_NOW, project as madeUpProject, quests as madeUpQuests, tasks as madeUpTasks } from "./made-up.ts"
import { madeUpWorld } from "./made-up-worlds.ts"
import { findChromium, startBrowser, startIchor, type BrowserPage, type SeedDoc } from "./page.ts"

const DEFAULT_OUT = join(process.env.HOME || homedir(), "ichor", "shots", "atlas")
const REPO = resolve(import.meta.dir, "..")

// --- CLI args ---

let outDir = DEFAULT_OUT
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i]!
  if (a === "--out") {
    const v = process.argv[++i]
    if (!v) { console.error("Missing value for --out"); process.exit(1) }
    outDir = v
  } else if (a.startsWith("--out=")) {
    outDir = a.slice("--out=".length)
  } else if (a === "-h" || a === "--help") {
    console.log("Usage: bun deploy/atlas-shots.ts [--out FOLDER]")
    process.exit(0)
  } else {
    console.error(`Unknown option: ${a}`)
    process.exit(1)
  }
}

const resolvedOut = resolve(outDir)
if (resolvedOut === REPO || resolvedOut.startsWith(`${REPO}/`) || resolvedOut.startsWith(`${REPO}\\`)) {
  console.error(`Refusing to write screenshots inside the repository (${resolvedOut}). Use --out outside the repo.`)
  process.exit(1)
}

const chromeBin = findChromium()
if (!chromeBin) {
  console.log("No Chromium found (checked ICHOR_CHROME, PATH, and ~/.cache/ms-playwright).")
  process.exit(2)
}

// --- Timestamp shifting & dataset assembly ---

const TIME_KEYS = new Set(["at", "started", "ended", "pushed", "ready", "until", "rested", "archived", "used", "next"])
function shiftTimes<T>(v: T, shift: number): T {
  if (Array.isArray(v)) return v.map(x => shiftTimes(x, shift)) as T
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {}
    for (const [k, val] of Object.entries(v)) {
      if (TIME_KEYS.has(k) && typeof val === "number" && val > 1_000_000_000_000) out[k] = val + shift
      else out[k] = shiftTimes(val, shift)
    }
    return out as T
  }
  return v
}

type WorldDataset = {
  name: string
  project: Project
  leaders: Leader[]
  quests: Quest[]
  tasks: Task[]
  messages: Message[]
  expectedFields: string[]
  shotWorld: boolean
  shotDetail: boolean
}

function namespaceWorld(
  tag: string,
  raw: { project: Project; leaders: Leader[]; quests: Quest[]; tasks: Task[] },
): { project: Project; leaders: Leader[]; quests: Quest[]; tasks: Task[] } {
  const pfx = `${tag}-`
  const pid = `${pfx}${raw.project.id}`
  const leadMap = new Map<string, string>()
  const leaders = raw.leaders.map(l => {
    const id = `${pfx}${l.id}`
    leadMap.set(l.id, id)
    return { ...l, id, project: pid }
  })
  const questMap = new Map<string, string>()
  const quests = raw.quests.map(q => {
    const id = `${pfx}${q.id}`
    questMap.set(q.id, id)
    return {
      ...q,
      id,
      project: pid,
      ...(q.hero && leadMap.has(q.hero) ? { hero: leadMap.get(q.hero) } : {}),
    }
  })
  const tasks = raw.tasks.map(t => ({
    ...t,
    id: `${pfx}${t.id}`,
    quest: questMap.get(t.quest) ?? `${pfx}${t.quest}`,
  }))
  return { project: { ...raw.project, id: pid }, leaders, quests, tasks }
}

function uniqueFields(projectId: string, leaders: Leader[]): string[] {
  return [...new Set(leaders.filter(l => l.project === projectId && l.field.trim()).map(l => l.field.trim()))]
}

function buildDatasets(now: number): WorldDataset[] {
  const shift = now - MADE_UP_NOW
  const wishMsg: Message = {
    id: "000000000000000000000101",
    project: madeUpProject.id,
    from: "you",
    text: "Add keyboard shortcut to jump between reading shelves",
    at: now - 120_000,
    note: "open",
  }
  const baseProject = shiftTimes(madeUpProject, shift)
  const baseLeaders = shiftTimes(madeUpLeaders, shift)
  const datasets: WorldDataset[] = [
    {
      name: "made-up",
      project: baseProject,
      leaders: baseLeaders,
      quests: shiftTimes(madeUpQuests, shift),
      tasks: shiftTimes(madeUpTasks, shift),
      messages: [wishMsg],
      expectedFields: uniqueFields(baseProject.id, baseLeaders),
      shotWorld: true,
      shotDetail: true,
    },
  ]

  const specs: readonly { cities: number; quests: number; shotWorld: boolean; shotDetail: boolean }[] = [
    { cities: 0, quests: 3, shotWorld: true, shotDetail: false },
    { cities: 0, quests: 150, shotWorld: false, shotDetail: false },
    { cities: 1, quests: 3, shotWorld: true, shotDetail: false },
    { cities: 1, quests: 150, shotWorld: false, shotDetail: false },
    { cities: 8, quests: 3, shotWorld: false, shotDetail: false },
    { cities: 8, quests: 150, shotWorld: true, shotDetail: false },
    { cities: 20, quests: 3, shotWorld: false, shotDetail: false },
    { cities: 20, quests: 150, shotWorld: true, shotDetail: true },
  ]

  for (const sp of specs) {
    const name = `${sp.cities}c-${sp.quests}q`
    const shifted = shiftTimes(madeUpWorld({ cities: sp.cities, quests: sp.quests }), shift)
    const ns = namespaceWorld(`mw-${name}`, shifted)
    datasets.push({
      name,
      project: ns.project,
      leaders: ns.leaders,
      quests: ns.quests,
      tasks: ns.tasks,
      messages: [],
      expectedFields: uniqueFields(ns.project.id, ns.leaders),
      shotWorld: sp.shotWorld,
      shotDetail: sp.shotDetail,
    })
  }
  return datasets
}

function toSeedDocs(sets: WorldDataset[]): SeedDoc[] {
  const docs: SeedDoc[] = []
  for (const s of sets) {
    docs.push({ kind: "project", doc: s.project })
    for (const l of s.leaders) docs.push({ kind: "leader", doc: l })
    for (const q of s.quests) docs.push({ kind: "quest", doc: q })
    for (const t of s.tasks) docs.push({ kind: "task", doc: t })
    for (const m of s.messages) docs.push({ kind: "message", doc: m })
  }
  return docs
}

// --- Browser helpers ---

async function settle(page: BrowserPage) {
  await page.eval(`(async () => {
    if (document.fonts && document.fonts.ready) await document.fonts.ready;
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
  })()`)
}

async function signIn(page: BrowserPage, url: string, key: string) {
  await page.goto(`${url}/open/${encodeURIComponent(key)}`)
  await page.waitFor(`document.querySelector(".app") && !document.querySelector(".gate")`, "sign-in", 15_000)
}

async function openWorld(page: BrowserPage, ds: WorldDataset, label: string) {
  await page.eval(`location.hash = ${JSON.stringify(`#w/${ds.project.id}`)}`)
  await page.waitFor(
    `(() => {
      const nav = document.querySelector(${JSON.stringify(`.atlas-nav a[href="#w/${ds.project.id}/chat"]`)});
      const stage = document.querySelector(".atlas-stage");
      const world = document.querySelector(".atlas-world");
      const cit = document.querySelector("button.atlas-citadel");
      const cities = document.querySelectorAll("button.atlas-city");
      return Boolean(nav && stage && world && cit && cit.getBoundingClientRect().width > 0 && cities.length === ${ds.expectedFields.length});
    })()`,
    `${label} world ready`,
    15_000,
  )
  await settle(page)
}

const WORLD_SCALE_EXPR = `(() => {
  const w = document.querySelector(".atlas-world");
  if (w) {
    const tr = getComputedStyle(w).transform;
    if (tr && tr !== "none") {
      const m = new DOMMatrix(tr);
      if (Number.isFinite(m.a) && m.a > 0) return m.a;
    }
  }
  const c = document.querySelector("button.atlas-citadel");
  return c ? c.getBoundingClientRect().width : 0;
})()`

function clickControlExpr(label: string): string {
  return `(() => {
    const btns = [...document.querySelectorAll(".atlas-controls button")];
    const btn = btns.find(b =>
      (b.getAttribute("aria-label") || "").trim() === ${JSON.stringify(label)}
      || (b.textContent || "").trim() === ${JSON.stringify(label)}
    );
    if (!btn) return false;
    btn.click();
    return true;
  })()`
}

const cityCard = ".atlas-city-card[data-place]"
const cityScroll = 'document.querySelector(".atlas-city-scroll")'
const camera = 'getComputedStyle(document.querySelector(".atlas-world")).transform'

async function checkCity(page: BrowserPage, label: string) {
  await page.waitFor('document.querySelector(".atlas-city-view .atlas-city-back") && !document.querySelector(".atlas-world")', label)
  await settle(page)
  const errors = await page.eval<string[]>(`(() => {
    const issues = [];
    const view = document.querySelector(".atlas-city-view");
    for (const el of [document.documentElement, document.querySelector(".atlas-stage-col"), view, ${cityScroll}]) {
      if (!el || el.scrollWidth > el.clientWidth + 1) issues.push((el?.className || "page") + " horizontal overflow or missing");
    }
    for (const el of view.querySelectorAll("button, a[href], summary, [role=button]")) {
      const r = el.getBoundingClientRect();
      if (!r.height) continue;
      if (r.height < 43.5 || r.left < -1 || r.right > innerWidth + 1) issues.push(el.className + " " + r.height + "px or clipped");
    }
    if (view.getAnimations({subtree:true}).some(a => a.playState === "running")) issues.push("motion with reduced motion enabled");
    return issues;
  })()`)
  if (errors.length) throw new Error(`${label}: ${errors.join(", ")}`)
}

// With reduced motion a focus pan can move the button between mouse down and mouse up.
async function checkPartialCity(page: BrowserPage, touch: boolean) {
  const city = `document.querySelector('button[data-place="city:interface"]')`
  const stage = 'document.querySelector(".atlas-stage").getBoundingClientRect()'
  const zoomOut = `document.querySelector('.atlas-controls [aria-label="Zoom out"]')`
  const fit = await page.eval<number>(WORLD_SCALE_EXPR)
  await page.eval(clickControlExpr("Zoom in"))
  await settle(page)
  const scale = await page.eval<number>(WORLD_SCALE_EXPR)
  if (Math.abs(scale / fit - 1.5) > 0.001) throw new Error("Expected 1.5× zoom before city tap")
  // Bring the centre near the top edge if this viewport left the city fully visible.
  await page.eval(`${zoomOut}.focus({preventScroll:true})`)
  const steps = await page.eval<number>(`(() => {
    const r = ${city}.getBoundingClientRect();
    return Math.round((r.top + r.height / 2 - ${stage}.top) / 80);
  })()`)
  for (let i = 0; i < Math.abs(steps); i++) await page.key(steps > 0 ? "ArrowDown" : "ArrowUp")
  await settle(page)
  const point = await page.eval<{ x: number; y: number }>(`(() => {
    const button = ${city}, r = button.getBoundingClientRect(), top = ${stage}.top;
    if (!(r.top < top && top < r.bottom)) throw new Error("Interface must straddle the map edge");
    const x = r.left + r.width / 2, y = (top + r.bottom) / 2;
    if (!button.contains(document.elementFromPoint(x, y))) throw new Error("Interface tap is covered");
    return { x, y };
  })()`)
  const before = await page.eval<string>(camera)
  if (touch) await page.touchTap(point.x, point.y)
  else await page.mouseClick(point.x, point.y)
  await checkCity(page, "one activation on partially visible Interface")
  await page.eval('document.querySelector(".atlas-city-back").click()')
  await page.waitFor('document.querySelector(".atlas-world")', "Back from partially visible city")
  await settle(page)
  const after = await page.eval<string>(camera)
  if (after !== before) throw new Error(`Pointer focus moved the world from ${before} to ${after}`)

  // Shift+Tab from the first map control must still reveal the city.
  await page.eval(`${zoomOut}.focus({preventScroll:true})`)
  await page.key("Tab", { modifiers: 8 })
  await page.waitFor(`document.activeElement === ${city} && ${city}.getBoundingClientRect().top >= ${stage}.top`, "keyboard reveals Interface")
  await page.eval(clickControlExpr("Whole world"))
  await settle(page)
}

// The single-city fixture has enough deliveries to require scrolling on desktop too.
async function checkCityReturn(page: BrowserPage, ds: WorldDataset, width: number, saved: string[]) {
  const shot = async (name: string) => {
    const file = join(outDir, `${name}-${ds.name}-${width}.png`)
    await page.screenshot(file)
    saved.push(file)
  }
  const base = `#w/${ds.project.id}`
  const draft = `Keep this draft at ${width}`
  const field = 'document.querySelector(".atlas .write textarea")'
  const draftIntact = `${field}?.value === ${JSON.stringify(draft)}`
  await page.eval(`${field}.focus()`)
  await page.type(draft)
  await page.eval(`${field}.blur()`)
  await settle(page)
  const fit = await page.eval<number>(WORLD_SCALE_EXPR)
  await page.eval(clickControlExpr("Zoom in"))
  await settle(page)
  await page.eval('document.querySelector("button.atlas-city").focus({preventScroll:true})')
  const zoom = await page.eval<string>(camera)
  await page.key("ArrowRight")
  await settle(page)
  const before = await page.eval<string>(camera)
  if (before === zoom || await page.eval<number>(WORLD_SCALE_EXPR) <= fit) throw new Error("World did not pan and zoom")
  await shot("panned")
  await page.key("Enter")
  await checkCity(page, "keyboard city activation")
  const hash = await page.eval<string>("location.hash")
  if (hash !== base + "/city/interface") throw new Error("Wrong city address " + hash)
  await page.waitFor(`${draftIntact} && document.activeElement.closest(".atlas-city-view")`, "city focus and draft")

  await page.eval('document.querySelector(".atlas-need-open").click()')
  await page.waitFor('document.querySelector(\'.atlas-sheet[data-kind="quest"]\')', "transient quest details")
  await page.key("Escape")
  await settle(page)
  await page.waitFor(`location.hash === "${hash}" && !document.querySelector('.atlas-sheet[data-kind="quest"]')`, "sheet dismissed first")

  const count = `document.querySelectorAll("${cityCard}").length`
  const folded = await page.eval<number>(count)
  await page.eval(`document.querySelector(".atlas-city-delivered summary, button.atlas-city-delivered, .atlas-city-delivered button, summary.atlas-city-delivered").click()`)
  await page.waitFor(`${count} > ${folded}`, "expanded deliveries")
  const expanded = await page.eval<number>(count)
  await page.eval(`${cityScroll}.scrollTop = ${cityScroll}.scrollHeight`)
  await checkCity(page, "expanded city")
  const top = await page.eval<number>(`${cityScroll}.scrollTop`)
  if (top <= 0) throw new Error("Expected a scrolled city")
  const card = `document.querySelectorAll("${cityCard}")[${expanded - 1}]`
  const point = await page.eval<{ x: number; y: number; id: string }>(`(() => {
    const el = ${card}, r = el.getBoundingClientRect();
    return {x:r.left+r.width/2, y:r.top+r.height/2, id:el.dataset.place};
  })()`)
  await shot("scrolled")
  if (width < 1180) await page.touchTap(point.x, point.y)
  else await page.mouseClick(point.x, point.y)
  const back = 'document.querySelector(".gq-live-nav > button, .gq-head-bar > button")'
  await page.waitFor(`location.hash === "${base}/quest/${point.id}" && ${back}`, "delivered quest")
  await settle(page)
  await shot("quest")
  await page.eval(`${back}.click()`)
  await checkCity(page, "quest Back")
  await page.waitFor(`location.hash === "${hash}" && ${count} === ${expanded} && Math.abs(${cityScroll}.scrollTop - ${top}) <= 1 && ${draftIntact}`, "restored city, scroll, deliveries and draft")
  await shot("returned-city")
  await page.key("Escape")
  await page.waitFor(`location.hash === "${base}" && document.activeElement.matches("button.atlas-city") && ${draftIntact}`, "world focus and draft")
  await settle(page)
  const after = await page.eval<string>(camera)
  if (before !== after) throw new Error(`World camera changed from ${before} to ${after}`)
  await shot("returned-world")

  // A browser Back after following the city link also restores the same camera.
  await page.key("Enter")
  await checkCity(page, "reopen city")
  await page.eval("history.back()")
  await page.waitFor(`location.hash === "${base}" && document.querySelector(".atlas-world")`, "browser Back")
  await settle(page)
  if (await page.eval<string>(camera) !== before) throw new Error("Browser Back moved the camera")

  await page.eval(`location.hash = "${hash}/${point.id}"`)
  await page.reload()
  await checkCity(page, "direct marked link")
  await page.waitFor(`(() => {
    const el = document.querySelector('${cityCard}[data-place="${point.id}"]');
    if (!el) return false;
    const r = el.getBoundingClientRect(), box = ${cityScroll}.getBoundingClientRect();
    return r.top < box.bottom && r.bottom > box.top && (el.hasAttribute("aria-current") || el.hasAttribute("data-marked") || el.matches(":focus"));
  })()`, "marked delivery in view")
  await shot("marked")
  await page.eval('document.querySelector(".atlas-city-back").click()')
  await page.waitFor(`location.hash === "${base}" && document.querySelector(".atlas-world") && ${draftIntact}`, "world Back")
  await page.eval(`(() => {
    const ta = ${field};
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(ta, "");
    ta.dispatchEvent(new Event("input", { bubbles: true }));
  })()`)
}

type WorldAudit = {
  overflows: string[]
  touchErrors: string[]
  boundsErrors: string[]
  worldOverlaps: string[]
  controlErrors: string[]
  nameErrors: string[]
  glowErrors: string[]
  cityCount: number
}

const WORLD_AUDIT_EXPR = (opts: {
  touch: boolean
  wide: boolean
  expectedFields: string[]
  checkWorldFit: boolean
}) => `(() => {
  const touch = ${JSON.stringify(opts.touch)};
  const wide = ${JSON.stringify(opts.wide)};
  const expectedFields = ${JSON.stringify(opts.expectedFields)};
  const checkWorldFit = ${JSON.stringify(opts.checkWorldFit)};
  const W = window.innerWidth;
  const H = window.innerHeight;

  function desc(el) {
    if (!el) return "null";
    const tag = el.tagName.toLowerCase();
    const cls = typeof el.className === "string" && el.className.trim()
      ? "." + el.className.trim().split(/\\s+/).slice(0, 2).join(".")
      : "";
    const txt = (el.textContent || "").trim().replace(/\\s+/g, " ").slice(0, 24);
    return tag + cls + (txt ? '("' + txt + '")' : "");
  }

  function isHidden(el) {
    if (el.closest(".atlas-sr-only, .sr-only, [hidden]")) return true;
    for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
      const cs = getComputedStyle(cur);
      if (cs.display === "none" || cs.visibility === "hidden" || parseFloat(cs.opacity) === 0) return true;
    }
    return false;
  }

  // 1. No sideways scroll
  const overflows = [];
  for (const [name, el] of [
    ["documentElement", document.documentElement],
    ["body", document.body],
    [".app", document.querySelector(".app")],
    ["main.atlas", document.querySelector("main.atlas")],
    [".atlas-workspace", document.querySelector(".atlas-workspace")],
    [".atlas-needs", document.querySelector(".atlas-needs")],
    [".atlas-sheet", document.querySelector(".atlas-sheet")],
    [".atlas-sheet-body", document.querySelector(".atlas-sheet-body")],
    [".atlas-sheet-foot", document.querySelector(".atlas-sheet-foot")],
  ]) {
    if (!el || getComputedStyle(el).display === "none") continue;
    if (el.scrollWidth > el.clientWidth + 1) {
      overflows.push(name + " (" + el.scrollWidth + ">" + el.clientWidth + ")");
    }
  }

  // 2. Controls exist with exact names
  const controlErrors = [];
  const controls = document.querySelector(".atlas-controls");
  const controlRect = controls ? controls.getBoundingClientRect() : null;
  if (!controls || !controlRect || controlRect.width <= 0) {
    controlErrors.push("missing .atlas-controls");
  } else {
    const btns = [...controls.querySelectorAll("button")];
    for (const want of ["Zoom out", "Whole world", "Zoom in"]) {
      const hit = btns.find(b =>
        (b.getAttribute("aria-label") || "").trim() === want || (b.textContent || "").trim() === want
      );
      if (!hit) controlErrors.push('missing control "' + want + '"');
    }
  }

  // 3. Cards & citadel: no overlaps, not under .atlas-controls, full names, <= 1 glow per city
  const worldOverlaps = [];
  const nameErrors = [];
  const glowErrors = [];
  const stage = document.querySelector(".atlas-stage");
  const stageRect = stage ? stage.getBoundingClientRect() : null;
  const citadel = document.querySelector("button.atlas-citadel");
  const cities = [...document.querySelectorAll("button.atlas-city")];

  if (!citadel || citadel.getAttribute("data-place") !== "citadel") {
    worldOverlaps.push("missing button.atlas-citadel[data-place='citadel']");
  }
  if (cities.length !== expectedFields.length) {
    nameErrors.push("expected " + expectedFields.length + " cities, got " + cities.length);
  }

  // A line break can replace a space or split one long word. Preserve spaces within lines.
  for (const f of expectedFields) {
    let rest = f.replace(/\\s+/g, " ").trim();
    const city = cities.find(c => c.dataset.place === "city:" + rest.toLowerCase());
    const lines = [...(city?.querySelectorAll(".atlas-city-line") ?? [])];
    const matches = lines.every(line => {
      const text = line.textContent.trim();
      if (!text || isHidden(line) || !rest.startsWith(text)) return false;
      rest = rest.slice(text.length).trimStart();
      return true;
    });
    if (!matches || rest) nameErrors.push('missing full city name "' + f + '"');
  }

  const boxes = [];
  if (citadel) boxes.push({ id: "citadel", rect: citadel.getBoundingClientRect() });
  for (const city of cities) {
    const place = city.getAttribute("data-place") || "";
    if (!place.startsWith("city:")) nameErrors.push("city missing data-place=city:KEY (" + place + ")");
    if (city.querySelectorAll(".atlas-city-glow").length > 1) {
      glowErrors.push(place + " has >1 .atlas-city-glow");
    }
    if (city.scrollWidth > city.clientWidth + 1) {
      nameErrors.push(place + " button clipped (" + city.scrollWidth + ">" + city.clientWidth + ")");
    }
    for (const el of city.querySelectorAll("*")) {
      if (el.closest("svg") || el.classList.contains("atlas-city-glow")) continue;
      if (getComputedStyle(el).display === "none") continue;
      const hasText = [...el.childNodes].some(n => n.nodeType === 3 && (n.textContent || "").trim().length > 0);
      if (!hasText) continue;
      if (el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 1) {
        nameErrors.push(place + ' text "' + (el.textContent || "").trim().slice(0, 20) + '" clipped');
      }
      if (el.clientHeight > 0 && el.scrollHeight > el.clientHeight + 1) {
        nameErrors.push(place + ' text "' + (el.textContent || "").trim().slice(0, 20) + '" clipped vertically');
      }
    }
    boxes.push({ id: place || "city", rect: city.getBoundingClientRect() });
  }

  const sheet = document.querySelector(".atlas-sheet");
  const sheetOpen = Boolean(sheet && sheet.getAttribute("data-open") === "true" && getComputedStyle(sheet).display !== "none");

  const tol = 0.5;
  const hits = (a, b) => !(a.right <= b.left + tol || b.right <= a.left + tol || a.bottom <= b.top + tol || b.bottom <= a.top + tol);

  if (checkWorldFit && stageRect && (!sheetOpen || wide)) {
    for (let i = 0; i < boxes.length; i++) {
      const a = boxes[i];
      if (a.rect.left < stageRect.left - 1 || a.rect.top < stageRect.top - 1 || a.rect.right > stageRect.right + 1 || a.rect.bottom > stageRect.bottom + 1) {
        worldOverlaps.push(a.id + " outside .atlas-stage");
      }
      if (controlRect && hits(a.rect, controlRect)) {
        worldOverlaps.push(a.id + " under .atlas-controls");
      }
      for (let j = i + 1; j < boxes.length; j++) {
        if (hits(a.rect, boxes[j].rect)) {
          worldOverlaps.push(a.id + " overlaps " + boxes[j].id);
        }
      }
    }
  }

  // 4. Visible touch targets >= 44 px and within viewport
  const touchErrors = [];
  const boundsErrors = [];
  const stageCol = document.querySelector(".atlas-stage-col");
  const worldEl = document.querySelector(".atlas-world");

  function scrollClip(el) {
    let top = 0, bottom = H, inScroll = false;
    for (let cur = el.parentElement; cur && cur.nodeType === 1; cur = cur.parentElement) {
      const cs = getComputedStyle(cur);
      if (cs.overflowY === "auto" || cs.overflowY === "scroll") {
        const cr = cur.getBoundingClientRect();
        top = Math.max(top, cr.top);
        bottom = Math.min(bottom, cr.bottom);
        inScroll = true;
      }
    }
    return { top, bottom, inScroll };
  }

  for (const el of document.querySelectorAll("button, a[href], summary")) {
    if (isHidden(el)) continue;
    if (!wide && sheetOpen && stageCol && stageCol.contains(el)) continue;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) continue;

    const inWorld = Boolean(worldEl && worldEl.contains(el));
    const clip = scrollClip(el);
    if (clip.inScroll && !el.closest(".atlas-sheet-foot")) {
      if (r.bottom <= clip.top + 1 || r.top >= clip.bottom - 1) continue;
      if (r.top < clip.top - 0.5 || r.bottom > clip.bottom + 0.5) continue;
    }

    if (touch) {
      const h = inWorld ? Math.max(r.height, el.offsetHeight) : r.height;
      if (h < 43.5) touchErrors.push(desc(el) + " height=" + h.toFixed(1) + "px");
    }
    if (!inWorld && (r.left < -0.5 || r.top < -0.5 || r.right > W + 0.5 || r.bottom > H + 0.5)) {
      boundsErrors.push(desc(el) + " outside viewport " + W + "x" + H);
    }
  }

  return {
    overflows,
    touchErrors,
    boundsErrors,
    worldOverlaps,
    controlErrors,
    nameErrors,
    glowErrors,
    cityCount: cities.length,
  };
})()`

// --- Main runner ---

type CheckResult = { num: number; pass: boolean; text: string }
const results: CheckResult[] = []
function record(num: number, pass: boolean, text: string) {
  results.push({ num, pass, text })
  console.log(`${num}. ${pass ? "PASS" : "FAIL"} — ${text}`)
}

async function run(): Promise<number> {
  const datasets = buildDatasets(Date.now())
  const madeUp = datasets[0]!
  const app = await startIchor({ docs: toSeedDocs(datasets) })
  let browser: Awaited<ReturnType<typeof startBrowser>> | undefined
  const savedPictures: string[] = []
  let lazyAtlasUrls: string[] = []

  mkdirSync(outDir, { recursive: true })

  try {
    browser = await startBrowser({ chromeBin: chromeBin! })
    // 1. World layouts, open city list & zoom controls at 360x640, 390x844, 1440x900 (dark only)
    {
      const viewports = [
        { name: "360x640", width: 360, height: 640, mobile: true, touch: true, wide: false },
        { name: "390x844", width: 390, height: 844, mobile: true, touch: true, wide: false },
        { name: "1440x900", width: 1440, height: 900, mobile: false, touch: false, wide: true },
      ] as const

      const failures: string[] = []
      let audited = 0

      const pushIssues = (tag: string, rep: WorldAudit) => {
        audited++
        if (rep.overflows.length) failures.push(`${tag} overflow: ${rep.overflows.slice(0, 2).join("; ")}`)
        if (rep.touchErrors.length) failures.push(`${tag} touch<44px: ${rep.touchErrors.slice(0, 2).join("; ")}`)
        if (rep.boundsErrors.length) failures.push(`${tag} bounds: ${rep.boundsErrors.slice(0, 2).join("; ")}`)
        if (rep.worldOverlaps.length) failures.push(`${tag} overlap: ${rep.worldOverlaps.slice(0, 3).join("; ")}`)
        if (rep.controlErrors.length) failures.push(`${tag} controls: ${rep.controlErrors.slice(0, 2).join("; ")}`)
        if (rep.nameErrors.length) failures.push(`${tag} names: ${rep.nameErrors.slice(0, 3).join("; ")}`)
        if (rep.glowErrors.length) failures.push(`${tag} glow: ${rep.glowErrors.slice(0, 2).join("; ")}`)
      }

      for (const vp of viewports) {
        const page = await browser.newPage({ width: vp.width, height: vp.height, mobile: vp.mobile, theme: "dark" })
        try {
          await signIn(page, app.url, app.key)
          await page.cdp("Emulation.setEmulatedMedia", {
            features: [
              { name: "prefers-color-scheme", value: "dark" },
              { name: "prefers-reduced-motion", value: "reduce" },
            ],
          })

          const jsBeforeAtlas = !lazyAtlasUrls.length
            ? await page.eval<string[]>(`performance.getEntriesByType("resource").map(r => r.name).filter(u => u.endsWith(".js"))`)
            : []

          for (const ds of datasets) {
            const tag = `${ds.name}/${vp.name}`
            await openWorld(page, ds, tag)

            if (!lazyAtlasUrls.length) {
              lazyAtlasUrls = await page.eval<string[]>(`(() => {
                const seen = new Set(${JSON.stringify(jsBeforeAtlas)});
                const entry = new Set([...document.scripts].map(s => s.src).filter(Boolean));
                return performance.getEntriesByType("resource")
                  .map(r => r.name)
                  .filter(u => u.endsWith(".js") && !u.endsWith("/sw.js") && !seen.has(u) && !entry.has(u));
              })()`)
            }

            const rep = await page.eval<WorldAudit>(WORLD_AUDIT_EXPR({
              touch: vp.touch,
              wide: vp.wide,
              expectedFields: ds.expectedFields,
              checkWorldFit: true,
            }))
            pushIssues(`${tag}/world`, rep)

            if (ds.shotWorld) {
              const file = join(outDir, `world-${ds.name}-${vp.width}.png`)
              await page.screenshot(file)
              savedPictures.push(file)
            }

            if (ds.name === "1c-150q") {
              await checkPartialCity(page, vp.touch)
              await checkCityReturn(page, ds, vp.width, savedPictures)
              audited++
            }
            if (ds.shotDetail && ds.expectedFields.length > 0) {
              const point = await page.eval<{ x: number; y: number }>(`(() => {
                const r = document.querySelector("button.atlas-city").getBoundingClientRect();
                return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
              })()`)
              if (vp.touch) await page.touchTap(point.x, point.y)
              else await page.mouseClick(point.x, point.y)
              await checkCity(page, tag)
              audited++
              const cityFile = join(outDir, `city-${ds.name}-${vp.width}.png`)
              await page.screenshot(cityFile)
              savedPictures.push(cityFile)
              await page.eval('document.querySelector(".atlas-city-back").click()')
              await page.waitFor('document.querySelector(".atlas-world")', "Back to world")
              await settle(page)

              // Zoom in twice -> picture -> Zoom out -> Whole world
              const beforeScale = await page.eval<number>(WORLD_SCALE_EXPR)
              const z1 = await page.eval<boolean>(clickControlExpr("Zoom in"))
              const z2 = await page.eval<boolean>(clickControlExpr("Zoom in"))
              await settle(page)
              const zoomedScale = await page.eval<number>(WORLD_SCALE_EXPR)
              if (!z1 || !z2 || !(zoomedScale > beforeScale * 1.05)) {
                failures.push(`${tag}/zoom: Zoom in did not enlarge world (${beforeScale.toFixed(3)} -> ${zoomedScale.toFixed(3)})`)
              }
              const zoomFile = join(outDir, `zoomed-${ds.name}-${vp.width}.png`)
              await page.screenshot(zoomFile)
              savedPictures.push(zoomFile)

              await page.eval<boolean>(clickControlExpr("Zoom out"))
              await settle(page)
              await page.eval<boolean>(clickControlExpr("Whole world"))
              await settle(page)
              const resetRep = await page.eval<WorldAudit>(WORLD_AUDIT_EXPR({
                touch: vp.touch,
                wide: vp.wide,
                expectedFields: ds.expectedFields,
                checkWorldFit: true,
              }))
              pushIssues(`${tag}/reset`, resetRep)
            }
          }
        } finally {
          await page.close()
        }
      }

      record(
        1,
        failures.length === 0,
        failures.length === 0
          ? `All ${audited} world/city/zoom states across 360/390/1440 x ${datasets.length} datasets passed (0 overlaps, clear of controls, full names, >=44px targets, 0 sideways scroll)`
          : `${failures.length} failure(s) across ${audited} states: ${failures.slice(0, 6).join(" | ")}`,
      )
    }

    // 2. Reduced motion: 0 running animations and two shots 1s apart are identical
    {
      const page = await browser.newPage({ width: 390, height: 844, mobile: true, theme: "dark" })
      try {
        await signIn(page, app.url, app.key)
        await page.cdp("Emulation.setEmulatedMedia", {
          features: [
            { name: "prefers-color-scheme", value: "dark" },
            { name: "prefers-reduced-motion", value: "reduce" },
          ],
        })
        await openWorld(page, madeUp, "reduced-motion")
        await Bun.sleep(150)

        const running = await page.eval<string[]>(`(() =>
          document.getAnimations({ subtree: true })
            .filter(a => a.playState === "running")
            .map(a => (a.effect?.target?.tagName || "?") + ":" + (a.animationName || a.id || "anim"))
        )()`)
        const s1 = Buffer.from((await page.cdp<{ data: string }>("Page.captureScreenshot", { format: "png" })).data, "base64")
        await Bun.sleep(1_000)
        const s2 = Buffer.from((await page.cdp<{ data: string }>("Page.captureScreenshot", { format: "png" })).data, "base64")
        const same = s1.equals(s2)

        record(
          2,
          running.length === 0 && same,
          running.length === 0 && same
            ? `Reduced motion: 0 running animations, two shots 1s apart match (${s1.length} B)`
            : `Reduced motion failed: running=[${running.join(", ")}], identical=${same}`,
        )
      } finally {
        await page.close()
      }
    }

    // 3. Chat, draft persistence across map -> chat -> reload -> map
    {
      const page = await browser.newPage({ width: 390, height: 844, mobile: true, theme: "dark" })
      try {
        await signIn(page, app.url, app.key)
        const pid = madeUp.project.id
        const draft = "Check lantern print margins before shipping"
        await openWorld(page, madeUp, "chat-draft")

        await page.eval(`document.querySelector(".atlas .write textarea").focus()`)
        await page.type(draft)
        await page.eval(`document.querySelector(".atlas .write textarea")?.blur()`)
        await settle(page)

        const godPt = await page.eval<{ x: number; y: number }>(`(() => {
          const b = [...document.querySelectorAll(".tabbar button")].find(x => (x.textContent || "").trim() === "God");
          const r = b.getBoundingClientRect();
          return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        })()`)
        await page.touchTap(godPt.x, godPt.y)
        await page.waitFor(`location.hash === "#w/${pid}/chat" && document.querySelector(".chatpane")`, "1-tap chat")
        await settle(page)
        const inChat = await page.eval<string>(`document.querySelector(".chatpane .write textarea")?.value ?? ""`)

        await page.reload()
        await page.waitFor(`document.querySelector(".chatpane .write textarea")`, "chat after reload")
        await settle(page)
        const afterReload = await page.eval<string>(`document.querySelector(".chatpane .write textarea")?.value ?? ""`)

        const mapPt = await page.eval<{ x: number; y: number }>(`(() => {
          const b = [...document.querySelectorAll(".tabbar button")].find(x => (x.textContent || "").includes("Map"));
          const r = b.getBoundingClientRect();
          return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        })()`)
        await page.touchTap(mapPt.x, mapPt.y)
        await page.waitFor(`location.hash === "#w/${pid}" && document.querySelector(".atlas-stage .atlas-world")`, "back to map")
        await settle(page)
        const backOnMap = await page.eval<string>(`document.querySelector(".atlas .write textarea")?.value ?? ""`)

        // Clear draft
        await page.eval(`(() => {
          const ta = document.querySelector(".atlas .write textarea");
          Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(ta, "");
          ta.dispatchEvent(new Event("input", { bubbles: true }));
        })()`)

        const ok = inChat === draft && afterReload === draft && backOnMap === draft
        record(
          3,
          ok,
          ok
            ? "Chat, draft (map -> chat -> reload -> map) passed"
            : `Draft mismatch: inChat=${JSON.stringify(inChat)} reload=${JSON.stringify(afterReload)} map=${JSON.stringify(backOnMap)}`,
        )
      } finally {
        await page.close()
      }
    }

    // 4. Open keyboard (390x430 focused): box & send visible, >= 16 px font, draft stays, 0 sideways scroll
    {
      const page = await browser.newPage({ width: 390, height: 844, mobile: true, theme: "dark" })
      try {
        await signIn(page, app.url, app.key)
        const draft = "Draft kept while phone keyboard is open"
        await openWorld(page, madeUp, "open-keyboard")

        await page.eval(`document.querySelector(".atlas .write textarea").focus()`)
        await page.type(draft)
        await page.setViewport({ width: 390, height: 430, mobile: true, theme: "dark" })
        await settle(page)

        const kb = await page.eval<{
          focused: boolean
          taOk: boolean
          sendOk: boolean
          fontSize: number
          draftVal: string
          overflowX: boolean
        }>(`(() => {
          const W = window.innerWidth, H = window.innerHeight;
          const ta = document.querySelector(".atlas .write textarea");
          const send = document.querySelector(".atlas .write .send");
          const tr = ta.getBoundingClientRect();
          const sr = send.getBoundingClientRect();
          const visibleHit = (el, r) => {
            if (!(r.width > 0 && r.height > 0 && r.left >= -0.5 && r.top >= -0.5 && r.right <= W + 0.5 && r.bottom <= H + 0.5)) return false;
            const h = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
            return Boolean(h && (h === el || el.contains(h)));
          };
          return {
            focused: document.activeElement === ta,
            taOk: visibleHit(ta, tr),
            sendOk: visibleHit(send, sr),
            fontSize: parseFloat(getComputedStyle(ta).fontSize),
            draftVal: ta.value,
            overflowX: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
          };
        })()`)

        await page.eval(`(() => {
          const ta = document.querySelector(".atlas .write textarea");
          Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(ta, "");
          ta.dispatchEvent(new Event("input", { bubbles: true }));
        })()`)

        const pass = kb.focused && kb.taOk && kb.sendOk && kb.fontSize >= 16 && kb.draftVal === draft && !kb.overflowX
        record(
          4,
          pass,
          `Open keyboard 390x430: focused=${kb.focused}, boxOk=${kb.taOk}, sendOk=${kb.sendOk}, font=${kb.fontSize}px, draftIntact=${kb.draftVal === draft}, overflowX=${kb.overflowX}`,
        )
      } finally {
        await page.close()
      }
    }

    // 5. Blocked Atlas script -> fallback alert with Reload and chat link (>= 44 px)
    {
      const page = await browser.newPage({ width: 390, height: 844, mobile: true, theme: "dark" })
      try {
        await signIn(page, app.url, app.key)
        const pid = madeUp.project.id
        await page.eval(`location.hash = "#w/${pid}/chat"`)
        await page.waitFor(`document.querySelector(".chatpane")`, "chat before block")
        await settle(page)

        await page.cdp("Network.setCacheDisabled", { cacheDisabled: true })
        await page.cdp("Network.setBlockedURLs", { urls: lazyAtlasUrls })
        await page.eval(`location.hash = "#w/${pid}"`)
        await page.waitFor(`document.querySelector('.atlas-fallback[role="alert"]')`, "atlas fallback alert", 12_000)
        await settle(page)

        const fb = await page.eval<{ reloadH: number; chatH: number; chatHref: string }>(`(() => {
          const root = document.querySelector('.atlas-fallback[role="alert"]');
          const reload = [...root.querySelectorAll("button")].find(b => (b.textContent || "").trim() === "Reload");
          const chat = root.querySelector('a[href="#w/${pid}/chat"]');
          return {
            reloadH: reload ? reload.getBoundingClientRect().height : 0,
            chatH: chat ? chat.getBoundingClientRect().height : 0,
            chatHref: chat ? chat.getAttribute("href") : "",
          };
        })()`)

        const pass = lazyAtlasUrls.length > 0 && fb.reloadH >= 43.5 && fb.chatH >= 43.5 && fb.chatHref === `#w/${pid}/chat`
        record(
          5,
          pass,
          `Blocked Atlas script (${lazyAtlasUrls.length} chunk): fallback shown with Reload (${fb.reloadH.toFixed(0)}px) and chat link ${fb.chatHref} (${fb.chatH.toFixed(0)}px)`,
        )
      } finally {
        await page.close()
      }
    }
  } finally {
    await browser?.close()
    await app.close()
  }

  console.log(`\nPictures (${savedPictures.length}) in ${outDir}:`)
  for (const f of savedPictures.sort()) console.log(`  ${f}`)

  const failed = results.filter(r => !r.pass)
  console.log(`\n${results.length - failed.length}/${results.length} checks passed (Chrome: ${basename(chromeBin!)})`)
  return failed.length ? 1 : 0
}

let exitCode = 1
try {
  exitCode = await run()
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err))
  exitCode = 1
}
process.exit(exitCode)
